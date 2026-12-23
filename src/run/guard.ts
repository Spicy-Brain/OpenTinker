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

/** Facades and helpers whose calls only read, or are covered by the patterns above. */
const KNOWN_CLASSES = new Set(
    'App Arr Artisan Auth Blade Bus Cache Carbon CarbonImmutable CarbonInterval CarbonPeriod Collection Config Cookie Crypt DateInterval DateTime DateTimeImmutable DB Event Fluent Gate Hash Http Js Lang LazyCollection Log Mail Notification Number Password Process Queue RateLimiter Redis Request Route Schema Session Storage File Str Stringable Uri URL Uuid Validator View Vite'.split(
        ' ',
    ),
);

/** Query builder, model, collection, string and date methods that only read or compute. */
const KNOWN_METHODS = new Set(
    'add addDay addDays addHours addMinutes addMonth addMonths addWeek addWeeks addYear addYears after afterLast all any append as ascii avg average basename before beforeLast between body camel ceil chunk chunkWhile class collapse collect combine concat connection contains copy count countBy crossJoin cursor cursorPaginate dd ddRawSql diff diffAssoc diffForHumans diffInDays diffInHours diffInMinutes diffInSeconds diffKeys distinct doesntContain doesntExist doesntHave dump dumpRawSql duplicates each eachSpread endOfDay endOfMonth endOfWeek endOfYear endsWith eq every except excerpt exists explode failed filter find findMany findOr findOrFail finish first firstOr firstOrFail firstOrNew firstWhere flatMap flatten flip floor forPage format fresh from fromJson fromQuery fromSub groupBy gt gte having havingRaw headers headline implode inRandomOrder intersect intersectByKeys isEmpty isNotEmpty join joinSub json kebab keyBy keys last lcfirst leftJoin leftJoinSub length limit load loadAvg loadCount loadExists loadMax loadMin loadMissing loadSum lower lt lte ltrim make map mapInto mapSpread mapToGroups mapWithKeys mask max median merge mergeRecursive min mode newQuery now nth object ok offset only pad paginate parse partition pipe pluck plural prepend query random raw rawSql reduce refresh reject replace replaceArray replaceFirst replaceLast reverse rightJoin rtrim search select selectOne selectRaw selectSub setTimezone shuffle simplePaginate singular skip skipUntil skipWhile slice sliding slug snake sole some sort sortBy sortByDesc sortDesc sortKeys split splitIn squish start startOfDay startOfMonth startOfWeek startOfYear startsWith status str stripTags studly sub subDay subDays subHours subMinutes subMonth subMonths subWeek subWeeks subYear subYears substr successful sum swap take takeUntil takeWhile tap timestamp timezone title toArray toBase toDateString toDateTimeString toHtml toIso8601String toJson toRawSql toSql toString today tomorrow trim ucfirst union unionAll unique unless unlessEmpty unlessNotEmpty upper value values when whenEmpty whenNotEmpty words yesterday zip'.split(
        ' ',
    ),
);
const KNOWN_PREFIX =
    /^(get|is|has|where|orWhere|orHas|with|without|orderBy|reorder|latest|oldest)([A-Z]|$)/;

/**
 * Calls into code OpenTinker cannot see: a service, an action, a model method
 * of the app's own. They can do anything, so the production prompt names them
 * instead of suggesting that code without a recognised write is harmless.
 */
export function findOpaqueCalls(code: string): string[] {
    const cleaned = stripCommentsAndStrings(code);
    const found = new Set<string>();
    const short = (name: string): string => name.split('\\').at(-1) ?? name;
    const written = (call: string): boolean =>
        WRITE_PATTERNS.some(([pattern]) => pattern.test(call));
    const calls =
        /(?:\b(?:app|resolve|make)\s*\(\s*([\w\\]+)\s*::\s*class[^)]*\)|\bnew\s+([A-Za-z_\\][\w\\]*)\s*(?:\([^()]*\))?\s*\)?|\b([A-Z][\w\\]*)(?=\s*::\s*\w+\s*\()|(\$\w+)|\))\s*(\??->|::)\s*([a-z_]\w*)\s*\(/gi;

    for (const match of cleaned.matchAll(calls)) {
        const [, resolved, created, called, variable, operator, method] = match;
        if (!method || KNOWN_METHODS.has(method) || KNOWN_PREFIX.test(method)) continue;
        const owner = resolved ?? created ?? called;
        if (called && KNOWN_CLASSES.has(short(called))) continue;
        if (written(`${operator === '::' ? '::' : '->'}${method}(`)) continue;
        found.add(
            owner
                ? `${short(owner)}::${method}()`
                : variable
                  ? `${variable}->${method}()`
                  : `->${method}()`,
        );
    }
    return [...found];
}

export type ConfirmPolicy = 'writes' | 'always' | 'never';

/**
 * What to say before running on production; undefined means run without asking.
 * `extra` names effects the code text cannot show, such as calling a method.
 */
export function productionPrompt(
    code: string,
    policy: ConfirmPolicy,
    extra: string[] = [],
): { writes: string[]; opaque: string[] } | undefined {
    if (policy === 'never') return undefined;
    const writes = [...new Set([...findWrites(code), ...extra])];
    const opaque = extra.length ? [] : findOpaqueCalls(code);
    if (policy !== 'always' && !writes.length && !opaque.length) return undefined;
    return { writes, opaque };
}

/** The production question, in full. Plain about what this check cannot know. */
export function productionMessage(check: {
    /** The target as people know it, e.g. "Staging (ssh · deploy@example.com)". */
    target: string;
    environment: string;
    production: boolean;
    writes: string[];
    opaque: string[];
    rollback: boolean;
    fake: boolean;
}): string {
    const { target, environment, writes, opaque, rollback, fake } = check;
    const shown = opaque.slice(0, 3);
    const more = opaque.length - shown.length;
    const hidden = shown.length
        ? `OpenTinker can't see what ${joinList(more > 0 ? [...shown, `${more} more`] : shown)} ${opaque.length === 1 ? 'does' : 'do'}, so ${opaque.length === 1 ? 'it' : 'they'} may change data or contact people.`
        : '';
    return [
        check.production
            ? `${target} reports APP_ENV=${environment}.`
            : `${target} is a remote server and its environment is "${environment}", so OpenTinker treats it as production. Set the target's environment to change that.`,
        [
            writes.length ? `This code looks like it will ${joinList(writes)}.` : '',
            hidden,
            !writes.length && !hidden
                ? 'Nothing in this code looks like it changes data, but OpenTinker only reads the code itself, not the methods, observers or listeners it sets off.'
                : '',
        ]
            .filter(Boolean)
            .join(' '),
        rollback && fake
            ? 'Rollback and fakes are on: database changes are undone, and mail, notifications, jobs and Laravel HTTP calls are faked. Files, cache, events and other HTTP clients are real.'
            : rollback
              ? 'Rollback is on: database changes are undone. Mail, jobs, files, cache and calls to other services are real.'
              : fake
                ? 'Fakes are on: mail, notifications, jobs and Laravel HTTP calls are faked. Database changes, files, cache and other HTTP clients are real.'
                : 'Everything it does is real.',
    ].join('\n\n');
}

export function joinList(items: string[]): string {
    if (items.length < 2) return items.join('');
    return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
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
