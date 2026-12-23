import { describe, expect, it } from 'vitest';
import type { Memento } from 'vscode';
import { RunOptions, type RunOptionValues } from '../src/state/runOptions';

function setup(settings: Partial<RunOptionValues> = {}) {
    const saved = new Map<string, unknown>();
    const defaults: RunOptionValues = {
        sessionMode: 'fresh',
        rollback: false,
        fake: false,
        ...settings,
    };
    const memento = {
        get: (key: string) => saved.get(key),
        update: async (key: string, value: unknown) =>
            void (value === undefined ? saved.delete(key) : saved.set(key, value)),
    } as unknown as Memento;
    return { options: new RunOptions(memento, () => defaults), defaults, saved, memento };
}

describe('run options', () => {
    it('starts from the settings and keeps switches in workspace state', async () => {
        const { options, defaults, memento } = setup({ fake: true });
        expect(options.get()).toEqual({ sessionMode: 'fresh', rollback: false, fake: true });
        await options.set({ rollback: true });
        expect(options.get().rollback).toBe(true);
        // A new window sees the same switch; the settings stay as they were.
        expect(new RunOptions(memento, () => defaults).get().rollback).toBe(true);
        expect(defaults.rollback).toBe(false);
    });

    it('forgets a switch that matches the settings again', async () => {
        const { options, defaults, saved } = setup();
        await options.set({ rollback: true });
        await options.set({ rollback: false });
        expect(saved.size).toBe(0);
        defaults.rollback = true;
        expect(options.get().rollback).toBe(true);
    });

    it('lets an edited setting win over an earlier switch', async () => {
        const { options, defaults } = setup();
        await options.set({ sessionMode: 'keep', rollback: true });
        defaults.sessionMode = 'fresh';
        await options.forget(['sessionMode']);
        expect(options.get()).toEqual({ sessionMode: 'fresh', rollback: true, fake: false });
    });

    it('ignores damaged state', () => {
        const { options, saved } = setup();
        for (const value of ['x', 7, { rollback: 'yes', sessionMode: 'other' }]) {
            saved.set('opentinker.runOptions', value);
            expect(options.get()).toEqual({ sessionMode: 'fresh', rollback: false, fake: false });
        }
    });
});
