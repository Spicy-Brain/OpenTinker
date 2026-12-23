import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';
import type { Target } from '../src/targets/target';
import { OpenTinkerCodeLens } from '../src/ui/codeLens';

const document = { uri: {} } as vscode.TextDocument;

function lensFor(environment: () => string): OpenTinkerCodeLens {
    return new OpenTinkerCodeLens({
        isScratch: () => true,
        targetFor: () => ({ name: 'Local PHP' }) as Target,
        hasOwnTarget: () => false,
        environment,
        options: () => ({ sessionMode: 'fresh', rollback: false, fake: false }),
        runMethods: () => false,
        tinkerModel: () => false,
    });
}

describe('the line above a scratch file', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it('shows the environment the app reports', async () => {
        const lens = lensFor(() => 'production');
        const titles = (await lens.provideCodeLenses(document)).map((item) => item.command?.title);
        expect(titles).toContain('$(server-environment) Local PHP · production');
    });

    it('asks again when the editor ignored a refresh, as it does once a dialog has focus', () => {
        const lens = lensFor(() => 'production');
        const asked = vi.fn();
        lens.onDidChangeCodeLenses(asked);
        lens.refresh();
        lens.refresh();
        expect(asked).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(5000);
        expect(asked).toHaveBeenCalledTimes(3);
    });

    it('does not ask again when the editor took the new lenses', async () => {
        const lens = lensFor(() => 'production');
        const asked = vi.fn();
        lens.onDidChangeCodeLenses(asked);
        lens.refresh();
        await lens.provideCodeLenses(document);
        vi.advanceTimersByTime(5000);
        expect(asked).toHaveBeenCalledTimes(1);
    });
});
