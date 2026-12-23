<?php

declare(strict_types=1);

namespace OpenTinker;

use Throwable;

/**
 * Keeps a run's outbound side effects inside the process. Every mailer sends
 * into a capture transport (including mailers the app resolved while booting
 * and on-demand ones from Mail::build()), and notifications, jobs and Laravel
 * HTTP client calls go to Laravel's own fakes. After each statement, collect()
 * reports what was captured since the last call. restore() puts the real
 * implementations back, so a kept session only has fakes while a run asks for
 * them.
 *
 * Only what goes through Laravel's mailers, notifications, bus, queue and HTTP
 * client is covered (see SCOPE). Guzzle or curl used directly, other SDKs,
 * broadcasts sent immediately and raw sockets are not.
 */
final class SideEffects
{
    private const MAX_HTML = 262144;
    private const MAX_SUMMARY = 300;
    private const CAPTURE = 'opentinker-capture';

    /** What install() covers, for messages. */
    public const SCOPE = "Laravel's mailers, notifications, bus and queue (jobs, queued mail, listeners and broadcasts) and Laravel's HTTP client (the Http facade)";

    private ?object $capture = null;
    /** @var array{mailers?: mixed, driver?: mixed, default?: mixed}|null the app's own mail config keys */
    private ?array $mailConfig = null;
    /** @var array<string, callable>|null the mail manager's own custom transport creators */
    private ?array $creators = null;
    /** @var list<string> */
    private array $mailersBefore = [];
    /** @var list<array{0: object, 1: object, 2: object|null}> mailer, its real transport and its real queue */
    private array $mailers = [];
    /** @var list<string>|null container instances that existed before the fakes */
    private ?array $instancesBefore = null;
    /** @var array<class-string, object> facade => real root */
    private array $originals = [];
    /** @var array<class-string, object> facade => fake */
    private array $fakes = [];
    /** @var array<string, true> */
    private array $reported = [];
    private int $mailReported = 0;
    private int $httpReported = 0;

    /** Whether this app can fake everything install() fakes. */
    public static function available(): bool
    {
        try {
            return function_exists('app')
                && app()->bound('mail.manager')
                && class_exists(\Illuminate\Mail\Transport\ArrayTransport::class)
                && class_exists(\Illuminate\Support\Testing\Fakes\NotificationFake::class)
                && class_exists(\Illuminate\Support\Testing\Fakes\BusFake::class)
                && class_exists(\Illuminate\Support\Testing\Fakes\QueueFake::class)
                && method_exists(\Illuminate\Http\Client\Factory::class, 'fake');
        } catch (Throwable) {
            return false;
        }
    }

    /** Installs every fake, or none: a partial install is undone and the error rethrown. */
    public function install(): void
    {
        try {
            $this->instancesBefore = array_map('strval', array_keys((fn () => $this->instances ?? [])->call(app())));
            $this->captureMail();
            $this->fake(\Illuminate\Support\Facades\Notification::class, static fn () => \Illuminate\Support\Facades\Notification::fake());
            $this->fake(\Illuminate\Support\Facades\Bus::class, static fn () => \Illuminate\Support\Facades\Bus::fake());
            $this->fake(\Illuminate\Support\Facades\Queue::class, fn () => $this->fakeQueue());
            // Http::fake() changes the app's own client factory, so fake a separate one.
            $this->fake(\Illuminate\Support\Facades\Http::class, static function (): object {
                $factory = new \Illuminate\Http\Client\Factory(app('events'));
                $factory->fake();
                \Illuminate\Support\Facades\Http::swap($factory);

                return $factory;
            });
            $this->verifyMail();
        } catch (Throwable $error) {
            $this->restore();

            throw $error;
        }
    }

