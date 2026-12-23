import type {
    PanelAction,
    PanelContext,
    RunView,
    StatementChange,
} from '../../shared/panelMessages';
import type {
    DumpFrame,
    ErrorFrame,
    FatalFrame,
    QueryRecord,
    ResultFrame,
    RunFrame,
    SideEffect,
    SqlSummary,
    TableChange,
    ValueFrame,
} from '../../shared/protocol';

export type CardItem =
    | { kind: 'output'; text: string }
    | { kind: 'value'; frame: DumpFrame | ValueFrame }
    | { kind: 'inline'; text: string }
    | { kind: 'error'; frame: ErrorFrame | FatalFrame };

export interface Card {
    stmt: number;
    /** Line within the executed code (1-based). */
    line: number;
    endLine: number;
    items: CardItem[];
    status: 'running' | 'ok' | 'failed' | 'ended';
    ms?: number;
    exit?: string;
    import: boolean;
    queries: QueryRecord[];
    sql?: SqlSummary;
    /** What the statement would have sent, captured by fakes. */
    sideEffects: SideEffect[];
    /** Rows it changed, counted in rollback mode. */
    changes: TableChange[];
    change?: StatementChange;
}

export interface RunModel {
    run: RunView | null;
    cards: Map<number, Card>;
    result: ResultFrame | null;
    running: boolean;
    stored: boolean;
    /** Files changed since the kept session loaded them: it still runs the old code. */
    stale: string[];
}

export function emptyRun(): RunModel {
    return { run: null, cards: new Map(), result: null, running: false, stored: false, stale: [] };
}

export function beginRun(run: RunView): RunModel {
    return { run, cards: new Map(), result: null, running: true, stored: false, stale: [] };
}

export function cardFor(
    model: RunModel,
    stmt: number | undefined,
    line: number | null | undefined,
): Card {
    const key = Math.max(0, stmt ?? 0);
    let card = model.cards.get(key);
    if (!card) {
        card = {
            stmt: key,
            line: line ?? 1,
            endLine: line ?? 1,
            items: [],
            status: 'running',
            import: false,
            queries: [],
            sideEffects: [],
            changes: [],
        };
        model.cards.set(key, card);
    }
    return card;
}

/** Applies one frame. Returns the card it changed, if any. */
export function applyFrame(model: RunModel, frame: RunFrame): Card | undefined {
    switch (frame.type) {
        case 'result':
            model.result = frame;
            model.running = false;
            for (const card of model.cards.values()) {
                if (card.status === 'running') card.status = frame.ok ? 'ok' : 'failed';
            }
            return undefined;
        case 'stale':
            model.stale = frame.files;
            return undefined;
        case 'output': {
            // Echo output arrives in fragments (PsySH flushes each echo), so a
            // fragment that is only "\n" still belongs to the text before it.
            const existing = model.cards.get(Math.max(0, frame.stmt ?? 0));
            const last = existing?.items.at(-1);
            if (existing && last?.kind === 'output') {
                last.text += frame.text;
                return existing;
            }
            if (!frame.text.trim()) return undefined;
            const card = cardFor(model, frame.stmt, frame.line);
            card.items.push({ kind: 'output', text: frame.text });
            return card;
        }
        case 'dump':
        case 'value': {
            const card = cardFor(model, frame.stmt, frame.line);
            card.items.push({ kind: 'value', frame });
            return card;
        }
        case 'inline': {
            const card = cardFor(model, frame.stmt, frame.line);
            card.items.push({ kind: 'inline', text: frame.text });
            return card;
        }
        case 'error':
        case 'fatal': {
            const stmt = frame.type === 'error' ? frame.stmt : undefined;
            const line = frame.type === 'error' ? frame.line : undefined;
            const card = cardFor(model, stmt, line);
            card.items.push({ kind: 'error', frame });
            card.status = 'failed';
            return card;
        }
        case 'statement': {
            const card = cardFor(model, frame.stmt, frame.line);
            card.line = frame.line;
            card.endLine = frame.endLine ?? frame.line;
            card.ms = frame.ms;
            card.exit = frame.exit;
            card.import = frame.import === true;
            card.queries = frame.queries ?? [];
            card.sql = frame.sql;
            card.sideEffects = frame.sideEffects ?? [];
            card.changes = frame.changes ?? [];
            card.status = frame.ok ? (frame.exit ? 'ended' : 'ok') : 'failed';
            return card;
        }
    }
}

