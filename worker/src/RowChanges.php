<?php

declare(strict_types=1);

namespace OpenTinker;

/**
 * Counts the rows a rollback run inserts, updates and deletes, by table, so
 * the result can say what was undone.
 *
 * Laravel's query events do not carry row counts, so while the run lasts its
 * connections create a PDOStatement subclass that reports them. What goes
 * around prepared statements (DB::unprepared(), an upsert whose driver counts
 * an update twice) is counted as a write of unknown size, never guessed.
 * Triggers and cascading deletes happen inside the database and are not seen.
 *
 * @phpstan-type Counts array<string, array<string, array{inserted: int, updated: int, deleted: int}>>
 */
final class RowChanges
{
    private const IDENTIFIER = '((?:(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[\w$]+)\.?)+)';

    /** @var Counts by connection name, then table */
    private array $counts = [];

    /** Write statements whose rows could not be counted. */
    private int $uncounted = 0;

    /** Write statements the counting statement class has seen but Laravel has not announced yet. */
    private int $announced = 0;

    /** @var array<string, array<int, array{counts: Counts, uncounted: int}>> what stood when each savepoint was made */
    private array $marks = [];

    /** @var array{counts: Counts, uncounted: int} */
    private array $statementStart = ['counts' => [], 'uncounted' => 0];

    /** @var array<int, array{pdo: \PDO, class: array<int, mixed>}> */
    private array $attached = [];

    /** Counts what $pdo runs, unless something else already customises its statements. */
    public function attach(mixed $pdo, string $connection): void
    {
        if (! $pdo instanceof \PDO || isset($this->attached[\spl_object_id($pdo)])) {
            return;
        }

        try {
            $class = (array) $pdo->getAttribute(\PDO::ATTR_STATEMENT_CLASS);

            // PHP refuses this for persistent connections.
            if (($class[0] ?? null) === \PDOStatement::class
                && $pdo->setAttribute(\PDO::ATTR_STATEMENT_CLASS, [CountingStatement::class, [$this, $connection]])) {
                $this->attached[\spl_object_id($pdo)] = ['pdo' => $pdo, 'class' => $class];
            }
        } catch (\Throwable) {
            // Not counted; announce() then reports the writes as such.
        }
    }

    public function detach(): void
    {
        foreach ($this->attached as ['pdo' => $pdo]) {
            try {
                $pdo->setAttribute(\PDO::ATTR_STATEMENT_CLASS, [\PDOStatement::class]);
            } catch (\Throwable) {
            }
        }

        $this->attached = [];
    }

    /** A counted statement ran. */
    public function record(string $sql, int $rows, string $connection): void
    {
        $write = self::parse($sql);

        if ($write === null) {
            return;
        }

        $this->announced++;
        [$kind, $table] = $write;

        if ($kind === null || $rows < 0) {
            $this->uncounted++;
        } elseif ($rows > 0) {
            $this->counts[$connection][$table] ??= ['inserted' => 0, 'updated' => 0, 'deleted' => 0];
            $this->counts[$connection][$table][$kind] += $rows;
        }
    }

    /** Laravel announced a query; a write that record() did not see is one of unknown size. */
    public function announce(string $sql): void
    {
        if (self::parse($sql) === null) {
            return;
        }

        if ($this->announced > 0) {
            $this->announced--;
        } else {
            $this->uncounted++;
        }
    }

    /** The run opened a transaction or savepoint of its own at $level. */
    public function began(string $connection, int $level): void
    {
        $this->marks[$connection][$level] = $this->state();
    }

    /** The run rolled its own transaction back to $level, so what it changed since is gone already. */
    public function rolledBack(string $connection, int $level): void
    {
        $mark = $this->marks[$connection][$level + 1] ?? null;

        if ($mark !== null) {
            $this->counts[$connection] = $mark['counts'][$connection] ?? [];
            $this->uncounted = \min($this->uncounted, $mark['uncounted']);
        }
    }

