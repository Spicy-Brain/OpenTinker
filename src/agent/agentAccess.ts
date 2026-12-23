import { execFile } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';
import {
    installRuntime,
    projectFile,
    removeProject,
    SERVER_FILE,
    writeProject,
    type AgentProject,
    type ServerCommand,
} from './connection';

const OLDEST_NODE = 20;

/**
 * Lets AI agents run code in this project through the bundled MCP server, once
 * the user has asked for it. The editor keeps the project's target up to date;
 * the server reads it for each call, so disconnecting takes effect at once.
 */
export class AgentAccess {
    constructor(
        private readonly directory: string,
        private readonly dist: string,
    ) {}

    async isConnected(workspace: string): Promise<boolean> {
        return access(projectFile(this.directory, workspace)).then(
            () => true,
            () => false,
        );
    }

    async connect(project: AgentProject): Promise<ServerCommand> {
        const [server, worker] = await Promise.all([
            readFile(path.join(this.dist, 'mcp.js'), 'utf8'),
            readFile(path.join(this.dist, 'worker.php'), 'utf8'),
        ]);
        await installRuntime(this.directory, { server, worker });
        await writeProject(this.directory, project);
        const args = [path.join(this.directory, SERVER_FILE), `--project=${project.workspace}`];
        if (await hasNode()) return { command: 'node', args };
        // VS Code can stand in for Node, so nobody has to install it for this.
        return { command: process.execPath, args, env: { ELECTRON_RUN_AS_NODE: '1' } };
    }

    async disconnect(workspace: string): Promise<void> {
        await removeProject(this.directory, workspace);
    }

    /** Hands a changed target, setting or extension version to agents already connected. */
    async refresh(project: AgentProject): Promise<void> {
        if (await this.isConnected(project.workspace)) await this.connect(project);
    }
}

async function hasNode(): Promise<boolean> {
    try {
        const { stdout } = await promisify(execFile)('node', ['--version'], { timeout: 5000 });
        return Number(/^v(\d+)/.exec(stdout)?.[1] ?? 0) >= OLDEST_NODE;
    } catch {
        return false;
    }
}