/** Import statements that ran cleanly are noise; hide them like Tinkerwell does. */
export function isHidden(card: Card): boolean {
    return (
        card.import &&
        card.status === 'ok' &&
        card.items.length === 0 &&
        card.sideEffects.length === 0
    );
}

export function orderedCards(model: RunModel): Card[] {
    return [...model.cards.values()].sort((a, b) => a.stmt - b.stmt);
}

export function queryCount(model: RunModel): number {
    let total = 0;
    for (const card of model.cards.values()) total += card.sql?.total ?? card.queries.length;
    return total;
}

export function sourceLine(run: RunView | null, line: number): number {
    return Math.max(1, (run?.sourceLine ?? 1) + line - 1);
}

export function excerpt(run: RunView | null, line: number, endLine = line): string {
    const lines = (run?.code ?? '').split('\n');
    const first = (lines[line - 1] ?? '').trim();
    return endLine > line ? `${first} …` : first;
}

const plural = (count: number, one: string, many = `${one}s`): string =>
    `${count} ${count === 1 ? one : many}`;

/** How the run ended, in a word or two. */
export function statusText(result: ResultFrame): string {
    if (result.stopped) return 'Stopped';
    if (result.ended === 'dd') return 'Ended by dd()';
    if (result.ended === 'exit') return 'Ended by exit()';
    return result.ok ? 'Completed' : 'Failed';
}

/** What the run did, in numbers. */
export function detailTexts(model: RunModel): string[] {
    const result = model.result;
    if (!result) return [];
    const queries = queryCount(model);
    return [
        plural(orderedCards(model).filter((card) => !isHidden(card)).length, 'statement'),
        queries ? plural(queries, 'query', 'queries') : '',
        result.ms ? formatMs(result.ms) : '',
    ].filter(Boolean);
}

/** The whole result as one sentence, for screen readers. */
export function summaryText(model: RunModel): string {
    if (!model.result) return '';
    return [
        statusText(model.result),
        ...detailTexts(model),
        ...outcomes(model).map((item) => [item.title, ...(item.lines ?? [])].join(': ')),
    ].join(' · ');
}

/** Something the user should know about a finished run beyond its results. */
export interface Outcome {
    tone: 'safe' | 'warn' | 'info';
    icon: 'shield' | 'muted' | 'warning' | 'reload';
    title: string;
    detail?: string;
    lines?: string[];
    action?: { label: string; action: PanelAction; title: string };
}

export function outcomes(model: RunModel): Outcome[] {
    const { run, result, stale } = model;
    const found: Outcome[] = [];

    if (stale.length)
        found.push({
            tone: 'warn',
            icon: 'warning',
            title: 'This run used older code',
            detail: `${fileList(stale)} changed after the session started.`,
            action: {
                label: 'Restart session',
                action: 'restartSession',
                title: 'Boot the app again to load the new code. This clears the variables.',
            },
        });
    if (run?.reloaded.length)
        found.push({
            tone: 'info',
            icon: 'reload',
            title: 'Reloaded the app first',
            detail: `${fileList(run.reloaded)} had changed.`,
        });
    if (!result) return found;

    if (result.rolledBack === true) {
        const lines = (result.changes ?? []).map(changeText);
        const uncounted = result.uncountedWrites ?? 0;
        if (uncounted)
            lines.push(`${plural(uncounted, 'more write')} whose rows could not be counted`);
        found.push({
            tone: 'safe',
            icon: 'shield',
            title: lines.length ? 'Rolled back, nothing was saved' : 'Rollback was on',
            ...(lines.length ? { lines } : { detail: 'This code changed no rows.' }),
            ...(lines.length && result.ok
                ? {
                      action: {
                          label: 'Run and keep changes',
                          action: 'runAndKeep' as const,
                          title: 'Run the same code again without rollback. New ids, dates and data can differ from what you see here.',
                      },
                  }
                : {}),
        });
    }
    if (result.rolledBack === false)
        found.push({
            tone: 'warn',
            icon: 'warning',
            title: 'Some changes may have been saved',
            detail: 'Rollback could not cover everything. The output below says what.',
        });
    if (result.faked === true) {
        const effects = [...model.cards.values()].flatMap((card) => card.sideEffects);
        if (effects.length)
            found.push({
                tone: 'safe',
                icon: 'muted',
                title: `Faked ${sideEffectText(effects)}`,
                detail: 'Nothing was sent.',
            });
    }
    if (result.faked === false)
        found.push({
            tone: 'warn',
            icon: 'warning',
            title: 'Side effects were not faked',
            detail: 'Anything this run sent was real.',
        });
    if (result.sessionReset)
        found.push({
            tone: 'info',
            icon: 'reload',
            title: 'The session was reset',
            detail: 'Its variables are gone.',
        });
    return found;
}