    /**
     * What was captured since the last call.
     *
     * @return list<array{kind: string, summary: string, html?: string}>
     */
    public function collect(): array
    {
        $found = [];
        foreach (['mail', 'notifications', 'jobs', 'http'] as $kind) {
            try {
                array_push($found, ...match ($kind) {
                    'mail' => $this->collectMail(),
                    'notifications' => $this->collectNotifications(),
                    'jobs' => $this->collectJobs(),
                    'http' => $this->collectHttp(),
                });
            } catch (Throwable) {
                // Reading what a fake recorded must never fail a run.
            }
        }

        return $found;
    }

    /** Puts the real mailers, notifications, bus, queue and HTTP client back. */
    public function restore(): void
    {
        foreach ($this->originals as $facade => $original) {
            try {
                $facade::swap($original);
            } catch (Throwable) {
            }
        }
        $this->originals = [];

        $held = array_values(array_filter([$this->capture, ...array_values($this->fakes)]));
        $this->fakes = [];

        if ($this->mailConfig !== null) {
            try {
                // Exactly as it was: a key the app never had is taken out again.
                $mail = (array) config('mail', []);
                foreach (['mailers', 'driver', 'default'] as $key) {
                    unset($mail[$key]);
                }
                config(['mail' => $this->mailConfig + $mail]);
            } catch (Throwable) {
            }
        }
        foreach ($this->mailers as [$mailer, $transport, $queue]) {
            try {
                $mailer->setSymfonyTransport($transport);
                if ($queue !== null) {
                    $mailer->setQueue($queue);
                }
            } catch (Throwable) {
            }
        }
        if ($this->capture !== null) {
            try {
                $manager = app('mail.manager');
                if ($this->creators !== null) {
                    (function (array $creators): void {
                        $this->customCreators = $creators;
                    })->call($manager, $this->creators);
                }
                // Mailers first resolved during the run captured too; resolve them for real next time.
                foreach (array_keys($this->resolvedMailers($manager)) as $name) {
                    if (! in_array((string) $name, $this->mailersBefore, true)) {
                        $manager->purge($name);
                    }
                }
            } catch (Throwable) {
            }
        }
        $this->forgetTainted($held);
        $this->mailConfig = null;
        $this->creators = null;
        $this->mailers = [];
        $this->capture = null;
        $this->instancesBefore = null;
    }

    /**
     * Services the container first built during the run may have been handed a
     * fake (the `mailer` singleton, an app service with the bus injected) and
     * would keep it for the rest of a kept session. Forget them, so the next
     * use builds them again with the real services.
     *
     * @param list<object> $held the fakes and the capture transport
     */
    private function forgetTainted(array $held): void
    {
        if ($this->instancesBefore === null || $held === []) {
            return;
        }

        try {
            $app = app();
            $instances = (fn () => $this->instances ?? [])->call($app);
            foreach ($instances as $key => $instance) {
                if (in_array((string) $key, $this->instancesBefore, true) || ! is_object($instance) || ! $this->holds($instance, $held)) {
                    continue;
                }
                $app->forgetInstance($key);
                \Illuminate\Support\Facades\Facade::clearResolvedInstance((string) $key);
            }
        } catch (Throwable) {
        }
    }

    /** @param list<object> $held */
    private function holds(object $instance, array $held): bool
    {
        if (in_array($instance, $held, true)) {
            return true;
        }
        foreach ((array) $instance as $value) {
            foreach (is_array($value) ? $value : [$value] as $inner) {
                if (is_object($inner) && in_array($inner, $held, true)) {
                    return true;
                }
            }
        }

        return false;
    }

    private function fake(string $facade, callable $install): void
    {
        // Remembered first, so a fake that fails halfway is still swapped back.
        $this->originals[$facade] = $facade::getFacadeRoot();
        $this->fakes[$facade] = $install();
    }

