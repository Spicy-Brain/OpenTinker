<?php

declare(strict_types=1);

namespace OpenTinker;

/**
 * Newline-delimited JSON protocol spoken over stdin/stdout.
 *
 * Bump VERSION whenever a frame or request changes shape; the extension
 * refuses to talk to a worker that reports a different version.
 */
final class Protocol
{
    public const VERSION = 2;

    /** Statement index of the currently executing statement. */
    public int $stmt = 0;

    /** Source line of the currently executing statement. */
    public ?int $line = null;

    /** Request id of the currently executing run. */
    public ?string $requestId = null;

    /**
     * Sent on the ready frame and repeated on every frame after it. Only this
     * process and its children know it, so a decoder can tell the worker's own
     * frames from JSON that scratch code printed straight to stdout.
     */
    public readonly string $nonce;

    /** Most output a single run may send; the rest is dropped after a marker. */
    private const MAX_OUTPUT_BYTES = 5_000_000;
    private const MAX_OUTPUT_FRAMES = 10_000;

    /** @var array<int, array<string, mixed>> Requests that arrived while a run was busy. */
    private array $queue = [];

    private int $outputBytes = 0;

    private int $outputFrames = 0;

    private bool $outputCut = false;

    /** @var resource|null Held around each frame so the worker and a child never interleave. */
    private $lock = null;

    /** @var resource */
    private $stdin;

    /** @var resource */
    private $stdout;

    /** The descriptor requests arrive on after moveInput(), when standard input is left empty. */
    private const INPUT_FD = 3;

    /**
     * Run code shares the worker's standard input, so code that reads STDIN
     * would swallow requests, Stop included. PHP cannot repoint descriptor 0
     * itself, so the worker starts itself again through the shell with the
     * request pipe moved to descriptor 3 and /dev/null as standard input.
     * Returns only when that is not possible; the worker then runs as it is.
     *
     * @param array<int, string> $argv
     */
    public static function moveInput(array $argv): void
    {
        if (self::inputDescriptor($argv) !== null || ! \function_exists('pcntl_exec') || \PHP_BINARY === ''
            || ! @\is_executable('/bin/sh') || ! @\is_readable('/dev/null')) {
            return;
        }

        $arguments = self::launchArguments($argv);

        if ($arguments !== null) {
            @\pcntl_exec('/bin/sh', ['-c', 'exec "$0" "$@" ' . self::INPUT_FD . '<&0 </dev/null', \PHP_BINARY, ...$arguments, '--input-fd=' . self::INPUT_FD]);
        }
    }

    /** @param array<int, string> $argv */
    public static function inputDescriptor(array $argv): ?int
    {
        foreach ($argv as $argument) {
            if (\preg_match('/^--input-fd=(\d+)$/', (string) $argument, $match)) {
                return (int) $match[1];
            }
        }

        return null;
    }

    /**
     * The arguments this PHP process was started with, options such as -d and
     * -c included, or null when they cannot be told for certain: starting
     * again without them could load a different configuration.
     *
     * @param array<int, string> $argv
     * @return array<int, string>|null
     */
    private static function launchArguments(array $argv): ?array
    {
        if ($argv === []) {
            return null;
        }

        $line = @\file_get_contents('/proc/self/cmdline');

        if (\is_string($line) && $line !== '') {
            $arguments = \explode("\0", \rtrim($line, "\0"));
            \array_shift($arguments);

            // Everything PHP was given, as long as it ends with what the script got.
            return \array_slice($arguments, -\count($argv)) === \array_values($argv) ? $arguments : null;
        }

        // No /proc (macOS, BSD): ps shows the command as one line. Only trust
        // it when PHP was started with nothing but the script and its arguments.
        if (! \function_exists('shell_exec')) {
            return null;
        }

        $line = \trim((string) @\shell_exec('ps -o command= -p ' . (int) \getmypid() . ' 2>/dev/null'));
        $script = ' ' . \implode(' ', $argv);

        if ($line === '' || ! \str_ends_with($line, $script) || \str_contains(\substr($line, 0, -\strlen($script)), ' -')) {
            return null;
        }

        return \array_values($argv);
    }

    public function __construct(?int $inputFd = null)
    {
        $input = $inputFd !== null ? @\fopen("php://fd/{$inputFd}", 'rb') : false;
        $this->stdin = $input !== false ? $input : \fopen('php://stdin', 'rb');
        $this->stdout = \fopen('php://stdout', 'wb');

        try {
            $this->nonce = \bin2hex(\random_bytes(8));
        } catch (\Throwable) {
            $this->nonce = \dechex(\mt_rand()) . \dechex(\mt_rand());
        }
    }

