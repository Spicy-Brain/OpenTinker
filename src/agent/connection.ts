import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { isTarget, type Target } from '../targets/target';

export const SERVER_FILE = 'opentinker-mcp.js';
export const WORKER_FILE = 'worker.php';

/** What the agent server needs to run code in one project. */
export interface AgentProject {
    workspace: string;
    target: Target;
    phpBinary: string;
    bootstrap: string;
}

/** One file per project, so two windows never overwrite each other's. */
export function projectFile(directory: string, workspace: string): string {
    const hash = createHash('sha256').update(workspace).digest('hex').slice(0, 16);
    return path.join(directory, 'projects', `${hash}.json`);
}

export async function readProject(
    directory: string,
    workspace: string,
): Promise<AgentProject | undefined> {
    try {
        const text = await readFile(projectFile(directory, workspace), 'utf8');
        const value = JSON.parse(text) as Partial<AgentProject>;
        if (value.workspace !== workspace || !isTarget(value.target)) return undefined;
        return {
            workspace,
            target: value.target,
            phpBinary: String(value.phpBinary || 'php'),
            bootstrap: String(value.bootstrap || 'auto'),
        };
    } catch {
        return undefined;
    }
}

export async function writeProject(directory: string, project: AgentProject): Promise<void> {
    await replaceFile(
        projectFile(directory, project.workspace),
        JSON.stringify(project, null, 2) + '\n',
    );
}

export async function removeProject(directory: string, workspace: string): Promise<void> {
    await rm(projectFile(directory, workspace), { force: true });
}

/**
 * Puts the server and worker at a path that outlives extension updates, since
 * agents save that path in their own configuration.
 */
export async function installRuntime(
    directory: string,
    files: { server: string; worker: string },
): Promise<void> {
    for (const [name, content] of [
        [SERVER_FILE, files.server],
        [WORKER_FILE, files.worker],
    ] as const) {
        const file = path.join(directory, name);
        const current = await readFile(file, 'utf8').catch(() => undefined);
        if (current !== content) await replaceFile(file, content);
    }
}

/** Write then rename: a server that is starting must never read half a file. */
async function replaceFile(file: string, content: string): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, file);
}

export type AgentClient = 'claude' | 'json';

export interface ServerCommand {
    command: string;
    args: string[];
    env?: Record<string, string>;
}

/** What to paste into an agent's terminal or configuration file. */
export function clientSetup(
    client: AgentClient,
    server: ServerCommand,
    windows = process.platform === 'win32',
): string {
    const entry = {
        command: server.command,
        args: server.args,
        ...(server.env ? { env: server.env } : {}),
    };
    if (client === 'json') return JSON.stringify({ mcpServers: { opentinker: entry } }, null, 2);
    const quote = (value: string): string =>
        /^[\w./:=@-]+$/.test(value)
            ? value
            : windows
              ? `"${value.replaceAll('"', '\\"')}"`
              : `'${value.replaceAll("'", "'\\''")}'`;
    const env = Object.entries(server.env ?? {}).flatMap(([name, value]) => [
        '-e',
        `${name}=${value}`,
    ]);
    return ['claude', 'mcp', 'add', 'opentinker', ...env, '--', server.command, ...server.args]
        .map(quote)
        .join(' ');
}
