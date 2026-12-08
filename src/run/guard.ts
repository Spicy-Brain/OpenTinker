/**
 * Finds operations in PHP code that change data or have side effects, to tell
 * the user what a production run looks like it will do. Heuristic by design:
 * it cannot see what application code does, so the default policy asks before
 * every production run and this list only explains why.
 */
const WRITE_PATTERNS: Array<[RegExp, string]> = [
    [/->\s*(save\w*|push|touch\w*)\s*\(/i, 'save models'],
    [/->\s*(update\w*|increment\w*|decrement\w*)\s*\(/i, 'update records'],
    [/->\s*(delete\w*|forceDelete\w*|destroy|truncate|restore\w*)\s*\(/i, 'delete records'],
    [/::\s*(destroy|truncate)\s*\(/i, 'delete records'],
    [
        /(::|->)\s*(create\w*|forceCreate\w*|firstOrCreate|updateOrCreate|updateOrInsert|upsert|insert\w*)\s*\(/i,
        'create records',
    ],
    [
        /->\s*(attach|detach|sync\w*|toggle|updateExistingPivot|associate|dissociate)\s*\(/i,
        'change relationships',
    ],
    [
        /\bDB\s*::\s*(statement|unprepared|affectingStatement|insert|update|delete|connection|getPdo|transaction)\s*\(|->\s*(statement|unprepared|affectingStatement|getPdo|exec)\s*\(/i,
        'run raw SQL',
    ],
    [
        /\b(insert\s+into|update\s+\w+\s+set|delete\s+from|drop\s+table|truncate\s+table|alter\s+table)\b/i,
        'run raw SQL',
    ],
    [/\bSchema\s*::/i, 'change the database schema'],
    [/\b(dispatch\w*|Bus\s*::|Queue\s*::)|(::|->)\s*dispatch\w*\s*\(/i, 'dispatch jobs'],
    [
        /\b(Mail|Notification|Password)\s*::|->\s*(notify\w*|send\w*)\s*\(/i,
        'send mail or notifications',
    ],
    [/\b(Artisan\s*::|artisan\s*\()/i, 'run Artisan commands'],
    [
        /\b(Cache|Redis)\s*::\s*(?!get\b|has\b|many\b|missing\b|store\b|connection\b)\w+|\bcache\(\)\s*->\s*(?!get\b|has\b)\w+|->\s*(flush\w*|forget|forever)\s*\(/i,
        'change the cache',
    ],
    [
        /\b(Storage\s*::|File\s*::\s*(?!exists\b|get\b|isFile\b|isDirectory\b|files\b|allFiles\b|size\b)\w+|file_put_contents|fwrite|fputs|unlink|rename|rmdir|mkdir|copy|touch|chmod)\b/i,
        'change files',
    ],
    [
        /\bHttp\s*::[\s\S]{0,200}?(::|->)\s*(post|put|patch|delete|send)\s*\(|\bcurl_exec\b|\bGuzzleHttp\b/i,
        'call external services',
    ],
    [/\b(event|broadcast)\s*\(|\bEvent\s*::\s*dispatch/i, 'fire events'],
    [
        /\b(exec|shell_exec|system|passthru|proc_open|popen|pcntl_exec)\s*\(|`|\bProcess\s*::/i,
        'run shell commands',
    ],
    [
        /\b(eval|assert|create_function|call_user_func\w*)\s*\(|->\s*\$\w+\s*\(|\$\w+\s*\(/i,
        'run code it cannot inspect',
    ],
];

export function findWrites(code: string): string[] {
    const cleaned = stripCommentsAndStrings(code);
    const found = new Set<string>();
    for (const [pattern, label] of WRITE_PATTERNS) {
        if (pattern.test(cleaned)) found.add(label);
    }
    return [...found];
}

export type ConfirmPolicy = 'writes' | 'always' | 'never';

/**
 * What to ask before running on production; undefined means run without asking.
 * `extra` names effects the code text cannot show, such as calling a method.
 */
export function productionPrompt(
    code: string,
    policy: ConfirmPolicy,
    extra: string[] = [],
): { writes: string[] } | undefined {
    if (policy === 'never') return undefined;
    const writes = [...new Set([...findWrites(code), ...extra])];
    if (policy === 'always' || writes.length > 0) return { writes };
    return undefined;
}

/**
 * Blanks comments and string contents in one pass, so a comment marker inside
 * a string (or a quote inside a comment) cannot hide the code after it. Code
 * interpolated into double-quoted strings and heredocs is kept, and so is SQL
 * text, which the patterns above look for.
 */
export function stripCommentsAndStrings(code: string): string {
    let out = '';
    let index = 0;
    const length = code.length;

    const interpolated = (text: string): string => {
        // Keep "{$expr}" and "${expr}" bodies: they are executable.
        let kept = '';
        for (const match of text.matchAll(/\{\$[^}]*\}|\$\{[^}]*\}/g)) kept += ` ${match[0]} `;
        return kept;
    };
    const sql = (text: string): string =>
        /\b(insert\s+into|update\s+\w+\s+set|delete\s+from|drop\s+table|truncate\s+table|alter\s+table)\b/i.exec(
            text,
        )?.[0] ?? '';

    while (index < length) {
        const char = code[index];
        const next = code[index + 1];

        if (char === '/' && next === '*') {
            const end = code.indexOf('*/', index + 2);
            index = end < 0 ? length : end + 2;
            out += ' ';
            continue;
        }
        if ((char === '/' && next === '/') || (char === '#' && next !== '[')) {
            const end = code.indexOf('\n', index);
            index = end < 0 ? length : end;
            continue;
        }
        if (char === "'" || char === '"') {
            let end = index + 1;
            while (end < length && code[end] !== char) end += code[end] === '\\' ? 2 : 1;
            const body = code.slice(index + 1, end);
            out += char + sql(body) + (char === '"' ? interpolated(body) : '') + char;
            index = end + 1;
            continue;
        }
        if (char === '<' && code.startsWith('<<<', index)) {
            const open = /^<<<[ \t]*(['"]?)([A-Za-z_]\w*)\1\r?\n/.exec(code.slice(index));
            if (open) {
                const start = index + open[0].length;
                const close = new RegExp(`^[ \\t]*${open[2]}\\b`, 'm').exec(code.slice(start));
                const end = close ? start + close.index : length;
                const body = code.slice(start, end);
                out += "'" + sql(body) + (open[1] === "'" ? '' : interpolated(body)) + "'";
                index = close ? end + close[0].length : length;
                continue;
            }
        }
        out += char;
        index++;
    }
    return out;
}