    /**
     * The worker and its children write to the same pipe, and a frame larger
     * than the pipe buffer is not written in one piece. Each process locks this
     * file around a frame. A forked child must call this again: a lock belongs
     * to the open file, which a fork shares with its parent.
     */
    public function lockWith(string $path): void
    {
        $lock = @\fopen($path, 'cb');
        $this->lock = $lock === false ? null : $lock;
    }

    /** In a forked child: let go of the request stream, which belongs to the worker. */
    public function closeInput(): void
    {
        if (\is_resource($this->stdin)) {
            @\fclose($this->stdin);
        }

        $this->queue = [];
    }

    /** Starts counting a run's output against the caps. */
    public function beginRun(?string $id): void
    {
        $this->requestId = $id;
        $this->outputBytes = 0;
        $this->outputFrames = 0;
        $this->outputCut = false;
    }

    /** @param array<string, mixed> $frame */
    public function send(array $frame): void
    {
        $encoded = \json_encode(
            $frame + ['nonce' => $this->nonce],
            \JSON_UNESCAPED_SLASHES | \JSON_UNESCAPED_UNICODE | \JSON_INVALID_UTF8_SUBSTITUTE | \JSON_PARTIAL_OUTPUT_ON_ERROR
        );

        if ($encoded === false) {
            $encoded = \json_encode(['type' => 'fatal', 'message' => 'Failed to encode frame']);
        }

        // Every frame starts on a fresh line, so bytes that bypass the protocol
        // (a BOM, fwrite(STDOUT), a child killed mid-write) end their own line
        // instead of corrupting this frame. Decoders skip the empty lines.
        // A failed write means the extension has gone; the worker exits when
        // it sees stdin close, so there is nothing else to do here.
        $data = "\n" . $encoded . "\n";

        if ($this->lock !== null) {
            @\flock($this->lock, \LOCK_EX);
        }

        for ($offset = 0, $length = \strlen($data); $offset < $length; $offset += $written) {
            $written = @\fwrite($this->stdout, $offset === 0 ? $data : \substr($data, $offset));

            if ($written === false || $written === 0) {
                break;
            }
        }

        @\fflush($this->stdout);

        if ($this->lock !== null) {
            @\flock($this->lock, \LOCK_UN);
        }
    }

    /** @param array<string, mixed> $request */
    public function defer(array $request): void
    {
        $this->queue[] = $request;
    }

    /** @return array<string, mixed>|null */
    public function read(): ?array
    {
        if ($this->queue !== []) {
            return \array_shift($this->queue);
        }

        return $this->readStream();
    }

    /**
     * Like read(), but waits in short select() calls rather than one blocking
     * read, so asynchronous signal handlers get to run while the worker is idle.
     *
     * @return array<string, mixed>|null
     */
    public function readPolling(): ?array
    {
        while ($this->queue === [] && ! $this->readReady(1_000_000)) {
            // Keep waiting; a signal handler may run in between.
        }

        return $this->read();
    }

    /** @return array<string, mixed>|null */
    public function readStream(): ?array
    {
        while (true) {
            $line = \fgets($this->stdin);

            if ($line === false) {
                return null;
            }

            $line = \trim($line);

            if ($line === '') {
                continue;
            }

            $decoded = \json_decode($line, true);

            if (! \is_array($decoded)) {
                $this->send(['type' => 'output', 'text' => "[opentinker] Ignored an unreadable request.\n"]);

                continue;
            }

            /** @var array<string, mixed> $decoded */
            return $decoded;
        }
    }

    /** Wait up to $micros for a request without blocking longer. */
    public function readReady(int $micros): bool
    {
        $read = [$this->stdin];
        $write = null;
        $except = null;

        return @\stream_select($read, $write, $except, \intdiv($micros, 1_000_000), $micros % 1_000_000) > 0;
    }

    /** Output of the running code: echo, PHP warnings and PsySH text. Capped per run. */
    public function output(string $text): void
    {
        if ($text === '' || $this->outputCut) {
            return;
        }

        $room = self::MAX_OUTPUT_BYTES - $this->outputBytes;

        if ($room <= 0 || $this->outputFrames >= self::MAX_OUTPUT_FRAMES) {
            $this->outputCut = true;
            $this->notice('Output truncated: this run printed more than ' . ($room <= 0 ? '5 MB' : '10,000 separate writes') . '. The rest is not shown.');

            return;
        }

        if (\strlen($text) > $room) {
            $text = \substr($text, 0, $room);
        }

        $this->outputBytes += \strlen($text);
        $this->outputFrames++;
        $this->write($text);
    }

    /** A message from the worker itself, shown with the run's output and never capped. */
    public function notice(string $message): void
    {
        $this->write("[opentinker] {$message}\n");
    }

    private function write(string $text): void
    {
        $this->send([
            'type' => 'output',
            'id' => $this->requestId,
            'text' => $text,
            'stmt' => $this->stmt,
            'line' => $this->line,
        ]);
    }
}
