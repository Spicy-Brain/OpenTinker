/* global process, console, setTimeout, clearTimeout */
// Starts the built MCP server (dist/mcp.js) as an agent would and uses it on a
// disposable Laravel app. It adds and removes a probe class and changes .env
// for a moment, so never point it at a real project.
//
//   node test/integration/agent.mjs /path/to/throwaway-laravel-app [--php=/path/to/php]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const app = path.resolve(process.argv.slice(2).find((arg) => !arg.startsWith('--')) ?? '');
const php = process.argv.find((arg) => arg.startsWith('--php='))?.slice('--php='.length) ?? 'php';
if (!process.argv[2]) {
    console.error('Pass the path of a Laravel app to test against.');
    process.exit(2);
}

// The layout the extension creates: server and worker side by side, a file per project.
const directory = await mkdtemp(path.join(tmpdir(), 'opentinker-agent-'));
await cp(path.join(root, 'dist', 'mcp.js'), path.join(directory, 'opentinker-mcp.js'));
await cp(path.join(root, 'dist', 'worker.php'), path.join(directory, 'worker.php'));
const projectFile = path.join(
    directory,
    'projects',
    `${createHash('sha256').update(app).digest('hex').slice(0, 16)}.json`,
);
const target = {
    id: 't',
    kind: 'local',
    name: 'Local PHP',
    workingDir: '',
    environment: 'local',
};
await mkdir(path.dirname(projectFile), { recursive: true });
await writeFile(
    projectFile,
    JSON.stringify({ workspace: app, target, phpBinary: php, bootstrap: 'auto' }),
);

const server = spawn(
    process.execPath,
    [path.join(directory, 'opentinker-mcp.js'), `--project=${app}`],
    { stdio: ['pipe', 'pipe', 'pipe'] },
);
let log = '';
server.stderr.on('data', (chunk) => (log += chunk));
const waiting = new Map();
createInterface({ input: server.stdout }).on('line', (line) => {
    const message = JSON.parse(line); // Anything but JSON here breaks clients.
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
});
let next = 0;
function ask(method, params) {
    const id = ++next;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${method} timed out\n${log}`)), 60_000);
        waiting.set(id, (message) => {
            clearTimeout(timer);
            resolve(message);
        });
        server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
}
async function call(name, args = {}) {
    const { result } = await ask('tools/call', { name, arguments: args });
    return { text: result.content[0].text, isError: result.isError };
}

let failed = 0;
async function step(name, fn) {
    try {
        await fn();
        console.log(`  ✓ ${name}`);
    } catch (error) {
        failed++;
        console.log(`  ✗ ${name}\n${error.stack}`);
    }
}

const env = path.join(app, '.env');
const probe = path.join(app, 'app', 'OpenTinkerProbe.php');
const originalEnv = await readFile(env, 'utf8');
const count = "DB::table('users')->count();";
try {
    await step('answers the handshake and lists its tools', async () => {
        const { result } = await ask('initialize', { protocolVersion: '2025-11-25' });
        assert.equal(result.serverInfo.name, 'opentinker');
        const { result: list } = await ask('tools/list');
        assert.deepEqual(
            list.tools.map((tool) => tool.name),
            ['run_php', 'describe_app'],
        );
    });
    await step('describes the app and its models', async () => {
        const answer = await call('describe_app');
        assert.equal(answer.isError, false, answer.text);
        assert.match(answer.text, /^Laravel \d+/);
        assert.match(answer.text, /User/);
    });
    await step('returns values and reports errors with their line', async () => {
        const answer = await call('run_php', { code: '$a = 20;\n$a + 22;' });
        assert.equal(answer.isError, false, answer.text);
        assert.match(answer.text, /Returned: 42/);
        const broken = await call('run_php', {
            code: "$a = 1;\nthrow new RuntimeException('boom');",
        });
        assert.equal(broken.isError, true);
        assert.match(broken.text, /Line 2[\s\S]*RuntimeException: boom/);
    });
    await step('undoes database changes and says what they were', async () => {
        const before = await call('run_php', { code: count });
        const answer = await call('run_php', {
            code: "DB::table('users')->insert(['name' => 'A', 'email' => 'agent@example.com', 'password' => 'x']);",
        });
        assert.equal(answer.isError, false, answer.text);
        assert.match(answer.text, /all rolled back: users: 1 inserted/);
        const after = await call('run_php', { code: count });
        const value = (text) => /Returned: (\d+)/.exec(text)?.[1];
        assert.ok(value(before.text) !== undefined, before.text);
        assert.equal(value(after.text), value(before.text));
    });
    await step('fakes mail and HTTP calls', async () => {
        const answer = await call('run_php', {
            code: "Mail::raw('Hi', fn ($m) => $m->to('a@example.com')->subject('Hello'));\nHttp::post('https://opentinker.invalid/charge', ['a' => 1])->status();",
        });
        assert.equal(answer.isError, false, answer.text);
        assert.match(answer.text, /Faked email: "Hello" to a@example.com/);
        assert.match(answer.text, /Faked HTTP: POST https:\/\/opentinker.invalid\/charge/);
    });
    await step('refuses what it could not undo', async () => {
        for (const code of ["exec('id');", "Schema::drop('users');", "Cache::put('a', 1);"]) {
            const answer = await call('run_php', { code });
            assert.equal(answer.isError, true, code);
            assert.match(answer.text, /^Not run\./, code);
        }
    });
    await step('uses code changed since the last run', async () => {
        const write = (value) =>
            writeFile(
                probe,
                `<?php\nnamespace App;\nclass OpenTinkerProbe { public static function count(): string { return '${value}'; } }\n`,
            );
        for (const value of ['first', 'second']) {
            await write(value);
            const answer = await call('run_php', { code: 'App\\OpenTinkerProbe::count();' });
            assert.match(answer.text, new RegExp(value));
        }
    });
    await step('stops a run that takes too long, then carries on', async () => {
        const started = Date.now();
        const slow = await call('run_php', { code: 'sleep(30);', timeout_seconds: 1 });
        assert.equal(slow.isError, true);
        assert.match(slow.text, /^Stopped after 1 s/);
        assert.ok(Date.now() - started < 10_000);
        assert.match((await call('run_php', { code: '1 + 1;' })).text, /Returned: 2/);
    });
    await step('refuses once .env says production', async () => {
        await writeFile(env, originalEnv.replace(/^APP_ENV=.*/m, 'APP_ENV=production'));
        const answer = await call('run_php', { code: '1;' });
        assert.equal(answer.isError, true, answer.text);
        assert.match(answer.text, /APP_ENV=production/);
        await writeFile(env, originalEnv);
        assert.match((await call('run_php', { code: '1 + 1;' })).text, /Returned: 2/);
    });
    await step('stops at once when the user disconnects', async () => {
        await rm(projectFile);
        const answer = await call('run_php', { code: '1;' });
        assert.equal(answer.isError, true);
        assert.match(answer.text, /not connected/);
    });
    await step('exits when the agent closes its input', async () => {
        const closed = new Promise((resolve) => server.on('close', resolve));
        server.stdin.end();
        const timer = new Promise((resolve) => setTimeout(resolve, 6000, 'late').unref());
        assert.notEqual(await Promise.race([closed, timer]), 'late');
    });
} finally {
    server.kill('SIGKILL');
    await writeFile(env, originalEnv);
    await rm(probe, { force: true });
    await rm(directory, { recursive: true, force: true });
}
if (failed) {
    console.error(`${failed} agent checks failed\n${log}`);
    process.exit(1);
}
console.log('All agent checks passed');
