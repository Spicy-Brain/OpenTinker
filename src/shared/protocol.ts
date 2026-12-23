/**
 * Worker protocol, version 3. The PHP side lives in worker/src and must report
 * the same PROTOCOL_VERSION in its ready frame; test/protocol.test.ts checks
 * that the two stay in step.
 */
export const PROTOCOL_VERSION = 3;

export type ExecutionMode = 'statements' | 'file';

export interface ExecRequest {
    id: string;
    type: 'exec';
    code: string;
    mode: ExecutionMode;
    imports?: string[];
    /** Run in a fresh child process (true) or the kept session (false). */
    fresh: boolean;
    /** Wrap the run in a database transaction and roll it back. */
    rollback: boolean;
    /** Fake mail, notifications, jobs and HTTP calls, and report what they captured. */
    fake?: boolean;
}

export type SimpleRequestType = 'ping' | 'log' | 'scope' | 'reset' | 'modelHints';

export type WorkerRequest =
    | ExecRequest
    | { id: string; type: 'imports'; source: string; line: number }
    | { id: string; type: 'changes'; before?: Record<string, string> }
    | { id: string; type: 'cancel' }
    | { id: string; type: SimpleRequestType }
    | { type: 'shutdown' };

export interface Capabilities {
    fork: boolean;
    parser: boolean;
    database: boolean;
    /** Laravel's mail, notification, bus, queue and HTTP fakes are available. */
    fakes?: boolean;
}

export interface ReadyFrame {
    type: 'ready';
    protocol?: number;
    php: string;
    framework?: 'laravel' | 'composer' | 'custom';
    laravel: string | null;
    psysh?: string;
    env: string;
    basePath: string;
    pid: number;
    capabilities?: Capabilities;
    /** Random per worker process and repeated on its frames; older workers send none. */
    nonce?: string;
}

export interface OutputFrame {
    type: 'output';
    id?: string | null;
    text: string;
    stmt?: number;
    line?: number | null;
}

export interface TableValue {
    columns: string[];
    rows: string[][];
    truncated?: boolean;
}

export interface HtmlPreview {
    html: string;
    kind: 'html' | 'mailable' | 'response';
}

export interface ModelAttribute {
    name: string;
    value: string;
    type: string;
    cast: string | null;
    hidden: boolean;
    dirty: boolean;
}

export interface ModelCard {
    class: string;
    key: string | null;
    keyName: string;
    table: string;
    exists: boolean;
    recentlyCreated: boolean;
    attributes: ModelAttribute[];
    relations: Array<{ name: string; summary: string }>;
    dirty: string[];
}

export interface CopyFormats {
    json?: string;
    php?: string;
}

/** Structured views attached to dump and value frames. All optional. */
export interface ValueViews {
    table?: TableValue;
    preview?: HtmlPreview;
    model?: ModelCard;
    copy?: CopyFormats;
}

export interface DumpFrame extends ValueViews {
    type: 'dump';
    id?: string | null;
    html: string;
    short?: string;
    stmt?: number;
    line?: number | null;
}

export interface ValueFrame extends ValueViews {
    type: 'value';
    id: string;
    html: string;
    short?: string;
    stmt?: number;
    line?: number | null;
}

export interface InlineFrame {
    type: 'inline';
    id: string;
    stmt: number;
    line: number;
    text: string;
    html: string;
}

export interface QueryRecord {
    sql: string;
    bindings: string[];
    time: number | null;
}

export interface SqlSummary {
    total: number;
    time: number;
    repeated: Array<{ sql: string; count: number }>;
}

/** Something a statement would have sent, captured by a fake instead. */
export interface SideEffect {
    kind: 'mail' | 'notification' | 'job' | 'http';
    /** e.g. "App\Mail\Welcome to ada@example.com" or "POST https://api.example.com/charges". */
    summary: string;
    /** Rendered email, when the mailable could be rendered. */
    html?: string;
}

/** Rows changed in one table. Only counted in rollback mode. */
export interface TableChange {
    table: string;
    /** Set when the run changed more than one connection. */
    connection?: string;
    inserted?: number;
    updated?: number;
    deleted?: number;
}

export interface RowChanges {
    changes?: TableChange[];
    /** Write statements whose rows could not be counted (unprepared SQL, upserts). */
    uncountedWrites?: number;
}

export interface StatementFrame extends RowChanges {
    type: 'statement';
    id: string;
    stmt: number;
    line: number;
    endLine?: number;
    ok: boolean;
    ms: number;
    memory: number;
    exit?: string;
    import?: boolean;
    short?: string;
    queries?: QueryRecord[];
    sql?: SqlSummary;
    sideEffects?: SideEffect[];
}

