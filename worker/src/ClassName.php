<?php

declare(strict_types=1);

namespace OpenTinker;

/** Class names for display. */
final class ClassName
{
    /**
     * An anonymous class is named "Parent@anonymous", then a NUL byte and the
     * file it was written in. Only the part before the NUL is meant for people.
     */
    public static function of(object|string $class): string
    {
        $name = \is_object($class) ? $class::class : $class;

        return \explode("\0", $name, 2)[0];
    }
}
