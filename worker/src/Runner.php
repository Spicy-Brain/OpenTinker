<?php

declare(strict_types=1);

namespace OpenTinker;

use Psy\Shell;
use Throwable;

/**
 * Executes one run statement by statement, emitting a frame per result.
 *
 * The same Runner serves both session modes: in a fresh session it runs in a
 * forked child with a pristine shell; in a kept session it runs in the session
 * child and relies on ImportAliases to tolerate re-declared imports.
 */
final class Runner
{
    /** @var (callable(int, int): void)|null */
    private $onStatement = null;

    /** Fakes for the current run, when it asked for them. */
    private ?SideEffects $effects = null;

    /** Rows the current run changed, when it runs in rollback mode. */
    private ?RowChanges $changes = null;

    /** The run's variables, when they had to be read before the end of the run. */
    private ?array $scopeFrame = null;

    private bool $released = false;

    public function __construct(
        private readonly Shell $shell,
        private readonly Protocol $protocol,
        private readonly DumpCapture $capture,
        private readonly SqlCollector $sql,
        private readonly ErrorFormatter $errors,
        private readonly ScopeReader $scope,
        private readonly ?\Psy\CodeCleaner $cleaner,
        private readonly bool $hasDatabase,
    ) {
    }

    /** Reports statement progress to a supervising parent process. */
    public function onStatement(?callable $callback): void
    {
        $this->onStatement = $callback;
    }

