/* global process, console, setTimeout, clearTimeout */
// Runs the extension's own sessions and transports for real: local PHP, docker
// exec, docker compose exec and SSH with strict host keys. Needs Docker, ssh and
// PHP. It builds one image, starts one container on 127.0.0.1, uses its own
// known_hosts and keys, and removes the container and its files afterwards.
//
//   node test/integration/transports/run.mjs [--php=/path/to/php]
import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildWorker } from '../../../scripts/build-worker.mjs';

const exec = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..', '..');
const php = process.argv.find((arg) => arg.startsWith('--php='))?.slice('--php='.length) ?? 'php';
const IMAGE = 'opentinker-transports';

process.chdir(root);
await buildWorker();
const folder = await mkdtemp(path.join(tmpdir(), 'ot-transports-'));
const file = (name) => path.join(folder, name);
await build({
    stdin: {
        contents:
            "export * from './src/session/session'; export * from './src/session/transports';",
        resolveDir: root,
        loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: file('sessions.mjs'),
    logLevel: 'error',
});
const { TinkerSession, createTransport, SshTransport, sshSpec } = await import(
    pathToFileURL(file('sessions.mjs')).href
);
const workerSource = await readFile(path.join(root, 'dist', 'worker.php'), 'utf8');

const compose = (...args) => exec('docker', ['compose', ...args], { cwd: folder });
const inside = async (script) =>
    (await exec('docker', ['compose', 'exec', '-T', 'app', 'sh', '-c', script], { cwd: folder }))
        .stdout;

let passed = 0;
const failures = [];
async function step(name, fn) {
    const started = Date.now();
    let timer;
    const late = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('took longer than 45 s')), 45_000);
    });
    try {
        await Promise.race([fn(), late]);
        passed++;
        console.log(`  ✓ ${name} (${Date.now() - started} ms)`);
    } catch (error) {
        failures.push(name);
        console.log(`  ✗ ${name}\n${error.stack}`);
    } finally {
        clearTimeout(timer);
    }
}

const context = (workingDir, phpBinary = 'php') => ({
    workspaceFolder: folder,
    workingDir,
    phpBinary,
    storageDir: file('storage'),
    workerSource,
    bootstrap: 'auto',
});
const target = (kind, extra) => ({
    id: kind,
    name: kind,
    environment: 'local',
    kind,
    workingDir: '/srv/app',
    ...extra,
});

let sequence = 0;
/** Runs code and returns its last value, with the result frame. */
function open(transport) {
    const frames = [];
    const session = new TinkerSession(transport, {
        onFrame: (frame) => frames.push(frame),
        onStatus: () => undefined,
    });
    const run = async (code, { fresh = true, id = `run${++sequence}` } = {}) => {
        const result = await session.exec({
            id,
            code,
            mode: 'statements',
            fresh,
            rollback: false,
            imports: [],
        });
        const mine = frames.filter((frame) => frame.id === id);
        return { result, value: mine.filter((frame) => frame.type === 'value').at(-1)?.short };
    };
    return { session, run, frames };
}

