import { describe, expect, it } from 'vitest';
import { compareRuns } from '../src/run/compare';
import { Emitter } from '../src/run/emitter';
import { findWrites, productionPrompt } from '../src/run/guard';
import { RunController, type RunHost, type RunSettings } from '../src/run/runController';
import { TinkerSession } from '../src/session/session';
import type { Transport } from '../src/session/transport';
import { createTransport } from '../src/session/transports';
import type { RunFrame } from '../src/shared/protocol';
import {
    isGuarded,
    isProduction,
    toLocalPath,
    validateTarget,
    type Target,
} from '../src/targets/target';
import { TargetStore } from '../src/targets/targetStore';
import { fakeTransport, type FakeOptions } from './support/fakeWorker';

const local: Target = {
    id: 't1',
    kind: 'compose',
    name: 'app',
    service: 'app',
    workingDir: '/var/www',
    environment: 'local',
};
const ssh: Target = {
    id: 's1',
    kind: 'ssh',
    name: 'server',
    host: 'example.test',
    user: 'deploy',
    port: 22,
    workingDir: '/srv/app',
    environment: 'unknown',
};

const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function memento(): {
    get<T>(key: string, fallback?: T): T;
    update(key: string, value: unknown): Promise<void>;
} {
    const values = new Map<string, unknown>();
    return {
        get: <T>(key: string, fallback?: T) => (values.has(key) ? values.get(key) : fallback) as T,
        update: async (key, value) => void values.set(key, value),
    };
}

function setup(
    options: FakeOptions & {
        settings?: Partial<RunSettings>;
        target?: Target;
        transport?: (inner: Transport) => Transport;
        createDelay?: number;
    } = {},
) {
    const fake = fakeTransport(options);
    const prompts: string[][] = [];
    let created = 0;
    const host: RunHost = {
        workspacePath: '/ws',
        settings: () => ({
            sessionMode: 'fresh',
            rollback: false,
            fake: false,
            timeoutMs: 0,
            maxOutputBytes: 1_000_000,
            confirmPolicy: 'writes',
            ...options.settings,
        }),
        createTransport: async () => {
            created++;
            if (options.createDelay) await tick(options.createDelay);
            return options.transport ? options.transport(fake.transport) : fake.transport;
        },
        validateTarget: async () => undefined,
        confirmProduction: async ({ writes }) => {
            prompts.push(writes);
            return 'run';
        },
        targetFor: () => options.target ?? local,
        previousSignatures: () => undefined,
        log: () => undefined,
    };
    return { controller: new RunController(host), fake, prompts, created: () => created };
}

const request = (code: string) => ({
    code,
    mode: 'statements' as const,
    label: 'scratch.php',
    key: 'file:///ws/.tinker/scratch.php',
    sourceLine: 1,
});

