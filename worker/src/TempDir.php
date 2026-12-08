<?php

declare(strict_types=1);

namespace OpenTinker;

/**
 * Private temporary directories. Each one is created fresh under a random
 * name with mode 0700 and never reused, so nothing another user planted in a
 * shared temp dir (such as a PsySH config.php) is ever read, and nobody else
 * can write into it. A worker that is killed cannot remove its directory, so
 * each boot also sweeps stale ones.
 */
final class TempDir
{
    private const ALIVE = 'alive.lock';

    public static function create(string $parent): ?string
    {
        $parent = \rtrim($parent, '/\\');

        for ($attempt = 0; $attempt < 3; $attempt++) {
            try {
                $dir = $parent . \DIRECTORY_SEPARATOR . 'opentinker-' . \bin2hex(\random_bytes(8));
            } catch (\Throwable) {
                return null;
            }

            // mkdir fails when the name already exists in any form, including a symlink.
            if (@\mkdir($dir, 0700)) {
                return $dir;
            }
        }

        return null;
    }

    /**
     * Marks a directory as in use for as long as this process, or a child that
     * inherited the handle, lives. The lock goes away with the process however
     * it ends, so sweep() can tell a live worker's directory from a stale one.
     *
     * @return resource|null keep this; closing it releases the directory
     */
    public static function hold(string $dir)
    {
        $handle = @\fopen($dir . \DIRECTORY_SEPARATOR . self::ALIVE, 'cb');

        if ($handle === false) {
            return null;
        }

        @\flock($handle, \LOCK_EX | \LOCK_NB);

        return $handle;
    }

    /**
     * Removes directories a killed worker left in $parent: ours by name and
     * owner, real directories (never symlinks), untouched for $maxAge seconds
     * and not held by a live worker.
     */
    public static function sweep(string $parent, string $own, int $maxAge = 86400): int
    {
        $parent = \rtrim($parent, '/\\');
        $owner = @\fileowner($own);
        $removed = 0;

        foreach (@\scandir($parent) ?: [] as $name) {
            $dir = $parent . \DIRECTORY_SEPARATOR . $name;

            if (! \preg_match('/^opentinker-[0-9a-f]{16}$/', $name) || $dir === $own || $removed >= 50) {
                continue;
            }

            // lstat describes the entry itself, so a planted symlink is never followed.
            $stat = @\lstat($dir);

            if ($stat === false || ($stat['mode'] & 0170000) !== 0040000 || $owner === false || $stat['uid'] !== $owner
                || \time() - $stat['mtime'] < $maxAge) {
                continue;
            }

            $alive = $dir . \DIRECTORY_SEPARATOR . self::ALIVE;

            if (\is_file($alive) && ! \is_link($alive)) {
                $handle = @\fopen($alive, 'rb');
                $free = $handle !== false && @\flock($handle, \LOCK_EX | \LOCK_NB);

                if ($handle !== false) {
                    \fclose($handle);
                }

                if (! $free) {
                    continue;
                }
            }

            self::remove($dir);
            $removed++;
        }

        return $removed;
    }

    /** Removes a directory made by create(), without following symlinks. */
    public static function remove(string $dir): void
    {
        $entries = @\scandir($dir);

        foreach ($entries === false ? [] : $entries as $name) {
            if ($name === '.' || $name === '..') {
                continue;
            }

            $path = $dir . \DIRECTORY_SEPARATOR . $name;

            if (\is_dir($path) && ! \is_link($path)) {
                self::remove($path);
            } else {
                @\unlink($path);
            }
        }

        @\rmdir($dir);
    }
}