/** What every transport must do. `edit` changes helpers.php; `workers` lists worker processes. */
async function exercise(name, transport, { edit, workers }) {
    const { session, run } = open(transport);
    try {
        await step(`${name}: uploads the worker, boots and runs code`, async () => {
            const { result, value } = await run('$a = 40; $a + 2;');
            assert.equal(result.ok, true);
            assert.equal(value, '42');
        });
        await step(`${name}: stops a run without losing the booted app`, async () => {
            const pid = session.readyInfo.pid;
            const running = run('sleep(40);', { id: `${name}-sleep` });
            await new Promise((resolve) => setTimeout(resolve, 700));
            const asked = Date.now();
            session.cancel(`${name}-sleep`);
            assert.equal((await running).result.stopped, true);
            assert.ok(Date.now() - asked < 5000, 'stopped quickly');
            assert.equal((await run('1 + 1;')).value, '2');
            assert.equal(session.readyInfo.pid, pid);
        });
        await step(`${name}: keeps variables until the session restarts`, async () => {
            await run('$kept = 7;', { fresh: false });
            assert.equal((await run('$kept * 6;', { fresh: false })).value, '42');
            await session.restart();
            assert.equal((await run('isset($kept) ? 1 : 0;', { fresh: false })).value, '0');
        });
        await step(`${name}: loads files that changed since the app booted`, async () => {
            await session.restart();
            assert.equal((await run('answer();')).value, 'one');
            assert.deepEqual(await session.reloadIfChanged(), []);
            await edit('two');
            const files = await session.reloadIfChanged();
            assert.equal(files.length, 1);
            assert.match(files[0], /helpers\.php$/);
            assert.equal((await run('answer();')).value, 'two');
        });
    } finally {
        session.dispose();
    }
    await step(`${name}: leaves no process behind`, async () => {
        for (let attempt = 0; attempt < 30; attempt++) {
            if (!(await workers())) return;
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        assert.equal(await workers(), '');
    });
}

try {
    console.log('Building the test server…');
    await exec('docker', ['build', '--quiet', '--tag', IMAGE, here]);
    await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file('key')]);
    await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file('other')]);
    // Three copies of one service, so the transports can run side by side.
    await writeFile(
        file('compose.yaml'),
        ['app', 'exec', 'remote']
            .map(
                (name, index) =>
                    `${index ? '' : 'services:\n'}  ${name}:\n    image: ${IMAGE}\n    init: true\n    ports: ['127.0.0.1::22']\n`,
            )
            .join(''),
    );
    await compose('up', '--detach', '--quiet-pull');
    const id = async (service) => (await compose('ps', '--quiet', service)).stdout.trim();
    const [execId, remoteId] = await Promise.all([id('exec'), id('remote')]);
    const shell = (container) => async (script) =>
        (await exec('docker', ['exec', container, 'sh', '-c', script])).stdout;
    const onRemote = shell(remoteId);

    await exec('docker', ['cp', file('key.pub'), `${remoteId}:/tmp/key.pub`]);
    await onRemote(
        'install -d -m 700 -o deploy -g deploy /home/deploy/.ssh && install -m 600 -o deploy -g deploy /tmp/key.pub /home/deploy/.ssh/authorized_keys',
    );
    const port = Number((await compose('port', 'remote', '22')).stdout.trim().split(':').at(-1));

    // The user's own ssh configuration and known hosts stay out of this.
    const known = file('known_hosts');
    await writeFile(known, '');
    await writeFile(
        file('ssh'),
        `#!/bin/sh\nexec ssh -F none -o UserKnownHostsFile='${known}' -o GlobalKnownHostsFile=/dev/null "$@"\n`,
    );
    await chmod(file('ssh'), 0o755);
    const ssh = (identityFile) =>
        new SshTransport(
            context('/srv/app'),
            sshSpec(target('ssh', { host: '127.0.0.1', port, user: 'deploy', identityFile })),
            file('ssh'),
        );
    const refused = async (identityFile, pattern) => {
        const { session } = open(ssh(identityFile));
        try {
            await assert.rejects(session.ensureStarted(), pattern);
        } finally {
            session.dispose();
        }
    };

    await step('ssh: refuses a server whose host key is not known', () =>
        refused(file('key'), /Host key verification failed|host key is known/i),
    );
    const hostKey = (await onRemote('cat /etc/ssh/ssh_host_ed25519_key.pub'))
        .trim()
        .split(' ')
        .slice(0, 2)
        .join(' ');
    const otherKey = (await readFile(file('other.pub'), 'utf8')).split(' ').slice(0, 2).join(' ');
    await writeFile(known, `[127.0.0.1]:${port} ${otherKey}\n`);
    await step('ssh: refuses a server whose host key changed', () =>
        refused(file('key'), /Host key verification failed|IDENTIFICATION HAS CHANGED/i),
    );
    await writeFile(known, `[127.0.0.1]:${port} ${hostKey}\n`);
    await step('ssh: refuses a key the server does not accept', () =>
        refused(file('other'), /Permission denied/i),
    );

    // The same project for local PHP.
    await exec('docker', ['cp', `${execId}:/srv/app`, file('app')]);

    const helper = (value) => `<?php function answer(): string { return "${value}"; }`;
    const container = (run) => ({
        edit: (value) => run(`printf '%s' '${helper(value)}' > /srv/app/helpers.php`),
        workers: () =>
            run(
                `for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -E '^\\S*php\\S* .*worker-' ; done; true`,
            ),
    });
    await Promise.all([
        exercise('local', createTransport(target('local'), context(file('app'), php)), {
            edit: (value) => writeFile(file('app/helpers.php'), helper(value)),
            workers: async () =>
                spawnSync('pgrep', ['-f', file('storage')], { encoding: 'utf8' }).stdout,
        }),
        exercise(
            'compose',
            createTransport(target('compose', { service: 'app' }), context('/srv/app')),
            container(inside),
        ),
        exercise(
            'docker exec',
            createTransport(target('docker', { container: execId }), context('/srv/app')),
            container(shell(execId)),
        ),
        exercise('ssh', ssh(file('key')), container(onRemote)),
    ]);

    await step('ssh: keeps the uploaded worker private to its user', async () => {
        const modes = await onRemote(
            "stat -c '%a %U' /home/deploy/.opentinker /home/deploy/.opentinker/worker-*",
        );
        assert.equal(modes, '700 deploy\n600 deploy\n');
    });
    await step('ssh: reports a lost connection, then connects again', async () => {
        const { session, run } = open(ssh(file('key')));
        try {
            assert.equal((await run('1 + 1;')).value, '2');
            const running = run('sleep(40);');
            const lost = assert.rejects(running);
            await new Promise((resolve) => setTimeout(resolve, 500));
            await onRemote(
                "for p in /proc/[0-9]*; do grep -aq '^sshd: deploy' $p/cmdline 2>/dev/null && kill -9 ${p#/proc/}; done; true",
            );
            await lost;
            assert.equal((await run('2 + 2;')).value, '4');
        } finally {
            session.dispose();
        }
    });
} catch (error) {
    failures.push('setup');
    console.error(error);
} finally {
    await compose('down', '--volumes', '--timeout', '1').catch(() => undefined);
    await rm(folder, { recursive: true, force: true });
}

console.log(`${passed} passed, ${failures.length} failed`);
if (failures.length) process.exitCode = 1;