export interface ResultFrame extends RowChanges {
    type: 'result';
    id: string;
    ok: boolean;
    failed?: boolean;
    stopped?: boolean;
    statements?: number;
    ms: number;
    memory: number;
    rolledBack?: boolean | null;
    /** Side effects were faked (true), asked for but not possible here (false), or not asked for. */
    faked?: boolean | null;
    ended?: 'exit' | 'dd' | null;
    sessionReset?: boolean;
    /** What rollback mode could not undo or cover. */
    notices?: string[];
}

/** Sent before a kept-session run when files the session already loaded have changed. */
export interface StaleFrame {
    type: 'stale';
    id: string;
    files: string[];
}

export interface TraceFrame {
    file: string | null;
    line: number | null;
    call: string;
    kind: 'scratch' | 'app' | 'vendor' | 'internal';
}

export interface ErrorFrame {
    type: 'error';
    id: string;
    stmt?: number;
    line?: number | null;
    ok: false;
    errorClass: string;
    message: string;
    scratchLine?: number;
    file?: string | null;
    errorLine?: number;
    frames?: TraceFrame[];
    ms: number;
}

export interface ScopeVariable {
    name: string;
    type?: string;
    short?: string;
    html: string;
}

export interface ScopeFrame {
    type: 'scope';
    id: string;
    vars: ScopeVariable[];
    truncated?: boolean;
}

export interface ImportsFrame {
    type: 'imports';
    id: string;
    statements: string[];
}

/** Files the worker loaded while booting that have changed since. */
export interface ChangesFrame {
    type: 'changes';
    id: string;
    files: string[];
    /** Contents of recently written files, for the worker that replaces this one. */
    hashes?: Record<string, string>;
}

export interface PongFrame extends Omit<ReadyFrame, 'type'> {
    type: 'pong';
    id: string;
}

export interface LogFrame {
    type: 'log';
    id: string;
    path: string;
    lines: string;
}

export interface ResetFrame {
    type: 'reset';
    id: string;
    ok: boolean;
}

export interface ModelHintsFrame {
    type: 'modelHints';
    id: string;
    php: string;
    count: number;
    skipped: string[];
}

export interface UnsupportedFrame {
    type: 'unsupported';
    id: string;
    request: string;
}

export interface FatalFrame {
    type: 'fatal';
    message: string;
}

export type WorkerFrame =
    | ReadyFrame
    | OutputFrame
    | DumpFrame
    | ValueFrame
    | InlineFrame
    | StatementFrame
    | ResultFrame
    | ErrorFrame
    | StaleFrame
    | ScopeFrame
    | ImportsFrame
    | ChangesFrame
    | PongFrame
    | LogFrame
    | ResetFrame
    | ModelHintsFrame
    | UnsupportedFrame
    | FatalFrame;

/** Frames that belong to a run and are shown in the results panel. */
export type RunFrame =
    | OutputFrame
    | DumpFrame
    | ValueFrame
    | InlineFrame
    | StatementFrame
    | ResultFrame
    | ErrorFrame
    | StaleFrame
    | FatalFrame;

const RUN_FRAME_TYPES = new Set([
    'output',
    'dump',
    'value',
    'inline',
    'statement',
    'result',
    'error',
    'stale',
    'fatal',
]);

export function isRunFrame(frame: WorkerFrame): frame is RunFrame {
    return RUN_FRAME_TYPES.has(frame.type);
}

/** Response frames that settle a pending request with the same id. */
export const RESPONSE_TYPES = new Set([
    'result',
    'pong',
    'log',
    'scope',
    'imports',
    'changes',
    'reset',
    'modelHints',
    'unsupported',
]);

export function isWorkerFrame(value: unknown): value is WorkerFrame {
    return (
        typeof value === 'object' &&
        value !== null &&
        typeof (value as { type?: unknown }).type === 'string'
    );
}

export function encodeRequest(request: WorkerRequest): string {
    return JSON.stringify(request) + '\n';
}

/**
 * Decodes newline-delimited JSON frames from arbitrary chunks.
 * Tolerates CRLF line endings so Windows and WSL transports work unchanged.
 */
export class LineDecoder {
    /** Pieces of the unfinished last line, joined only once its newline arrives. */
    private pending: string[] = [];

    /** Only the new chunk is scanned, so a large frame arriving in many chunks costs linear time. */
    push(chunk: string): string[] {
        const parts = chunk.split('\n');
        const rest = parts.pop() ?? '';
        const lines: string[] = [];

        if (parts.length > 0) {
            this.pending.push(parts[0]);
            lines.push(this.pending.join(''), ...parts.slice(1));
            this.pending = [];
        }

        if (rest !== '') this.pending.push(rest);

        return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
    }

    reset(): void {
        this.pending = [];
    }
}

/** Removes ANSI colour codes from stray process output. */
export function stripAnsi(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}