    /**
     * Laravel 11+ records raw pushes on its queue fake; before that the fake
     * dropped them without a trace, so record them here.
     */
    private function fakeQueue(): object
    {
        $fake = \Illuminate\Support\Facades\Queue::fake();
        if (method_exists($fake, 'rawPushes')) {
            return $fake;
        }

        $recording = new class(app(), [], (fn () => $this->queue ?? null)->call($fake)) extends \Illuminate\Support\Testing\Fakes\QueueFake {
            /** @var list<array{payload: mixed, queue: mixed, options: array<mixed>}> */
            public array $openTinkerRaw = [];

            public function pushRaw($payload, $queue = null, array $options = [])
            {
                $this->openTinkerRaw[] = ['payload' => $payload, 'queue' => $queue, 'options' => $options];
            }

            public function rawPushes()
            {
                return $this->openTinkerRaw;
            }
        };
        \Illuminate\Support\Facades\Queue::swap($recording);

        return $recording;
    }

    private function captureMail(): void
    {
        $manager = app('mail.manager');
        $capture = new \Illuminate\Mail\Transport\ArrayTransport();
        $this->capture = $capture;

        $this->mailConfig = array_intersect_key((array) config('mail', []), ['mailers' => true, 'driver' => true, 'default' => true]);
        $mailers = is_array($this->mailConfig['mailers'] ?? null) ? $this->mailConfig['mailers'] : [];
        // A Laravel <= 6 style config names its one mailer after `mail.driver`.
        $default = $this->mailConfig['driver'] ?? $this->mailConfig['default'] ?? null;

        // Whatever transport a mailer asks for, by config, by MAIL_URL or on
        // demand through Mail::build(), the manager now creates the capture
        // transport: custom creators are looked up before the built-in ones.
        $this->creators = (fn () => $this->customCreators ?? [])->call($manager);
        foreach ($this->transportNames($manager, $mailers) as $transport) {
            $manager->extend($transport, static fn () => $capture);
        }

        // Say so in the config too. A `url` or the legacy `mail.driver` would
        // otherwise override the transport named here.
        $captured = [];
        foreach ($mailers as $name => $mailer) {
            $mailer = is_array($mailer) ? $mailer : [];
            unset($mailer['url']);
            $captured[$name] = array_merge($mailer, ['transport' => self::CAPTURE]);
        }
        if (is_string($default) && $default !== '' && ! isset($captured[$default])) {
            $captured[$default] = ['transport' => self::CAPTURE];
        }
        config(['mail.mailers' => $captured, 'mail.driver' => null, 'mail.default' => $default]);

        // Mailers resolved while booting may be held by app services, so change them in place.
        $resolved = $this->resolvedMailers($manager);
        $this->mailersBefore = array_map('strval', array_keys($resolved));
        if (app()->resolved('mailer')) {
            $resolved[] = app('mailer');
        }
        foreach ($resolved as $mailer) {
            $this->captureMailer($mailer);
        }
    }

    private function captureMailer(object $mailer): void
    {
        foreach ($this->mailers as [$known]) {
            if ($known === $mailer) {
                return;
            }
        }
        $this->mailers[] = [$mailer, $mailer->getSymfonyTransport(), (fn () => $this->queue ?? null)->call($mailer)];
        $mailer->setSymfonyTransport($this->capture);
    }

    /**
     * Every transport name a mailer config could ask the manager for.
     *
     * @param array<array-key, mixed> $mailers
     * @return list<string>
     */
    private function transportNames(object $manager, array $mailers): array
    {
        $names = [self::CAPTURE, ...array_map('strval', array_keys($this->creators ?? []))];
        foreach ([...$mailers, ['transport' => $this->mailConfig['driver'] ?? null]] as $mailer) {
            foreach (['transport', 'driver'] as $key) {
                if (is_array($mailer) && is_string($mailer[$key] ?? null)) {
                    $names[] = $mailer[$key];
                }
            }
        }
        // The built-in ones: the manager maps `ses-v2` to createSesV2Transport().
        foreach ((new \ReflectionClass($manager))->getMethods() as $method) {
            if (preg_match('/^create(\w+)Transport$/', $method->getName(), $match) && strcasecmp($match[1], 'Symfony') !== 0) {
                array_push($names, lcfirst($match[1]), strtolower($match[1]), \Illuminate\Support\Str::kebab($match[1]), \Illuminate\Support\Str::snake($match[1]));
            }
        }

        return array_values(array_unique(array_filter($names, static fn (string $name): bool => $name !== '')));
    }