describe('production guard', () => {
    it('is not fooled by comment markers inside strings', () => {
        expect(findWrites("DB::table('tags')->where('color', '#fff')->delete();")).toContain(
            'delete records',
        );
        expect(findWrites("$sep = '//'; User::truncate();")).toContain('delete records');
        expect(findWrites('$a = "/*"; User::truncate(); $b = "*/";')).toContain('delete records');
        expect(findWrites('$x = "{$user->delete()}";')).toContain('delete records');
        expect(findWrites('<<<TXT\n# not a comment\nTXT;\nUser::truncate();')).toContain(
            'delete records',
        );
    });

    it('finds raw SQL, shell, cache and HTTP writes', () => {
        expect(findWrites("DB::connection()->statement('DROP TABLE users');")).toContain(
            'run raw SQL',
        );
        expect(findWrites("DB::select('delete from users');")).toContain('run raw SQL');
        expect(findWrites("exec('rm -rf storage');")).toContain('run shell commands');
        expect(findWrites('Redis::flushall();')).toContain('change the cache');
        expect(findWrites("Mail::raw('hi', fn ($m) => $m);")).toContain(
            'send mail or notifications',
        );
        expect(findWrites('Http::withToken($t)->post($url);')).toContain('call external services');
    });

    it('still lets plain reads through', () => {
        expect(findWrites('User::where("status", "delete")->count();')).toEqual([]);
        expect(findWrites("Cache::get('key');")).toEqual([]);
        expect(findWrites('User::query()->get()->map(fn ($u) => $u->name);')).toEqual([]);
    });

    it('asks about effects the code text cannot show', () => {
        const code = '(function () { return $method->invoke(null); })();';
        expect(productionPrompt(code, 'writes', ['call purgeAll() in your application'])).toEqual({
            writes: ['call purgeAll() in your application'],
            opaque: [],
        });
        expect(productionPrompt(code, 'never', ['call x'])).toBeUndefined();
    });

    it('treats anything that looks like production as production', () => {
        for (const env of ['production', 'production-eu', 'prod-1', 'PROD ', 'prd', 'live'])
            expect(isProduction(env), env).toBe(true);
        for (const env of ['local', 'staging', 'testing', 'delivery', undefined])
            expect(isProduction(env), String(env)).toBe(false);
    });

    it('guards SSH targets whose environment is unknown', () => {
        expect(isGuarded(ssh, 'unknown')).toBe(true);
        expect(isGuarded(ssh, 'local')).toBe(false);
        expect(isGuarded({ ...ssh, environment: 'staging' }, 'unknown')).toBe(false);
        expect(isGuarded(local, 'unknown')).toBe(false);
        expect(isGuarded(local, 'production-eu')).toBe(true);
    });

    it('passes a callable run to the guard even though its code looks harmless', async () => {
        const { controller, prompts } = setup({ env: 'production' });
        await controller.run({ ...request('1;'), effects: ['call purge() in your application'] });
        expect(prompts).toEqual([['call purge() in your application']]);
        controller.dispose();
    });
});

describe('targets', () => {
    it('rejects docker names that would be read as options', () => {
        expect(validateTarget({ ...local, service: '--privileged' } as Target)).toMatch(/Service/);
        expect(() =>
            createTransport({ ...local, service: '-T' } as Target, {
                workspaceFolder: '/ws',
                workingDir: '/var/www',
                phpBinary: 'php',
                storageDir: '/tmp',
                workerSource: '',
                bootstrap: 'auto',
            }),
        ).toThrow(/not a valid/);
    });

    it('does not map runtime paths outside the workspace', () => {
        expect(toLocalPath(local, '/var/www/app/User.php', '/ws')).toBe('/ws/app/User.php');
        expect(toLocalPath(local, '/var/www/../../etc/hosts', '/ws')).toBeUndefined();
    });

    it('never guesses a default when the active target is removed', async () => {
        const store = new TargetStore(memento() as never);
        await store.save(local);
        await store.save({ ...ssh, environment: 'production' });
        const third = { ...local, id: 't3', name: 'other' };
        await store.save(third);
        await store.setActive(third.id);
        await store.remove(third.id);
        expect(store.active()).toBeUndefined();
        await store.remove(ssh.id);
        expect(store.active()?.id).toBe(local.id);
    });

    it('forgets a file target when the file goes away', async () => {
        const store = new TargetStore(memento() as never);
        await store.save(local);
        await store.save(ssh);
        await store.setActive(local.id);
        await store.setForFile('file:///ws/.tinker/scratch-2.php', ssh.id);
        await store.forgetFiles(['file:///ws/.tinker/scratch-2.php']);
        expect(store.fileOverride('file:///ws/.tinker/scratch-2.php')).toBeUndefined();
        expect(store.forFile('file:///ws/.tinker/scratch-2.php')?.id).toBe(local.id);
    });
});