    /**
     * @param array{id: string, code: string, mode: string, imports: array<int, string>, rollback: bool, fresh: bool, fake?: bool} $run
     */
    public function run(array $run): void
    {
        $id = $run['id'];
        $code = $run['code'];
        $startedAt = \microtime(true);
        $stmtIndex = 0;
        $failed = false;
        $ended = null;

        $this->protocol->beginRun($id);
        $this->scopeFrame = null;
        $this->released = false;
        $magic = $this->magicLines($code);
        $split = $run['mode'] === 'file' ? null : StatementSplitter::split($code);

        if (isset($split['error'])) {
            $this->protocol->send([
                'type' => 'error',
                'id' => $id,
                'stmt' => 0,
                'line' => $split['error']['line'],
                'ok' => false,
                'errorClass' => 'ParseError',
                'message' => 'Syntax error: ' . $split['error']['message'],
                'scratchLine' => $split['error']['line'],
                'frames' => [],
                'ms' => 0,
            ]);
            $this->finish($id, $startedAt, 0, true, null, null);

            return;
        }

        if ($split === null || ! $split['safe']) {
            $trimmed = \trim(SourceCode::stripOuterTags($code));
            $statements = $trimmed === '' ? [] : [['code' => $trimmed, 'line' => 1, 'import' => false]];
        } else {
            $statements = $split['statements'];
        }

        // Fake side effects promises that nothing is sent; without every fake in place, run nothing.
        $effects = null;

        if ($run['fake'] ?? false) {
            $effects = new SideEffects();

            try {
                if (! SideEffects::available()) {
                    throw new \RuntimeException('it needs Laravel');
                }

                $effects->install();
            } catch (Throwable $throwable) {
                $this->reportError($id, 0, 1, new \RuntimeException('Fake Side Effects could not take over ' . SideEffects::SCOPE . ', so nothing was run: ' . $throwable->getMessage(), 0, $throwable), $startedAt);
                $this->finish($id, $startedAt, 0, true, null, null, false);

                return;
            }
        }

        $this->changes = $run['rollback'] && $this->hasDatabase ? new RowChanges() : null;
        $transactions = $this->changes !== null ? new Transactions($effects === null, $this->changes) : null;
        $rolledBack = null;
        $notices = [];
        $problem = $transactions?->start();

        if ($problem !== null) {
            $effects?->restore();
            // Rollback mode promises that nothing is saved; without a transaction, run nothing.
            $this->reportError($id, 0, 1, new \RuntimeException("Rollback mode could not start a database transaction, so nothing was run: {$problem}"), $startedAt);
            $this->finish($id, $startedAt, 0, true, null, null);

            return;
        }

        $this->effects = $effects;

        try {
            foreach ($run['imports'] as $import) {
                if (! FileImports::valid($import)) {
                    $this->reportError($id, 0, 1, new \InvalidArgumentException('Invalid file import'), $startedAt);
                    $failed = true;
                    break;
                }

                try {
                    $this->execute($import, $run['fresh']);
                } catch (Throwable $throwable) {
                    $this->reportError($id, 0, 1, new \RuntimeException("Could not apply file import {$import}: " . $throwable->getMessage(), 0, $throwable), $startedAt);
                    $failed = true;
                    break;
                }
            }

            foreach ($failed ? [] : $statements as $statement) {
                $stmtIndex++;
                $line = $statement['line'];
                $this->protocol->stmt = $stmtIndex;
                $this->protocol->line = $line;
                $this->capture->setLine($line);
                $this->capture->resetCount();
                $this->sql->reset();
                $this->changes?->startStatement();
                ExitCalledException::$raised = null;
                $transactions?->sweep();

                if ($this->onStatement !== null) {
                    ($this->onStatement)($stmtIndex, $line);
                }

                $statementStart = \microtime(true);

                try {
                    if ($statement['import']) {
                        $this->execute($statement['code'], $run['fresh']);
                        $this->protocol->send($this->statementFrame($id, $stmtIndex, $line, true, $statementStart, null, true));

                        continue;
                    }

                    $value = $this->execute(TokenRewriter::rewrite($statement['code']), $run['fresh']);

                    // A dd() or exit that the scratch code caught itself still ends the run.
                    if (ExitCalledException::$raised !== null) {
                        throw ExitCalledException::$raised;
                    }

                    if (\class_exists(\Psy\CodeCleaner\NoReturnValue::class, false) && $value instanceof \Psy\CodeCleaner\NoReturnValue) {
                        $value = null;
                    }

                    // Rendering never throws: a value whose own code fails to
                    // display must not turn a statement that worked into an error.
                    // What it queries (a Mailable's view, say) is not counted.
                    $short = SqlCollector::quietly(function () use ($id, $stmtIndex, $line, $statement, $value, $magic): ?string {
                        $this->inspect($id, $stmtIndex, $line, $statement['code'], $value, $magic);

                        if ($value === null || $this->capture->count() !== 0) {
                            return null;
                        }

                        $short = Values::short($value);
                        $this->protocol->send([
                            'type' => 'value',
                            'id' => $id,
                            'stmt' => $stmtIndex,
                            'line' => $line,
                            'short' => $short,
                            'html' => $this->capture->capture($value),
                        ] + Values::structured($value));

                        return $short;
                    });

                    // Let go of the value now: a returned PendingDispatch dispatches
                    // when released, and that belongs to this statement.
                    $value = null;

                    // The same goes for one a variable still holds when the run ends.
                    if ($stmtIndex === \count($statements)) {
                        $statementStart += $this->release($run['fresh']);
                    }

                    $this->protocol->send($this->statementFrame(
                        $id,
                        $stmtIndex,
                        $line,
                        true,
                        $statementStart,
                        null,
                        false,
                        $short,
                        $line + \substr_count(\rtrim($statement['code']), "\n"),
                    ));
                } catch (ExitCalledException $exception) {
                    $statementStart += $this->release($run['fresh']);
                    $ended = $exception->kind;
                    $message = $exception->getMessage() !== '' ? $exception->getMessage() : 'exit()';
                    $this->protocol->send($this->statementFrame($id, $stmtIndex, $line, true, $statementStart, $message));
                    break;
                } catch (Throwable $throwable) {
                    $statementStart += $this->release($run['fresh']);
                    $this->reportError($id, $stmtIndex, $line, $throwable, $statementStart);
                    $failed = true;
                    break;
                }
            }
        } finally {
            // Before the transaction and the fakes go away, so that what a
            // released variable dispatches or saves is still inside them.
            $this->release($run['fresh']);

            if ($transactions !== null) {
                ['rolledBack' => $rolledBack, 'notices' => $notices] = $transactions->finish();

                foreach ($notices as $notice) {
                    $this->protocol->notice($notice);
                }
            }

            $this->effects?->restore();
            $this->effects = null;
        }

        $this->protocol->stmt = 0;
        $this->protocol->line = null;
        $this->capture->setLine(null);

        $scope = $this->scopeFrame ?? SqlCollector::quietly(fn (): array => $this->scope->read($this->shell));
        $this->scopeFrame = null;
        $this->protocol->send(['type' => 'scope', 'id' => $id] + $scope);

        $this->finish($id, $startedAt, $stmtIndex, $failed, $rolledBack, $ended, $effects !== null ? true : null, $notices);
    }

