import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { createTransport } from '../session/transports';
import { readProject, WORKER_FILE } from './connection';
import { AgentRunner } from './runner';
import { McpServer } from './server';
import { agentTools, INSTRUCTIONS } from './tools';

declare const OPENTINKER_VERSION: string;

/** How long the worker gets to stop its runs before this process goes. */
const EXIT_GRACE_MS = 2000;

const workspace = process.argv
    .find((arg) => arg.startsWith('--project='))
    ?.slice('--project='.length);
if (!workspace) {
    console.error('Usage: node opentinker-mcp.js --project=/path/to/your/app');
    process.exit(2);
}

// Installed next to this file by the extension; see connection.ts.
const directory = __dirname;
const runner = new AgentRunner({
    project: () => readProject(directory, workspace),
    transport: ({ target, phpBinary, bootstrap }) =>
        createTransport(target, {
            workspaceFolder: workspace,
            workingDir: target.kind === 'local' ? workspace : target.workingDir,
            phpBinary,
            storageDir: directory,
            workerSource: readFileSync(path.join(directory, WORKER_FILE), 'utf8'),
            bootstrap,
        }),
    // Standard output is the protocol, so everything else goes to standard error.
    log: (line) => console.error(`[opentinker] ${line}`),
});
const server = new McpServer(
    { name: 'opentinker', title: 'OpenTinker', version: OPENTINKER_VERSION },
    INSTRUCTIONS,
    agentTools(runner),
    (message) => process.stdout.write(JSON.stringify(message) + '\n'),
);

let closing = false;
function close(): void {
    if (closing) return;
    closing = true;
    runner.dispose();
    setTimeout(() => process.exit(0), EXIT_GRACE_MS).unref();
}

createInterface({ input: process.stdin })
    .on('line', (line) => server.receive(line))
    .on('close', close);
process.on('SIGTERM', close);
process.on('SIGINT', close);
process.stdout.on('error', close);