describe('session', () => {
    const events = { onFrame: () => undefined, onStatus: () => undefined };

    it('does not start a worker after Stop during the upload', async () => {
        const { transport, workers } = fakeTransport();
        const slow: Transport = { ...transport, ensureWorker: () => tick(20) };
        const session = new TinkerSession(slow, events);
        const started = session.ensureStarted();
        session.stop('Cancelled while starting');
        await expect(started).rejects.toThrow(/Cancelled/);
        expect(workers).toHaveLength(0);
        session.dispose();
    });

    it('ignores a "ready" line printed after the handshake', async () => {
        const { transport, workers } = fakeTransport({ env: 'production' });
        const session = new TinkerSession(transport, events);
        await session.ensureStarted();
        workers[0]?.send({ type: 'ready', protocol: 3, env: 'local', capabilities: {} });
        await tick();
        expect(session.readyInfo?.env).toBe('production');
        expect(session.capabilities.fork).toBe(true);
        session.dispose();
    });

    it('treats a frame without the worker nonce as plain output', async () => {
        const { transport, workers } = fakeTransport({ nonce: 'abc123' });
        const frames: string[] = [];
        const session = new TinkerSession(transport, {
            onFrame: (frame) => frames.push(frame.type),
            onStatus: () => undefined,
        });
        await session.ensureStarted();
        const run = session.exec({
            id: 'r1',
            code: '1;',
            mode: 'statements',
            imports: [],
            fresh: true,
            rollback: false,
        });
        workers[0]?.stdout.write(
            JSON.stringify({ type: 'result', id: 'r1', ok: true, statements: 9 }) + '\n',
        );
        expect((await run).statements).toBe(1);
        expect(frames).toContain('output');
        session.dispose();
    });

    it('survives a write error on the worker input', async () => {
        const { transport, workers } = fakeTransport();
        const session = new TinkerSession(transport, events);
        await session.ensureStarted();
        workers[0]?.stdin.emit('error', new Error('EPIPE'));
        expect(session.isReady).toBe(false);
        session.dispose();
    });
});

describe('run lifecycle', () => {
    it('does not run code when Stop arrives during the upload', async () => {
        const { controller, fake } = setup({
            transport: (inner) => ({ ...inner, ensureWorker: () => tick(20) }),
        });
        const run = controller.run(request('User::truncate();'));
        await tick(5);
        controller.stop();
        expect(await run).toBeUndefined();
        await tick(30);
        expect(controller.state).toBe('idle');
        expect(fake.workers.flatMap((worker) => worker.requests)).toEqual([]);
        controller.dispose();
    });

    it('does not run code when Stop arrives before the session exists', async () => {
        const { controller, fake } = setup({ createDelay: 20 });
        const run = controller.run(request('1;'));
        await tick(5);
        controller.stop();
        expect(await run).toBeUndefined();
        expect(fake.workers.flatMap((worker) => worker.requests)).toEqual([]);
        controller.dispose();
    });

    it('drops a worker whose target changed during a run once the run ends', async () => {
        const { controller, fake } = setup({ hang: (code) => code.includes('sleep') });
        const run = controller.run(request('sleep(9);'));
        await tick(10);
        controller.invalidate(local.id);
        controller.stop();
        await run;
        await controller.run(request('1;'));
        expect(fake.workers).toHaveLength(2);
        controller.dispose();
    });

    it('creates one worker when two callers need a target at once', async () => {
        const { controller, fake, created } = setup({ createDelay: 10 });
        const [a, b] = await Promise.all([
            controller.sessionFor(local),
            controller.sessionFor(local),
        ]);
        expect(a).toBe(b);
        expect(created()).toBe(1);
        expect(fake.workers).toHaveLength(1);
        controller.dispose();
    });

    it('boots a non-forking runtime once for its first fresh run', async () => {
        const { controller, fake } = setup({ fork: false });
        await controller.run(request('1;'));
        expect(fake.workers).toHaveLength(1);
        await controller.run(request('2;'));
        expect(fake.workers).toHaveLength(2);
        controller.dispose();
    });

    it('keeps firing listeners after one throws', () => {
        const emitter = new Emitter<number>();
        const seen: number[] = [];
        emitter.event(() => {
            throw new Error('boom');
        });
        emitter.event((value) => seen.push(value));
        emitter.fire(1);
        expect(seen).toEqual([1]);
    });

    it('compares only statements that finished', () => {
        const frames: RunFrame[] = [
            { type: 'value', id: 'r', stmt: 1, line: 1, html: '', short: '1' },
            { type: 'statement', id: 'r', stmt: 1, line: 1, ok: true, ms: 1, memory: 0 },
            { type: 'output', id: 'r', stmt: 2, text: 'partial' } as RunFrame,
        ];
        expect(Object.keys(compareRuns(frames, '$a = 1;\n$a = 1;', undefined).signatures)).toEqual([
            '$a = 1;#1',
        ]);
    });
});