    /**
     * Lets go of variables that act when they are destroyed, while the run's
     * transaction and fakes are still in place. `$job = dispatch(...)` only
     * dispatches once nothing holds the PendingDispatch any more.
     *
     * A fresh run's process ends without running destructors, so all of its
     * variables are released here, after they were read for the scope frame.
     * A kept session keeps its variables and only gives up the pending
     * dispatches and broadcasts, which would otherwise go out for real at some
     * later point, outside any rollback or fake.
     *
     * @return float seconds spent reading the scope, which no statement should be billed for
     */
    private function release(bool $fresh): float
    {
        if ($this->released) {
            return 0.0;
        }

        $this->released = true;
        $spent = 0.0;

        try {
            if ($fresh) {
                $readAt = \microtime(true);
                $this->scopeFrame = SqlCollector::quietly(fn (): array => $this->scope->read($this->shell));
                $spent = \microtime(true) - $readAt;
                $this->shell->setScopeVariables([]);
                \gc_collect_cycles();

                return $spent;
            }

            $scope = $this->shell->getScopeVariables(false);
            $kept = \array_filter($scope, static fn (mixed $value): bool => ! self::actsWhenDestroyed($value));

            if (\count($kept) !== \count($scope)) {
                unset($scope);
                $this->shell->setScopeVariables($kept);
            }
        } catch (Throwable $throwable) {
            $this->protocol->notice('A variable failed while it was released at the end of the run: ' . $throwable->getMessage());
        }

        return $spent;
    }

    private static function actsWhenDestroyed(mixed $value): bool
    {
        if (! \is_object($value)) {
            return false;
        }

        foreach (['Illuminate\Foundation\Bus\PendingDispatch', 'Illuminate\Broadcasting\PendingBroadcast'] as $class) {
            if (\class_exists($class, false) && $value instanceof $class) {
                return true;
            }
        }

        return false;
    }

    private function execute(string $code, bool $fresh): mixed
    {
        // A fresh shell has no earlier imports; a kept session must skip them.
        if (! $fresh && $this->cleaner !== null) {
            $code = ImportAliases::withoutKnown($this->cleaner, $code);
        }

        if (\trim($code) === '') {
            return null;
        }

        return $this->shell->execute($code, true);
    }

    /** @param list<string> $notices */
    private function finish(string $id, float $startedAt, int $statements, bool $failed, ?bool $rolledBack, ?string $ended, ?bool $faked = null, array $notices = []): void
    {
        $this->protocol->requestId = null;
        $this->protocol->send(($notices === [] ? [] : ['notices' => $notices]) + ($this->changes?->total() ?? []) + [
            'type' => 'result',
            'id' => $id,
            'ok' => ! $failed,
            'failed' => $failed,
            'statements' => $statements,
            'ms' => \round((\microtime(true) - $startedAt) * 1000, 2),
            'memory' => \memory_get_peak_usage(true),
            'rolledBack' => $rolledBack,
            'faked' => $faked,
            'ended' => $ended,
        ]);
    }

    /** @param array<int, string> $magic */
    private function inspect(string $id, int $stmt, int $line, string $code, mixed $value, array $magic): void
    {
        $inspectionLine = $line + \substr_count(\rtrim($code), "\n");

        if (! \array_key_exists($inspectionLine, $magic)) {
            return;
        }

        $inspected = $value;
        $variable = $magic[$inspectionLine];

        if ($variable !== '') {
            try {
                $inspected = $this->shell->getScopeVariables(false)[$variable] ?? $value;
            } catch (Throwable) {
                // The expression value remains available as a fallback.
            }
        }

        $this->protocol->send([
            'type' => 'inline',
            'id' => $id,
            'stmt' => $stmt,
            'line' => $inspectionLine,
            'text' => Values::short($inspected),
            'html' => $this->capture->capture($inspected),
        ]);
    }

