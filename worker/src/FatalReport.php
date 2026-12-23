<?php

declare(strict_types=1);

namespace OpenTinker;

/**
 * Tells the worker that a run died, and why, before anything else can hide it.
 *
 * After a fatal error PHP still runs the app's shutdown functions, and those
 * can end the process with an exit code of their own: Laravel exits with 1
 * when reporting the error fails, which looks just like exit(1) in the code.
 * This handler is registered before the app loads, so it runs first.
 */
final class FatalReport
{
    private const FATAL = \E_ERROR | \E_PARSE | \E_CORE_ERROR | \E_COMPILE_ERROR | \E_USER_ERROR | \E_RECOVERABLE_ERROR;

    /** @var (\Closure(string): void)|null Set in a run's own process only. */
    private static ?\Closure $report = null;

    public static function register(): void
    {
        \register_shutdown_function(static function (): void {
            if (self::$report === null) {
                return;
            }

            $error = \error_get_last();

            if ($error === null || ($error['type'] & self::FATAL) === 0) {
                return;
            }

            // After running out of memory there may not be enough left to report it.
            @\ini_set('memory_limit', '-1');
            self::send($error['message']);
        });
    }

    /**
     * Reports to $report from here on, including exceptions nothing caught
     * (thrown by a destructor or a shutdown function).
     *
     * @param \Closure(string): void $report
     */
    public static function to(\Closure $report): void
    {
        self::$report = $report;
        $previous = \set_exception_handler(null);

        \set_exception_handler(static function (\Throwable $throwable) use ($previous): void {
            self::send(ClassName::of($throwable) . ': ' . $throwable->getMessage());

            if ($previous !== null) {
                $previous($throwable);
            }
        });
    }

    private static function send(string $message): void
    {
        // The first line says what happened; the rest is a stack trace.
        $line = \trim(\explode("\n", $message, 2)[0]);
        $line = \preg_replace('/^Uncaught /', '', $line) ?? $line;

        if (self::$report !== null) {
            (self::$report)('crash ' . \substr($line, 0, 2000));
        }
    }
}
