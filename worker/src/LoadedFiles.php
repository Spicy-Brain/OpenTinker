<?php

declare(strict_types=1);

namespace OpenTinker;

/**
 * Remembers which project files this process has already loaded, so the
 * extension can start a new one when they change.
 *
 * PHP cannot load a class twice. The worker boots the app once and forks a
 * child per run, so a run only sees edits to files that were not needed while
 * booting. Everything else (service providers, models they touch, routes,
 * config, .env) is fixed until the app boots again.
 *
 * Installed packages are left out: they change through Composer, which
 * rewrites the files in vendor/composer that are tracked, and checking
 * hundreds of them before every run is slow on a Docker bind mount.
 */
final class LoadedFiles
{
    /** New files here take effect on boot without any loaded file changing. */
    private const LISTED = ['config', 'bootstrap/cache', 'app/Listeners', 'app/Console/Commands'];

    private const MAX_REPORTED = 20;

    /** @var array<string, array{stat: string, hash: string, sure: bool}> by path; not sure means it may have changed after it was loaded */
    private array $files = [];

    /** @var array<string, list<string>> file names by directory */
    private array $listings = [];

    /** The project root without symlinks, which is how PHP reports included files. */
    private readonly string $root;

    /**
     * @param string $basePath the project root
     * @param float $startedAt when this process began loading files
     * @param list<string> $extra further files the app read, such as its environment file
     */
    public function __construct(private readonly string $basePath, float $startedAt, array $extra = [])
    {
        $this->root = (\realpath($basePath) ?: $basePath) . '/';

        foreach (self::LISTED as $directory) {
            $this->listings[$directory] = $this->listing($directory);
        }

        // A second early, because the clock that stamps files may not be this
        // one (a bind mount). Being wrong costs one more boot; see changed().
        foreach ([...$extra, ...\get_included_files()] as $path) {
            $this->add($path, (int) $startedAt - 1);
        }
    }

    /**
     * Adds what a run in a kept session loaded.
     *
     * @param float $startedAt when that run began
     */
    public function extend(float $startedAt): void
    {
        foreach (\get_included_files() as $path) {
            if (! isset($this->files[$path])) {
                $this->add($path, (int) $startedAt + 1);
            }
        }
    }

    /**
     * What changed since it was loaded, as paths within the project.
     *
     * File times only have whole seconds, so a file saved just before the app
     * booted looks the same as one saved during the boot, after it was read.
     * $before settles that: the contents another process saw before this one
     * started. A file that still has them did not change while it was loaded.
     *
     * @param array<string, mixed> $before content hashes by path, from the hashes() of the process this one replaces
     * @return list<string>
     */
    public function changed(array $before = []): array
    {
        \clearstatcache();
        $changed = [];

        foreach ($this->files as $path => $known) {
            if (! $known['sure']) {
                $this->files[$path]['sure'] = $known['sure'] = ($before[$path] ?? null) === $known['hash'];
            }

            $stat = self::stat($path);

            if ($known['sure'] && $stat === $known['stat']) {
                continue;
            }

            // Saving without a change, a checkout and back, or a new owner
            // alters the file's details but not what was loaded from it.
            if ($known['sure'] && self::hash($path) === $known['hash']) {
                if (! self::recent($path, \time() - 2)) {
                    $this->files[$path]['stat'] = $stat;
                }

                continue;
            }

            $changed[$this->short($path)] = true;
        }

        foreach ($this->listings as $directory => $names) {
            foreach (\array_diff($this->listing($directory), $names) as $name) {
                $changed[$directory . '/' . $name] = true;
            }
        }

        return \array_slice(\array_keys($changed), 0, self::MAX_REPORTED);
    }

    /** @return array<string, string> what recently written files contain now, by path */
    public function hashes(): array
    {
        $hashes = [];

        foreach (\array_keys($this->files) as $path) {
            // Anything older cannot be mistaken for a change during the next boot.
            if (self::recent($path, \time() - 10)) {
                $hashes[$path] = self::hash($path);
            }
        }

        return $hashes;
    }

    /** @param int $since a file written from this second on may have changed after it was loaded */
    private function add(string $path, int $since): void
    {
        if (! $this->tracks($path)) {
            return;
        }

        $generated = \str_starts_with($this->short($path), 'bootstrap/cache/');
        $this->files[$path] = [
            'stat' => self::stat($path),
            'hash' => self::hash($path),
            'sure' => $generated || ! self::recent($path, $since),
        ];
    }

    private function tracks(string $path): bool
    {
        // The worker itself, and anything that is not a plain file (phar://).
        if ($path === __FILE__ || (! \str_starts_with($path, '/') && \preg_match('#^[A-Za-z]:[/\\\\]#', $path) !== 1)) {
            return false;
        }

        $short = \str_replace('\\', '/', $this->short($path));

        // Compiled views and other caches in storage/ may be written on every boot.
        return ! \str_starts_with($short, 'storage/')
            && (! \str_contains('/' . $short, '/vendor/') || \str_starts_with($short, 'vendor/composer/'));
    }

    /** @return list<string> */
    private function listing(string $directory): array
    {
        $names = @\scandir($this->basePath . '/' . $directory) ?: [];

        return \array_values(\array_filter($names, static fn (string $name): bool => \str_ends_with($name, '.php')));
    }

    private function short(string $path): string
    {
        foreach ([$this->root, $this->basePath . '/'] as $prefix) {
            if (\str_starts_with($path, $prefix)) {
                return \substr($path, \strlen($prefix));
            }
        }

        return $path;
    }

    private static function recent(string $path, int $since): bool
    {
        $stat = @\stat($path);

        // A time in the future is a wrong clock, not a recent edit.
        return $stat !== false && $stat['mtime'] >= $since && $stat['mtime'] <= \time() + 2;
    }

    private static function stat(string $path): string
    {
        $stat = @\stat($path);

        return $stat === false ? 'missing' : \implode(':', [$stat['mtime'], $stat['ctime'], $stat['size'], $stat['ino']]);
    }

    private static function hash(string $path): string
    {
        return (string) @\md5_file($path);
    }
}