    /**
     * Proves that nothing can send: every configured mailer, the default one
     * and an on-demand one must hold the capture transport. Throws otherwise,
     * and install() then undoes everything and the run does not start.
     */
    private function verifyMail(): void
    {
        $manager = app('mail.manager');
        $queue = $this->fakes[\Illuminate\Support\Facades\Queue::class] ?? null;
        $names = array_map('strval', array_keys((array) config('mail.mailers', [])));
        $names[] = (string) $manager->getDefaultDriver();

        foreach (array_unique(array_filter($names, static fn (string $name): bool => $name !== '')) as $name) {
            if ($manager->mailer($name)->getSymfonyTransport() !== $this->capture) {
                throw new \RuntimeException("mailer [{$name}] would still send through " . get_debug_type($manager->mailer($name)->getSymfonyTransport()));
            }
        }
        if (method_exists($manager, 'build') && $manager->build(['transport' => 'smtp', 'host' => '127.0.0.1', 'port' => 25])->getSymfonyTransport() !== $this->capture) {
            throw new \RuntimeException('an on-demand mailer from Mail::build() would still send');
        }
        // A mailer from before the run queues mail through the queue it was built with.
        foreach ($this->mailers as [$mailer]) {
            if ($mailer->getSymfonyTransport() !== $this->capture) {
                throw new \RuntimeException('a mailer the app resolved earlier would still send');
            }
            if ($queue !== null) {
                $mailer->setQueue($queue);
            }
        }
    }

    /** @return array<string, object> */
    private function resolvedMailers(object $manager): array
    {
        $mailers = (fn () => $this->mailers ?? [])->call($manager);

        return is_array($mailers) ? $mailers : [];
    }

    /** @return list<array{kind: string, summary: string, html?: string}> */
    private function collectMail(): array
    {
        if ($this->capture === null) {
            return [];
        }
        $messages = array_values($this->capture->messages()->all());
        $found = [];
        for ($index = $this->mailReported; $index < count($messages); $index++) {
            $email = $messages[$index]->getOriginalMessage();
            $found[] = $this->describeEmail($email);
        }
        $this->mailReported = count($messages);

        return $found;
    }

    /** @return array{kind: string, summary: string, html?: string} */
    private function describeEmail(object $email): array
    {
        $subject = method_exists($email, 'getSubject') ? (string) $email->getSubject() : '';
        $to = method_exists($email, 'getTo')
            ? implode(', ', array_map(static fn ($address) => $address->getAddress(), $email->getTo()))
            : '';
        $effect = [
            'kind' => 'mail',
            'summary' => $this->limit(trim(($subject !== '' ? '"' . $subject . '"' : 'Email') . ($to !== '' ? ' to ' . $to : ''))),
        ];
        $html = method_exists($email, 'getHtmlBody') ? $email->getHtmlBody() : null;
        if (is_resource($html)) {
            $html = stream_get_contents($html);
        }
        if (! is_string($html) || $html === '') {
            $text = method_exists($email, 'getTextBody') ? $email->getTextBody() : null;
            $html = is_string($text) && $text !== '' ? '<pre>' . htmlspecialchars($text) . '</pre>' : null;
        }
        if (is_string($html) && strlen($html) <= self::MAX_HTML) {
            $effect['html'] = $html;
        }

        return $effect;
    }