    public function startStatement(): void
    {
        $this->announced = 0;
        $this->statementStart = $this->state();
    }

    /** @return array<string, mixed> frame fields for the current statement */
    public function statement(): array
    {
        return $this->describe($this->statementStart);
    }

    /** @return array<string, mixed> frame fields for the whole run */
    public function total(): array
    {
        return $this->describe(['counts' => [], 'uncounted' => 0]);
    }

    /**
     * Reads what a statement writes to.
     *
     * @return array{0: 'inserted'|'updated'|'deleted'|null, 1: string}|null null for a statement that writes nothing;
     *                                                                       a null kind for one whose rows cannot be told
     */
    public static function parse(string $sql): ?array
    {
        $sql = \preg_replace('~^(?:\s+|/\*.*?\*/|--[^\n]*(?:\n|$))+~s', '', \substr($sql, 0, 10_000)) ?? $sql;

        if (\preg_match('/^(?:insert|replace)\s+(?:\w+\s+){0,3}?into\s+' . self::IDENTIFIER . '/i', $sql, $match) === 1) {
            // MySQL reports 2 rows for each one an upsert updates.
            $upsert = \preg_match('/\bon\s+(?:duplicate\s+key|conflict)\b.*\bupdate\b/is', $sql) === 1 || \stripos($sql, 'replace') === 0;

            return [$upsert ? null : 'inserted', self::table($match[1])];
        }

        if (\preg_match('/^update\s+(?:(?:only|ignore|low_priority|or\s+\w+)\s+)*' . self::IDENTIFIER . '/i', $sql, $match) === 1) {
            return ['updated', self::table($match[1])];
        }

        if (\preg_match('/^delete\s+(?:[^\n]*?\s)??from\s+(?:only\s+)?' . self::IDENTIFIER . '/i', $sql, $match) === 1) {
            return ['deleted', self::table($match[1])];
        }

        if (\preg_match('/^(?:truncate|merge|load\s+data|copy)\b/i', $sql) === 1
            || (\preg_match('/^with\b/i', $sql) === 1 && \preg_match('/\b(?:insert\s+into|update\s+\S+\s+set|delete\s+from)\b/i', $sql) === 1)) {
            return [null, ''];
        }

        return null;
    }

    private static function table(string $identifier): string
    {
        return \str_replace(['"', '`', '[', ']'], '', \rtrim($identifier, '.'));
    }

    /** @return array{counts: Counts, uncounted: int} */
    private function state(): array
    {
        return ['counts' => $this->counts, 'uncounted' => $this->uncounted];
    }

    /**
     * @param array{counts: Counts, uncounted: int} $since
     * @return array<string, mixed>
     */
    private function describe(array $since): array
    {
        $changes = [];

        foreach ($this->counts as $connection => $tables) {
            foreach ($tables as $table => $counts) {
                $change = ['table' => (string) $table];

                foreach ($counts as $kind => $rows) {
                    $rows -= $since['counts'][$connection][$table][$kind] ?? 0;

                    if ($rows > 0) {
                        $change[$kind] = $rows;
                    }
                }

                if (\count($change) > 1) {
                    $changes[] = $change + (\count($this->counts) > 1 ? ['connection' => (string) $connection] : []);
                }
            }
        }

        $uncounted = $this->uncounted - $since['uncounted'];

        return ($changes === [] ? [] : ['changes' => \array_slice($changes, 0, 50)])
            + ($uncounted > 0 ? ['uncountedWrites' => $uncounted] : []);
    }
}

if (\class_exists(\PDOStatement::class, false)) {
    /** Reports the rows each statement affected. PDO creates these itself. */
    final class CountingStatement extends \PDOStatement
    {
        protected function __construct(private readonly RowChanges $changes, private readonly string $connection)
        {
        }

        public function execute(?array $params = null): bool
        {
            $ok = parent::execute($params);

            if ($ok) {
                $this->changes->record($this->queryString, $this->rowCount(), $this->connection);
            }

            return $ok;
        }
    }
}