    /** @return array<int, string> */
    public function magicLines(string $code): array
    {
        $lines = \explode("\n", $code);
        $markers = [];

        foreach (\token_get_all(SourceCode::PARSE_PREFIX . SourceCode::stripOuterTags($code)) as $token) {
            if (! \is_array($token) || $token[0] !== \T_COMMENT || \trim($token[1]) !== '//?') {
                continue;
            }

            $line = $token[2];
            $before = \explode('//?', $lines[$line - 1] ?? '', 2)[0];
            $variable = '';

            if (\preg_match('/^\s*(\$[A-Za-z_][A-Za-z0-9_]*)\s*(?:=(?![=>])|\+=|-=|\.=)/', $before, $match)) {
                $variable = \substr($match[1], 1);
            }

            $markers[$line] = $variable;
        }

        return $markers;
    }

    private function reportError(string $id, int $stmt, int $line, Throwable $throwable, float $startedAt): void
    {
        $this->protocol->send([
            'type' => 'error',
            'id' => $id,
            'stmt' => $stmt,
            'line' => $line,
            'ok' => false,
            'ms' => \round((\microtime(true) - $startedAt) * 1000, 2),
        ] + $this->errors->describe($throwable, $line));

        $this->protocol->send($this->statementFrame($id, $stmt, $line, false, $startedAt));
    }

    /** @return array<string, mixed> */
    private function statementFrame(
        string $id,
        int $stmt,
        int $line,
        bool $ok,
        float $startedAt,
        ?string $exit = null,
        bool $import = false,
        ?string $short = null,
        ?int $endLine = null,
    ): array {
        $frame = [
            'type' => 'statement',
            'id' => $id,
            'stmt' => $stmt,
            'line' => $line,
            'endLine' => $endLine ?? $line,
            'ok' => $ok,
            'ms' => \round((\microtime(true) - $startedAt) * 1000, 2),
            'memory' => \memory_get_usage(true),
            'queries' => $this->sql->all(),
            'sql' => $this->sql->summary(),
        ];

        $sideEffects = SqlCollector::quietly(fn (): array => $this->effects?->collect() ?? []);

        if ($sideEffects !== []) $frame['sideEffects'] = $sideEffects;
        if ($stmt > 0) $frame += $this->changes?->statement() ?? [];
        if ($exit !== null) $frame['exit'] = $exit;
        if ($import) $frame['import'] = true;
        if ($short !== null) $frame['short'] = $short;

        return $frame;
    }
}

/**
 * Rollback mode. Keeps every database connection a run touches inside a
 * transaction and rolls them all back when the run ends.
 *
 * The default connection gets its transaction before anything runs. Every
 * other connection gets one just before its first statement or its first own
 * transaction, through Laravel's beforeExecuting and beforeStartingTransaction
 * hooks, so no database is connected to unless the run uses it. Connections
 * made during the run (another name, a new default, a reconnect after a purge)
 * are picked up from ConnectionEstablished and by looking again before every
 * statement.
 *
 * finish() only reports success when every connection that ran a statement
 * was covered from its first statement on and was really rolled back. Code
 * that goes around Laravel's connections (its own PDO, another library) is out
 * of reach and not noticed.
 */
final class Transactions
{
    private static ?self $active = null;

    /** @var \WeakMap<object, true>|null Connections that already carry the hooks. */
    private static ?\WeakMap $hooked = null;

    /** The event dispatcher that already carries the listeners. */
    private static ?object $listening = null;

    /** @var array<int, array{connection: object, base: int}> Open rollback transactions by connection object id. */
    private array $covered = [];

    /** @var array<int, true> */
    private array $beginning = [];

    /** @var array<string, true> Connections whose transaction the run ended itself. */
    private array $lost = [];

    /** @var array<string, true> Connections that ran statements outside a transaction. */
    private array $uncovered = [];

    /** @var array<string, int> What really left the process while fakes were off. */
    private array $sent = [];

    private bool $finishing = false;

    /** @param bool $watchEffects fakes are off, so count what the run sends for real */
    public function __construct(private readonly bool $watchEffects, private readonly RowChanges $changes)
    {
    }