/** "orders: 1 updated, 8 deleted" */
export function changeText(change: TableChange): string {
    const counts = [
        change.inserted ? `${change.inserted} inserted` : '',
        change.updated ? `${change.updated} updated` : '',
        change.deleted ? `${change.deleted} deleted` : '',
    ].filter(Boolean);
    return `${change.connection ? `${change.connection}.` : ''}${change.table}: ${counts.join(', ')}`;
}

const SIDE_EFFECT_NAMES: Record<SideEffect['kind'], [string, string]> = {
    mail: ['email', 'emails'],
    notification: ['notification', 'notifications'],
    job: ['job', 'jobs'],
    http: ['HTTP request', 'HTTP requests'],
};

export function sideEffectName(kind: SideEffect['kind']): string {
    return kind === 'http' ? 'HTTP' : SIDE_EFFECT_NAMES[kind][0];
}

/** "1 email, 2 jobs" */
export function sideEffectText(effects: SideEffect[]): string {
    const counts = new Map<SideEffect['kind'], number>();
    for (const effect of effects) counts.set(effect.kind, (counts.get(effect.kind) ?? 0) + 1);
    return [...counts].map(([kind, count]) => plural(count, ...SIDE_EFFECT_NAMES[kind])).join(', ');
}

/** "User.php, app.php and 3 more" */
function fileList(files: string[]): string {
    const names = files.map((file) => file.split(/[\\/]/).at(-1) ?? file);
    if (names.length > 3) return `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`;
    if (names.length < 2) return names.join('');
    return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

export function formatMs(ms: number): string {
    if (ms < 1) return '<1 ms';
    if (ms < 1000) return `${ms.toFixed(ms < 10 ? 1 : 0)} ms`;
    return `${(ms / 1000).toFixed(2)} s`;
}

export function emptyContext(): PanelContext {
    return {
        targetName: 'No target',
        targetDetail: '',
        environment: 'unknown',
        sessionMode: 'fresh',
        rollback: false,
        fake: false,
        state: 'idle',
        fork: true,
        hasTarget: false,
        scratchName: '',
    };
}

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;

/** Whether a column holds only numbers, leaving out empty cells. */
export function isNumeric(cells: string[]): boolean {
    const filled = cells.filter((cell) => cell !== '' && cell !== 'null');
    return filled.length > 0 && filled.every((cell) => NUMBER.test(cell));
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** Row order for a sorted column. Empty cells come last either way. */
export function sortedRows(rows: string[][], column: number, descending: boolean): number[] {
    const numeric = isNumeric(rows.map((row) => row[column] ?? ''));
    const empty = (cell: string): boolean => cell === '' || cell === 'null';
    return rows
        .map((_, index) => index)
        .sort((a, b) => {
            const left = rows[a]?.[column] ?? '';
            const right = rows[b]?.[column] ?? '';
            if (empty(left) || empty(right)) return Number(empty(left)) - Number(empty(right));
            const order = numeric ? Number(left) - Number(right) : collator.compare(left, right);
            return (descending ? -order : order) || a - b;
        });
}

/**
 * Tables as CSV, guarding against spreadsheet formula injection. Plain
 * numbers such as -12.50 are left alone; only text that a spreadsheet would
 * treat as a formula gets a leading quote.
 */
export function toCsv(columns: string[], rows: string[][]): string {
    const quote = (value: string): string => {
        const formula = '=+-@\t\r'.includes(value.charAt(0)) && !NUMBER.test(value);
        const safe = value && formula ? `'${value}` : value;
        return `"${safe.replaceAll('"', '""')}"`;
    };
    return [columns, ...rows]
        .map((row) => row.map((cell) => quote(cell ?? '')).join(','))
        .join('\r\n');
}

export function toMarkdown(columns: string[], rows: string[][]): string {
    const escape = (value: string): string =>
        (value ?? '')
            .replaceAll('\\', '\\\\')
            .replaceAll('|', '\\|')
            .replace(/\r\n?|\n/g, ' ');
    return [
        `| ${columns.map(escape).join(' | ')} |`,
        `| ${columns.map(() => '---').join(' | ')} |`,
        ...rows.map((row) => `| ${row.map(escape).join(' | ')} |`),
    ].join('\n');
}
