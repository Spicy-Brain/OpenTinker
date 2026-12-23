import { randomUUID } from 'node:crypto';
import { TinkerSession } from '../session/session';
import type { Transport } from '../session/transport';
import { isRunFrame, type RunFrame, type WorkerFrame } from '../shared/protocol';
import type { AgentProject } from './connection';
import { appRefusal, refusals, targetRefusal } from './policy';
import { runReport } from './report';

export interface Answer {
    text: string;
    isError: boolean;
}

export interface RunnerHost {
    /** The project as the editor last described it; undefined once disconnected. */
    project(): Promise<AgentProject | undefined>;
    transport(project: AgentProject): Transport;
    log(line: string): void;
}

const MAX_FRAMES = 2000;
const STOP_GRACE_MS = 3000;
const MAX_MODELS = 30_000;

/** Runs code for an agent. Every run is fresh, rolled back and faked; there is no way to ask otherwise. */
export class AgentRunner {
    private session?: TinkerSession;
    /** The project the session was made for. */
    private key = '';
    private frames: RunFrame[] = [];
    private runId = '';

    constructor(private readonly host: RunnerHost) {}

    async run(code: string, timeoutMs: number, signal?: AbortSignal): Promise<Answer> {
        const refused = refusals(code);
        if (refused.length)
            return refuse(
                `Not run. This code would ${refused.join('; it would also ')}. Neither rollback nor fakes would undo that. Ask the user to run it in OpenTinker themselves if it is needed.`,
            );
        const ready = await this.ready();
        if (typeof ready === 'string') return refuse(ready);
        const session = ready;
        if (signal?.aborted) return refuse('Cancelled before it ran.');

        // Without pcntl the worker cannot fork, so each run needs its own process.
        if (!session.capabilities.fork && session.hasExecuted) await session.restart();

        const id = randomUUID();
        this.runId = id;
        this.frames = [];
        let timedOut = false;
        let grace: NodeJS.Timeout | undefined;
        const stop = (): void => {
            if (!session.capabilities.fork) return session.stop('Run stopped');
            session.cancel(id);
            grace = setTimeout(() => session.stop('Run stopped'), STOP_GRACE_MS);
        };
        const timer = setTimeout(() => {
            timedOut = true;
            stop();
        }, timeoutMs);
        signal?.addEventListener('abort', stop, { once: true });

        try {
            const result = await session.exec({
                id,
                code,
                mode: 'statements',
                imports: [],
                fresh: true,
                rollback: true,
                fake: true,
            });
            const report = runReport(code, this.frames, result);
            const text = timedOut
                ? `Stopped after ${timeoutMs / 1000} s. Pass a longer timeout_seconds if it needs one.\n${report.text}`
                : report.text;
            return { text, isError: !report.ok };
        } catch (error) {
            return refuse(
                timedOut
                    ? `Stopped after ${timeoutMs / 1000} s.`
                    : `The run ended early: ${message(error)}`,
            );
        } finally {
            clearTimeout(timer);
            clearTimeout(grace);
            signal?.removeEventListener('abort', stop);
            this.runId = '';
            this.frames = [];
        }
    }

    /** The app's versions and its models with their columns. */
    async describe(): Promise<Answer> {
        const ready = await this.ready();
        if (typeof ready === 'string') return refuse(ready);
        const info = ready.readyInfo;
        const lines = [
            `Laravel ${info?.laravel ?? '?'}, PHP ${info?.php ?? '?'}, APP_ENV=${info?.env ?? '?'}`,
            `Project: ${info?.basePath ?? '?'}`,
        ];
        try {
            const hints = await ready.modelHints();
            const models = hints.php.slice(0, MAX_MODELS);
            lines.push(
                '',
                hints.count
                    ? `Models and their columns (${hints.count}):\n${models}${hints.php.length > models.length ? '\n[Cut off here.]' : ''}`
                    : 'No Eloquent models were found.',
            );
        } catch (error) {
            lines.push('', `Could not read the models: ${message(error)}`);
        }
        return { text: lines.join('\n'), isError: false };
    }

    dispose(): void {
        this.session?.dispose();
        this.session = undefined;
    }

    /** A session with the project's current code, or why there can't be one. */
    private async ready(): Promise<TinkerSession | string> {
        const project = await this.host.project();
        if (!project) {
            this.dispose();
            return 'OpenTinker is not connected to this project. Ask the user to run "OpenTinker: Connect an AI Agent" in VS Code.';
        }
        const refused = targetRefusal(project.target);
        if (refused) {
            this.dispose();
            return refused;
        }

        const key = JSON.stringify(project);
        if (!this.session || key !== this.key) {
            this.dispose();
            this.key = key;
            this.session = new TinkerSession(this.host.transport(project), {
                onFrame: (frame) => this.collect(frame),
                onStatus: (status, detail) =>
                    this.host.log(`worker ${status}${detail ? `: ${detail}` : ''}`),
            });
        }
        const session = this.session;
        try {
            await session.ensureStarted();
            // Agents edit code between runs, so this is the usual case.
            const files = await session.reloadIfChanged();
            if (files.length) this.host.log(`reloaded: ${files.join(', ')}`);
        } catch (error) {
            this.dispose();
            return `The app did not start: ${message(error)}`;
        }
        // Checked on every call: an edited .env can change it.
        return appRefusal(session.readyInfo) ?? session;
    }

    private collect(frame: WorkerFrame): void {
        if (!this.runId || !isRunFrame(frame) || frame.type === 'result') return;
        const id = 'id' in frame ? frame.id : undefined;
        if (id && id !== this.runId) return;
        if (this.frames.length < MAX_FRAMES) this.frames.push(frame);
    }
}

function refuse(text: string): Answer {
    return { text, isError: true };
}

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
