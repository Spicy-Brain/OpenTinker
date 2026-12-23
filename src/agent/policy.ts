import { stripCommentsAndStrings } from '../run/guard';
import { normalizeEnvironment } from '../shared/environment';
import type { ReadyFrame } from '../shared/protocol';
import type { Target } from '../targets/target';

/**
 * What an AI agent may not do, because neither rollback nor fakes would undo
 * it. This reads the submitted code only: guard rails against mistakes, not a
 * sandbox. Code the agent calls into can still do any of this.
 */
const OUTSIDE = String.raw`(?<![\w>:$\\])`;
const REFUSED: Array<[RegExp, string]> = [
    [
        /\bDB\s*::\s*(statement|unprepared|affectingStatement|getPdo|commit)\b|(::|->)\s*(statement|unprepared|affectingStatement|getPdo|exec|commit)\s*\(/i,
        'run SQL statements or commit transactions that rollback may not undo',
    ],
    [
        /\bSchema\s*::|\b(drop|truncate|alter)\s+table\b/i,
        'change the database schema, which many databases save immediately',
    ],
    [/(::|->)\s*truncate\s*\(/i, 'truncate a table, which many databases save immediately'],
    [/\bArtisan\s*::|(?<![\w$])artisan\s*\(/i, 'run Artisan commands'],
    [
        /\b(Cache|Redis)\s*::\s*(?!(get|has|many|missing|store|connection)\b)\w+|(?<![\w>:$\\])cache\s*\(\s*\[|(?<![\w>:$\\])cache\(\)\s*->\s*(?!(get|has|many|missing)\b)\w+|\b(Cache|Redis)\s*::\s*(store|connection)\s*\([^)]*\)\s*->\s*(?!(get|has|many|missing)\b)\w+/i,
        'change the cache',
    ],
    [
        new RegExp(
            `${OUTSIDE}(file_put_contents|fopen|fputcsv|unlink|rename|rmdir|mkdir|copy|touch|chmod|chown|symlink|link|move_uploaded_file|tempnam|tmpfile|error_log)\\s*\\(`,
            'i',
        ),
        'change files',
    ],
    [
        /\b(Storage|File)\s*::\s*(?!(get|exists|missing|disk|files|allFiles|directories|allDirectories|size|lastModified|url|path|isFile|isDirectory|json|lines|hash|mimeType|extension|name)\b)\w+|\bStorage\s*::\s*disk\s*\([^)]*\)\s*->\s*(?!(get|exists|missing|files|allFiles|directories|allDirectories|size|lastModified|url|path|json|mimeType)\b)\w+/i,
        'change files',
    ],
    [
        new RegExp(
            `${OUTSIDE}(exec|shell_exec|system|passthru|proc_\\w+|popen|pcntl_\\w+|posix_kill|dl)\\s*\\(|\`|\\bProcess\\s*::`,
            'i',
        ),
        'run shell commands',
    ],
    [
        new RegExp(
            `${OUTSIDE}(curl_\\w+|fsockopen|pfsockopen|stream_socket_\\w+|mail|ftp_\\w+|ssh2_\\w+|get_headers)\\s*\\(|\\bGuzzleHttp\\b|\\bSoapClient\\b`,
            'i',
        ),
        "contact other services without Laravel's HTTP client, so the call would be real",
    ],
    [
        new RegExp(
            `${OUTSIDE}(eval|assert|create_function|call_user_func\\w*|include|include_once|require|require_once)\\b|->\\s*\\$\\w+\\s*\\(|::\\s*\\$\\w+\\s*\\(|\\$\\w+\\s*\\(|\\bnew\\s+\\$|\\$\\w+\\s*::`,
            'i',
        ),
        'run code chosen while it runs, which OpenTinker cannot check first. Write the call out in full',
    ],
];

/** Function names passed as strings, and URLs opened as files. Strings are blanked for the rest. */
const REFUSED_STRINGS: Array<[RegExp, string]> = [
    [
        /(['"])(exec|shell_exec|passthru|proc_open|popen|unlink|rmdir|file_put_contents|curl_exec)\1/i,
        'call functions by name',
    ],
    [
        /\b(file_get_contents|file|readfile|copy)\s*\(\s*['"](https?|ftp):/i,
        "contact other services without Laravel's HTTP client, so the call would be real",
    ],
];

/** Why this code may not run for an agent; empty when it may. */
export function refusals(code: string): string[] {
    const cleaned = stripCommentsAndStrings(code);
    const found = new Set<string>();
    for (const [pattern, reason] of REFUSED) if (pattern.test(cleaned)) found.add(reason);
    for (const [pattern, reason] of REFUSED_STRINGS) if (pattern.test(code)) found.add(reason);
    return [...found];
}

/** Why agents may not use this target at all; undefined when they may. */
export function targetRefusal(target: Target): string | undefined {
    if (target.kind === 'ssh')
        return `"${target.name}" is a remote server. Agents only run code on this computer (local PHP or Docker).`;
    const environment = normalizeEnvironment(target.environment);
    if (environment === 'production' || environment === 'staging')
        return `"${target.name}" is marked as ${environment}. Agents only run code in a local environment.`;
    return undefined;
}

/** Why agents may not use the app as it booted; undefined when they may. */
export function appRefusal(ready: ReadyFrame | undefined): string | undefined {
    const environment = ready?.env ?? '';
    if (normalizeEnvironment(environment) !== 'local')
        return `This app reports APP_ENV=${environment || 'nothing'}. Agents only run code where APP_ENV is local, dev or testing.`;
    if (!ready?.capabilities?.fakes)
        return "This app can't fake mail, jobs and HTTP calls (that needs Laravel), so agents can't run code in it.";
    if (!ready.capabilities.database)
        return "This app has no database connection to roll back, so agents can't run code in it.";
    return undefined;
}