    /** @return list<array{kind: string, summary: string, html?: string}> */
    private function collectNotifications(): array
    {
        $fake = $this->fakes[\Illuminate\Support\Facades\Notification::class] ?? null;
        if ($fake === null) {
            return [];
        }
        $found = [];
        foreach ($fake->sentNotifications() as $notifiableClass => $byKey) {
            foreach ($byKey as $key => $byNotification) {
                foreach ($byNotification as $notificationClass => $sends) {
                    foreach (array_values($sends) as $index => $send) {
                        $id = "notification|{$notificationClass}|{$notifiableClass}|{$key}#{$index}";
                        if (isset($this->reported[$id])) {
                            continue;
                        }
                        $this->reported[$id] = true;
                        $found[] = $this->describeNotification($send, (string) $notifiableClass, (string) $key, (string) $notificationClass);
                    }
                }
            }
        }

        return $found;
    }

    /**
     * @param array<string, mixed> $send
     * @return array{kind: string, summary: string, html?: string}
     */
    private function describeNotification(array $send, string $notifiableClass, string $key, string $notificationClass): array
    {
        $notifiable = $send['notifiable'] ?? null;
        $channels = array_map('strval', (array) ($send['channels'] ?? []));
        $to = $notifiable instanceof \Illuminate\Notifications\AnonymousNotifiable
            ? implode(', ', array_map(static fn ($route) => is_scalar($route) ? (string) $route : get_debug_type($route), $notifiable->routes))
            : ClassName::of($notifiableClass) . ($key !== '' ? ' #' . $key : '');
        $effect = [
            'kind' => 'notification',
            'summary' => $this->limit(ClassName::of($notificationClass) . " to {$to}" . ($channels ? ' via ' . implode(', ', $channels) : '')),
        ];

        $notification = $send['notification'] ?? null;
        // The fake never builds the message, so build it here for the preview:
        // once per send, as sending for real would. collect() runs with query
        // counting paused, so what toMail() queries is not billed to the statement.
        if (in_array('mail', $channels, true) && is_object($notification) && method_exists($notification, 'toMail')) {
            try {
                $mail = $notification->toMail($notifiable);
                $html = is_object($mail) && method_exists($mail, 'render') ? (string) $mail->render() : '';
                if ($html !== '' && strlen($html) <= self::MAX_HTML) {
                    $effect['html'] = $html;
                }
            } catch (Throwable) {
            }
        }

        return $effect;
    }

    /** @return list<array{kind: string, summary: string, html?: string}> */
    private function collectJobs(): array
    {
        $found = [];
        $bus = $this->fakes[\Illuminate\Support\Facades\Bus::class] ?? null;
        if ($bus !== null) {
            $lists = (fn () => [
                'queued' => $this->commands ?? [],
                'sync' => $this->commandsSync ?? [],
                'after response' => $this->commandsAfterResponse ?? [],
            ])->call($bus);
            foreach ($lists as $list => $byClass) {
                foreach ($byClass as $class => $jobs) {
                    foreach (array_values($jobs) as $index => $job) {
                        $id = "bus|{$list}|{$class}#{$index}";
                        if (! isset($this->reported[$id])) {
                            $this->reported[$id] = true;
                            $found[] = $this->describeJob($job, $list === 'queued' ? '' : $list);
                        }
                    }
                }
            }
            $batches = (fn () => $this->batches ?? [])->call($bus);
            foreach (array_values(is_array($batches) ? $batches : []) as $index => $batch) {
                $id = "batch#{$index}";
                if (! isset($this->reported[$id])) {
                    $this->reported[$id] = true;
                    $count = is_object($batch) && isset($batch->jobs) && is_countable($batch->jobs) ? count($batch->jobs) : 0;
                    $found[] = ['kind' => 'job', 'summary' => "Batch of {$count} " . ($count === 1 ? 'job' : 'jobs')];
                }
            }
        }

        $queue = $this->fakes[\Illuminate\Support\Facades\Queue::class] ?? null;
        if ($queue !== null) {
            foreach ($queue->pushedJobs() as $class => $pushes) {
                foreach (array_values($pushes) as $index => $push) {
                    $id = "queue|{$class}#{$index}";
                    if (! isset($this->reported[$id])) {
                        $this->reported[$id] = true;
                        $found[] = $this->describeJob($push['job'] ?? $class, '', is_string($push['queue'] ?? null) ? $push['queue'] : '');
                    }
                }
            }
            foreach (array_values(method_exists($queue, 'rawPushes') ? (array) $queue->rawPushes() : []) as $index => $push) {
                $id = "raw#{$index}";
                if (! isset($this->reported[$id])) {
                    $this->reported[$id] = true;
                    $found[] = $this->describeRawPush($push);
                }
            }
        }

        return $found;
    }

