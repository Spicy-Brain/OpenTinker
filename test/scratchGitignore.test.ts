import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type * as vscode from 'vscode';
import { ScratchManager } from '../src/scratch/scratchManager';

describe('scratch files and git', () => {
    let folder: string;
    let scratch: ScratchManager;
    const write = (text: string): Promise<void> =>
        writeFile(path.join(folder, '.gitignore'), text, 'utf8');
    const read = (): Promise<string> => readFile(path.join(folder, '.gitignore'), 'utf8');

    beforeEach(async () => {
        folder = await mkdtemp(path.join(tmpdir(), 'opentinker-git-'));
        scratch = new ScratchManager(
            { uri: { fsPath: folder } } as unknown as vscode.WorkspaceFolder,
            '.tinker',
        );
    });
    afterEach(() => rm(folder, { recursive: true, force: true }));

    it('has nothing to ask without a .gitignore', async () => {
        expect(await scratch.gitignoreQuestion()).toBeUndefined();
        await scratch.updateGitignore();
        await expect(read()).rejects.toThrow();
    });

    it('asks once, adds its rules and leaves the rest alone', async () => {
        await write('/vendor\n.env\n\n');
        expect(await scratch.gitignoreQuestion()).toContain('Keep scratch files out of git?');
        await scratch.updateGitignore();
        const text = await read();
        expect(text.startsWith('/vendor\n.env\n')).toBe(true);
        expect(text).toContain('.tinker');
        expect(await scratch.gitignoreQuestion()).toBeUndefined();
    });

    it('offers to share snippets when the whole folder is ignored', async () => {
        await write('.tinker/\n');
        expect(await scratch.gitignoreQuestion()).toContain('Let shared snippets');
        await scratch.updateGitignore();
        expect((await read()).split('\n')).not.toContain('.tinker/');
        expect(await scratch.gitignoreQuestion()).toBeUndefined();
    });

    it('understands the same rules written with a leading slash', async () => {
        await write('/.tinker/*\n!/.tinker/snippets/\n');
        expect(await scratch.gitignoreQuestion()).toBeUndefined();

        await write('/.tinker\n');
        expect(await scratch.gitignoreQuestion()).toContain('Let shared snippets');
        await scratch.updateGitignore();
        expect((await read()).split('\n')).not.toContain('/.tinker');
        expect(await scratch.gitignoreQuestion()).toBeUndefined();
    });
});