    /** @return string|null why the run cannot be rolled back, or null when it can */
    public function start(): ?string
    {
        try {
            $db = \app('db');
            self::$active = $this;
            $this->listen();

            foreach ($db->getConnections() as $connection) {
                $this->watch($connection);
            }

            $default = $db->connection();
            $this->watch($default);
            $this->cover($default);

            return null;
        } catch (Throwable $throwable) {
            $this->finish();

            return $throwable->getMessage();
        }
    }

    /**
     * Picks up connections that appeared without an event: the app swapped
     * the event dispatcher (Event::fake()), or runs an older Laravel 10.
     */
    public function sweep(): void
    {
        try {
            foreach (\app('db')->getConnections() as $connection) {
                if (isset(self::$hooked[$connection])) {
                    continue;
                }

                $this->watch($connection);

                // Already connected, so it may well have run something by now.
                if ($connection->getRawPdo() instanceof \PDO || $connection->getRawReadPdo() instanceof \PDO) {
                    $this->uncovered[self::name($connection)] = true;
                }
            }
        } catch (Throwable) {
            // Looking again is best effort; finish() still checks what it knows.
        }
    }

    /**
     * Rolls everything back.
     *
     * @return array{rolledBack: bool, notices: list<string>}
     */
    public function finish(): array
    {
        $this->sweep();
        $this->finishing = true;
        $failed = [];
        $discarded = $this->pendingCallbacks();

        foreach ($this->covered as ['connection' => $connection, 'base' => $base]) {
            $name = self::name($connection);

            try {
                $pdo = $connection->getRawPdo();

                // Gone: a disconnect, or the database committed on its own (a schema change on MySQL).
                if ($connection->transactionLevel() <= $base || ! $pdo instanceof \PDO || ! $pdo->inTransaction()) {
                    $this->lost[$name] = true;

                    continue;
                }

                $connection->rollBack($base);
            } catch (Throwable $throwable) {
                $failed[$name] = $throwable->getMessage();
            }
        }

        $this->covered = [];
        $this->changes->detach();

        if (self::$active === $this) {
            self::$active = null;
        }

        $notices = [];

        foreach (\array_keys($this->lost) as $name) {
            $notices[] = "The run ended the rollback transaction on connection [{$name}] itself (for example with DB::commit(), a disconnect, or a schema change on MySQL), so its changes may have been saved.";
        }

        foreach (\array_keys($this->uncovered) as $name) {
            $notices[] = "Rollback could not cover connection [{$name}]: it was in use before a transaction could be opened on it, so its changes may have been saved.";
        }

        foreach ($failed as $name => $message) {
            $notices[] = "Rollback failed on connection [{$name}]: {$message}";
        }

        if ($discarded > 0) {
            $notices[] = "Rolling back discarded {$discarded} after-commit " . ($discarded === 1 ? 'callback' : 'callbacks') . ' (jobs, listeners, mail or notifications set to wait for the commit): they never ran, so this run did not show what they do.';
        }

        if ($this->sent !== []) {
            $list = [];

            foreach ($this->sent as $what => $count) {
                $list[] = $count . ' ' . ($count === 1 ? $what : ($what === 'email' ? 'emails' : $what . 's'));
            }

            $notices[] = 'Rollback only undoes database changes. This run also really sent ' . \implode(', ', $list) . '. Turn on Fake Side Effects to keep those inside the run.';
        }

        return ['rolledBack' => $this->lost === [] && $this->uncovered === [] && $failed === [], 'notices' => $notices];
    }

    /** Opens the rollback transaction on a connection that is about to be used. */
    private function cover(object $connection): void
    {
        $id = \spl_object_id($connection);

        if (isset($this->covered[$id]) || isset($this->beginning[$id]) || $this->finishing) {
            return;
        }

        $this->beginning[$id] = true;

        try {
            $base = $connection->transactionLevel();
            $connection->beginTransaction();
            $this->covered[$id] = ['connection' => $connection, 'base' => $base];
            $this->changes->attach($connection->getPdo(), self::name($connection));
        } finally {
            unset($this->beginning[$id]);
        }
    }

