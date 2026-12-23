import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

const TEMPLATE = `<?php

// OpenTinker scratch file: Ctrl/Cmd+Enter runs it against your app.
// End a line with //? to see its value inline.

`;

/** Git rules: scratch files stay private, shared snippets can be committed. */
export function gitignoreRules(dirName: string): string[] {
    return [`${dirName}/*`, `!${dirName}/snippets/`];
}

/** A rule without its spaces and leading slash: "/.tinker/*" does the same as ".tinker/*". */
function normalizeRule(line: string): string {
    return line.trim().replace(/^(!?)\//, '$1');
}

export class ScratchManager {
    constructor(
        private readonly workspaceFolder: vscode.WorkspaceFolder,
        private readonly dirName: string,
    ) {}

    get directory(): string {
        return path.join(this.workspaceFolder.uri.fsPath, this.dirName);
    }

    get snippetsDirectory(): string {
        return path.join(this.directory, 'snippets');
    }

    /** Scratch files are PHP files directly in the scratch folder (not snippets or helpers). */
    isScratch(uri: vscode.Uri): boolean {
        if (uri.scheme !== 'file') return false;
        return (
            path.dirname(uri.fsPath) === this.directory &&
            uri.fsPath.endsWith('.php') &&
            !path.basename(uri.fsPath).startsWith('_')
        );
    }

    async ensureDirectory(): Promise<void> {
        await fs.mkdir(this.directory, { recursive: true });
    }

    async list(): Promise<vscode.Uri[]> {
        let entries: string[];
        try {
            entries = await fs.readdir(this.directory);
        } catch {
            return [];
        }
        const withTimes = await Promise.all(
            entries
                .filter((entry) => entry.endsWith('.php') && !entry.startsWith('_'))
                .map(async (entry) => {
                    const file = path.join(this.directory, entry);
                    const stat = await fs.stat(file).catch(() => undefined);
                    return { file, time: stat?.mtimeMs ?? 0 };
                }),
        );
        return withTimes
            .sort((a, b) => b.time - a.time)
            .map((entry) => vscode.Uri.file(entry.file));
    }

    async create(content = TEMPLATE, prefix = 'scratch'): Promise<vscode.Uri> {
        await this.ensureDirectory();
        const entries = new Set(await fs.readdir(this.directory));
        let index = 1;
        while (entries.has(`${prefix}-${index}.php`)) index++;
        const file = path.join(this.directory, `${prefix}-${index}.php`);
        await fs.writeFile(file, content, 'utf8');
        return vscode.Uri.file(file);
    }

    /**
     * What to ask before changing .gitignore, which should keep scratch files
     * out of git while letting shared snippets in; undefined when there is
     * nothing to change. OpenTinker never edits it without asking.
     */
    async gitignoreQuestion(): Promise<string | undefined> {
        const lines = (await this.gitignoreLines())?.map(normalizeRule);
        if (!lines || gitignoreRules(this.dirName).every((rule) => lines.includes(rule)))
            return undefined;
        return this.ignoresAll(lines)
            ? 'Let shared snippets be committed? Scratch files stay ignored.'
            : 'Keep scratch files out of git? Shared snippets can still be committed.';
    }

    async updateGitignore(): Promise<void> {
        const lines = await this.gitignoreLines();
        if (!lines) return;
        const kept = lines.filter((line) => !this.ignoresAll([normalizeRule(line)]));
        while (kept.length && kept[kept.length - 1] === '') kept.pop();
        const missing = gitignoreRules(this.dirName).filter(
            (rule) => !kept.map(normalizeRule).includes(rule),
        );
        await fs.writeFile(this.gitignore, [...kept, ...missing].join('\n') + '\n', 'utf8');
    }

    private get gitignore(): string {
        return path.join(this.workspaceFolder.uri.fsPath, '.gitignore');
    }

    private async gitignoreLines(): Promise<string[] | undefined> {
        const content = await fs.readFile(this.gitignore, 'utf8').catch(() => undefined);
        return content?.split(/\r?\n/);
    }

    /** Whether the whole folder is ignored, snippets included. */
    private ignoresAll(lines: string[]): boolean {
        return lines.includes(`${this.dirName}/`) || lines.includes(this.dirName);
    }

    async open(
        uri: vscode.Uri,
        column: vscode.ViewColumn = vscode.ViewColumn.One,
    ): Promise<vscode.TextEditor> {
        const document = await vscode.workspace.openTextDocument(uri);
        return vscode.window.showTextDocument(document, { viewColumn: column, preview: false });
    }
}