    /** @return array{kind: string, summary: string} */
    private function describeJob(mixed $job, string $how, string $queue = ''): array
    {
        $summary = match (true) {
            $job instanceof \Illuminate\Mail\SendQueuedMailable => 'Queued mail ' . ClassName::of($job->mailable)
                . $this->recipients($job->mailable),
            $job instanceof \Illuminate\Events\CallQueuedListener => 'Queued listener ' . ClassName::of($job->class),
            $job instanceof \Illuminate\Broadcasting\BroadcastEvent => 'Broadcast ' . ClassName::of($job->event),
            $job instanceof \Illuminate\Queue\CallQueuedClosure => 'Closure job',
            is_object($job) => ClassName::of($job),
            default => ClassName::of((string) $job),
        };
        if ($queue === '' && is_object($job) && isset($job->queue) && is_string($job->queue)) {
            $queue = $job->queue;
        }
        $details = array_filter([$how, $queue !== '' ? "queue {$queue}" : '']);

        return [
            'kind' => 'job',
            'summary' => $this->limit($summary . ($details ? ' (' . implode(', ', $details) . ')' : '')),
        ];
    }

    /** @return array{kind: string, summary: string} */
    private function describeRawPush(mixed $push): array
    {
        $payload = is_array($push) ? ($push['payload'] ?? null) : null;
        $decoded = is_string($payload) ? json_decode($payload, true) : null;
        $name = is_array($decoded) ? ($decoded['displayName'] ?? $decoded['job'] ?? null) : null;
        $queue = is_array($push) && is_string($push['queue'] ?? null) && $push['queue'] !== '' ? " (queue {$push['queue']})" : '';

        return [
            'kind' => 'job',
            'summary' => $this->limit('Raw queue payload' . (is_string($name) && $name !== '' ? ' ' . ClassName::of($name) : (is_string($payload) ? ', ' . strlen($payload) . ' bytes' : '')) . $queue),
        ];
    }

    private function recipients(object $mailable): string
    {
        $to = isset($mailable->to) && is_array($mailable->to)
            ? array_filter(array_map(static fn ($recipient) => is_array($recipient) ? ($recipient['address'] ?? '') : '', $mailable->to))
            : [];

        return $to ? ' to ' . implode(', ', $to) : '';
    }

    /** @return list<array{kind: string, summary: string}> */
    private function collectHttp(): array
    {
        $http = $this->fakes[\Illuminate\Support\Facades\Http::class] ?? null;
        if ($http === null) {
            return [];
        }
        $recorded = array_values($http->recorded()->all());
        $found = [];
        for ($index = $this->httpReported; $index < count($recorded); $index++) {
            [$request] = $recorded[$index];
            $found[] = ['kind' => 'http', 'summary' => $this->limit($request->method() . ' ' . $request->url())];
        }
        $this->httpReported = count($recorded);

        return $found;
    }

    private function limit(string $text): string
    {
        return strlen($text) > self::MAX_SUMMARY ? substr($text, 0, self::MAX_SUMMARY - 3) . '...' : $text;
    }
}