    private function watch(object $connection): void
    {
        self::$hooked ??= new \WeakMap();

        if (isset(self::$hooked[$connection]) || ! \method_exists($connection, 'beforeExecuting')) {
            return;
        }

        // Hooks cannot be taken off again, so there is one set per connection
        // for the life of the process, which does nothing outside rollback mode.
        self::$hooked[$connection] = true;
        $connection->beforeExecuting(static function ($query, $bindings, $connection): void {
            self::$active?->cover($connection);
        });

        if (\method_exists($connection, 'beforeStartingTransaction')) {
            $connection->beforeStartingTransaction(static function ($connection): void {
                self::$active?->cover($connection);
            });
        }
    }

    private function listen(): void
    {
        $events = \app('events');

        if (self::$listening === $events) {
            return;
        }

        self::$listening = $events;
        $connections = 'Illuminate\\Database\\Events\\';

        $events->listen($connections . 'ConnectionEstablished', static function ($event): void {
            self::$active?->watch($event->connection);
        });
        $events->listen($connections . 'TransactionCommitted', static function ($event): void {
            self::$active?->ended($event->connection, true);
        });
        $events->listen($connections . 'TransactionBeginning', static function ($event): void {
            $active = self::$active;

            if ($active !== null && ! isset($active->beginning[\spl_object_id($event->connection)])) {
                $active->changes->began(self::name($event->connection), $event->connection->transactionLevel());
            }
        });
        $events->listen($connections . 'TransactionRolledBack', static function ($event): void {
            $active = self::$active;

            if ($active !== null && ! $active->finishing) {
                $active->changes->rolledBack(self::name($event->connection), $event->connection->transactionLevel());
                $active->ended($event->connection, false);
            }
        });
        $events->listen($connections . 'QueryExecuted', static function ($event): void {
            self::$active?->executed($event->connection);
            self::$active?->changes->announce((string) $event->sql);
        });

        foreach ([
            'Illuminate\\Queue\\Events\\JobQueued' => 'queued job',
            'Illuminate\\Mail\\Events\\MessageSent' => 'email',
            'Illuminate\\Notifications\\Events\\NotificationSent' => 'notification',
            'Illuminate\\Http\\Client\\Events\\RequestSending' => 'HTTP request',
        ] as $event => $what) {
            $events->listen($event, static function ($event) use ($what): void {
                $active = self::$active;

                // A job on a database queue is a row like any other, and a sync job has already run.
                if ($what === 'queued job' && \in_array(\config('queue.connections.' . ($event->connectionName ?? '') . '.driver'), ['database', 'sync', 'null'], true)) {
                    return;
                }

                if ($active !== null && $active->watchEffects && ! $active->finishing) {
                    $active->sent[$what] = ($active->sent[$what] ?? 0) + 1;
                }
            });
        }
    }

    /**
     * The run committed or rolled back a transaction. Back at or below where
     * the rollback transaction started, that transaction is gone: after a
     * commit its changes are saved, and either way the next statement needs a
     * new one.
     */
    private function ended(object $connection, bool $committed): void
    {
        $id = \spl_object_id($connection);

        if ($this->finishing || ! isset($this->covered[$id]) || $connection->transactionLevel() > $this->covered[$id]['base']) {
            return;
        }

        unset($this->covered[$id]);

        if ($committed) {
            $this->lost[self::name($connection)] = true;
        }
    }

    private function executed(object $connection): void
    {
        if (! $this->finishing && ! isset($this->covered[\spl_object_id($connection)])) {
            $this->uncovered[self::name($connection)] = true;
        }
    }

    /** After-commit callbacks still waiting for a commit that rollback mode never makes. */
    private function pendingCallbacks(): int
    {
        try {
            if (! \app()->bound('db.transactions')) {
                return 0;
            }

            $manager = \app('db.transactions');
            $count = 0;

            foreach (\method_exists($manager, 'getPendingTransactions') ? $manager->getPendingTransactions() : $manager->getTransactions() as $transaction) {
                $count += \count($transaction->getCallbacks());
            }

            return $count;
        } catch (Throwable) {
            return 0;
        }
    }

    private static function name(object $connection): string
    {
        return (string) ($connection->getName() ?? 'default');
    }
}
