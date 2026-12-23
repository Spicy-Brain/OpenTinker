import type * as vscode from 'vscode';

/** How runs behave, as switched in the results panel, status bar and CodeLens. */
export interface RunOptionValues {
    sessionMode: 'fresh' | 'keep';
    rollback: boolean;
    fake: boolean;
}

const KEY = 'opentinker.runOptions';

/**
 * Switches flipped in the UI. They belong to this person and workspace, so
 * they live in workspace state on top of the settings, instead of being
 * written to .vscode/settings.json, which teams commit.
 */
export class RunOptions {
    constructor(
        private readonly memento: vscode.Memento,
        /** What the settings say. */
        private readonly defaults: () => RunOptionValues,
    ) {}

    get(): RunOptionValues {
        return { ...this.defaults(), ...this.overrides() };
    }

    /** Applies a switch. One that matches the settings again is forgotten. */
    async set(change: Partial<RunOptionValues>): Promise<void> {
        const defaults = this.defaults();
        const next: Partial<RunOptionValues> = { ...this.overrides(), ...change };
        for (const name of Object.keys(next) as Array<keyof RunOptionValues>) {
            if (next[name] === defaults[name]) delete next[name];
        }
        await this.memento.update(KEY, Object.keys(next).length ? next : undefined);
    }

    /** A setting was edited: the newest choice wins, so the switch lets go. */
    async forget(names: Array<keyof RunOptionValues>): Promise<void> {
        const next = this.overrides();
        if (!names.some((name) => name in next)) return;
        for (const name of names) delete next[name];
        await this.memento.update(KEY, Object.keys(next).length ? next : undefined);
    }

    private overrides(): Partial<RunOptionValues> {
        const saved = this.memento.get<unknown>(KEY);
        if (!saved || typeof saved !== 'object') return {};
        const { sessionMode, rollback, fake } = saved as Record<string, unknown>;
        return {
            ...(sessionMode === 'fresh' || sessionMode === 'keep' ? { sessionMode } : {}),
            ...(typeof rollback === 'boolean' ? { rollback } : {}),
            ...(typeof fake === 'boolean' ? { fake } : {}),
        };
    }
}
