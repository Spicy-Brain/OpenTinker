import { describe, expect, it } from 'vitest';
import {
    FakesUnavailableError,
    NoTargetError,
    RunController,
    type ProductionCheck,
    type ProductionChoice,
    type RunHost,
    type RunSettings,
} from '../src/run/runController';
import type { Target } from '../src/targets/target';
import { fakeTransport, type FakeOptions } from './support/fakeWorker';

const target: Target = {
    id: 't1',
    kind: 'compose',
    name: 'app',
    service: 'app',
    workingDir: '/var/www',
    environment: 'local',
};

function setup(
    options: FakeOptions & {
        settings?: Partial<RunSettings>;
        confirm?: ProductionChoice | null;
        target?: Target | null;
    } = {},
) {
    const fake = fakeTransport(options);
    const prompts: ProductionCheck[] = [];
    const signatures = new Map<string, Record<string, string>>();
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
        createTransport: async () => fake.transport,
        validateTarget: async () => undefined,
        confirmProduction: async (check) => {
            prompts.push(check);
            return options.confirm === null ? undefined : (options.confirm ?? 'run');
        },
        targetFor: () => (options.target === null ? undefined : (options.target ?? target)),
        previousSignatures: (key) => signatures.get(key),
        log: () => undefined,
    };
    const controller = new RunController(host);
    controller.onDidFinishRun.event((run) =>
        signatures.set(run.record.key, run.record.signatures ?? {}),
    );
    return { controller, fake, prompts };
}

const request = (code: string) => ({
    code,
    mode: 'statements' as const,
    label: 'scratch.php',
    key: 'file:///ws/.tinker/scratch.php',
    sourceLine: 1,
});

describe('RunController', () => {
    it('runs code and moves through its states', async () => {
        const { controller } = setup();
        const states: string[] = [];
        const frames: string[] = [];
        controller.onDidChangeState.event((state) => states.push(state));
        controller.onDidReceiveFrame.event(({ frame }) => frames.push(frame.type));
        const finished = await controller.run(request('1;'));
        expect(finished?.result.ok).toBe(true);
        expect(finished?.record.sessionMode).toBe('fresh');
        expect(states).toEqual(['starting', 'running', 'idle']);
        expect(frames).toEqual(['value', 'statement']);
        controller.dispose();
    });

    it('reports the variables each run leaves', async () => {
        const { controller } = setup();
        const scopes: string[] = [];
        controller.onDidReceiveScope.event(({ scope }) =>
            scopes.push(scope.vars.map((item) => item.name).join()),
        );
        await controller.run(request('1;'));
        expect(scopes).toEqual(['x']);
        controller.dispose();
    });

    it('marks statements that changed since the last run', async () => {
        const { controller } = setup();
        await controller.run(request('1;'));
        const same = await controller.run(request('1;'));
        expect(same?.changes[1]).toBe('same');
        controller.dispose();
    });

    it('asks before running writes on production and cancels on no', async () => {
        const { controller, prompts, fake } = setup({ env: 'production', confirm: null });
        const result = await controller.run(request('User::first()->delete();'));
        expect(result).toBeUndefined();
        expect(prompts[0]?.writes).toContain('delete records');
        expect(fake.workers[0]?.requests.some((item) => item.type === 'exec')).toBe(false);
        expect(controller.state).toBe('idle');
        controller.dispose();
    });

    it('does not ask for read-only code on production', async () => {
        const { controller, prompts } = setup({ env: 'production' });
        expect((await controller.run(request('User::count();')))?.result.ok).toBe(true);
        expect(prompts).toHaveLength(0);
        controller.dispose();
    });

    it('names calls it cannot see into before running them on production', async () => {
        const { controller, prompts } = setup({ env: 'production' });
        await controller.run(request('app(BillingService::class)->chargeAll();'));
        expect(prompts[0]).toMatchObject({
            writes: [],
            opaque: ['BillingService::chargeAll()'],
            rollback: false,
            canRollBack: true,
        });
        controller.dispose();
    });

    it('can turn rollback on for one production run', async () => {
        const { controller, fake } = setup({ env: 'production', confirm: 'rollback' });
        const finished = await controller.run(request('User::first()->delete();'));
        const sent = fake.workers[0]?.requests.find((item) => item.type === 'exec');
        expect(sent?.rollback).toBe(true);
        expect(finished?.record.rollback).toBe(true);
        expect(finished?.record.rolledBack).toBe(true);
        controller.dispose();
    });

    it('lets one run differ from the rollback and fakes switches', async () => {
        const { controller, fake } = setup({ settings: { rollback: true, fake: true } });
        await controller.run({ ...request('1;'), rollback: false, fake: false });
        expect(fake.workers[0]?.requests.find((item) => item.type === 'exec')).toMatchObject({
            rollback: false,
            fake: false,
        });
        controller.dispose();
    });

    it('stops a fresh run by cancelling it, keeping the worker warm', async () => {
        const { controller, fake } = setup({ hang: (code) => code.includes('sleep') });
        const running = controller.run(request('sleep(9);'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(controller.state).toBe('running');
        controller.stop();
        const finished = await running;
        expect(finished?.result.stopped).toBe(true);
        expect(finished?.record.ended).toBe('stopped');
        expect(fake.workers).toHaveLength(1);
        controller.dispose();
    });

    it('restarts PHP before each fresh run when the runtime cannot fork', async () => {
        const { controller, fake } = setup({ fork: false });
        await controller.run(request('1;'));
        await controller.run(request('2;'));
        expect(fake.workers.length).toBeGreaterThanOrEqual(2);
        controller.dispose();
    });

    it('sends the rollback flag and records the outcome', async () => {
        const { controller } = setup({ settings: { rollback: true } });
        const finished = await controller.run(request('1;'));
        expect(finished?.record.rolledBack).toBe(true);
        controller.dispose();
    });

    it('sends the fake flag and records that side effects were faked', async () => {
        const { controller, fake } = setup({ settings: { fake: true } });
        const finished = await controller.run(request('1;'));
        expect(fake.workers[0]?.requests.find((item) => item.type === 'exec')?.fake).toBe(true);
        expect(finished?.record.fake).toBe(true);
        expect(finished?.record.faked).toBe(true);
        controller.dispose();
    });

    it('refuses to run with fakes on when the app cannot fake', async () => {
        const { controller, fake } = setup({ settings: { fake: true }, fakes: false });
        await expect(
            controller.run(request('Mail::raw("x", fn () => null);')),
        ).rejects.toBeInstanceOf(FakesUnavailableError);
        expect(fake.workers[0]?.requests.some((item) => item.type === 'exec')).toBe(false);
        expect(controller.state).toBe('idle');
        controller.dispose();
    });

    it('needs a target', async () => {
        const { controller } = setup({ target: null });
        await expect(controller.run(request('1;'))).rejects.toBeInstanceOf(NoTargetError);
        controller.dispose();
    });

    it('keeps a notice when a run has more results than history keeps', async () => {
        const { controller, fake } = setup({ hang: (code) => code === 'many;' });
        const running = controller.run(request('many;'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        const worker = fake.workers[0];
        const id = controller.current?.record.id;
        let live = 0;
        controller.onDidReceiveFrame.event(() => live++);
        for (let index = 0; index < 2100; index++)
            worker?.send({ type: 'output', id, stmt: 1, line: 1, text: `${index}\n` });
        worker?.send({ type: 'result', id, ok: true, statements: 1, ms: 1, memory: 0 });
        const finished = await running;
        expect(live).toBe(2100);
        const notices = finished?.frames.filter(
            (frame) => frame.type === 'output' && frame.text.includes('Only the first 2000'),
        );
        expect(notices).toHaveLength(1);
        expect(finished?.frames.at(-1)?.type).toBe('result');
        controller.dispose();
    });

    it('refuses a second run while one is active', async () => {
        const { controller } = setup({ hang: () => true });
        const first = controller.run(request('1;'));
        await new Promise((resolve) => setTimeout(resolve, 20));
        await expect(controller.run(request('2;'))).rejects.toThrow('already in progress');
        controller.stop();
        await first;
        controller.dispose();
    });
});

describe('code that changed since the app booted', () => {
    const execs = (workers: Array<{ requests: Array<Record<string, unknown>> }>): number[] =>
        workers.map((worker) => worker.requests.filter((item) => item.type === 'exec').length);

    it('boots the app again before a fresh run, and says which files changed', async () => {
        const { controller, fake } = setup({ changed: [['/app/app/Models/User.php']] });
        const phases: Array<string | undefined> = [];
        controller.onDidChangeState.event(() => phases.push(controller.phase));
        const finished = await controller.run(request('1;'));
        // The old process runs nothing: the code goes to the one with the new files.
        expect(execs(fake.workers)).toEqual([0, 1]);
        expect(finished?.record.reloaded).toEqual(['/app/app/Models/User.php']);
        expect(phases).toContain('reloading');
        controller.dispose();
    });

    it('keeps the worker when nothing changed', async () => {
        const { controller, fake } = setup();
        await controller.run(request('1;'));
        const again = await controller.run(request('1;'));
        expect(execs(fake.workers)).toEqual([2]);
        expect(again?.record.reloaded).toBeUndefined();
        controller.dispose();
    });

    it('gives up when files change on every boot, and still runs', async () => {
        const changed = Array.from({ length: 20 }, () => ['/app/bootstrap/cache/log.php']);
        const { controller, fake } = setup({ changed });
        const finished = await controller.run(request('1;'));
        expect(finished?.result.ok).toBe(true);
        expect(fake.workers.length).toBeLessThan(6);
        controller.dispose();
    });

    it('warns instead of losing the variables of a kept session', async () => {
        const changed: string[][] = [];
        const { controller, fake } = setup({
            settings: { sessionMode: 'keep' },
            changed,
            stale: ['/app/app/Models/User.php'],
        });
        await controller.run(request('$a = 1;'));
        changed.push(['/app/app/Models/User.php']);
        const second = await controller.run(request('$a;'));
        expect(fake.workers).toHaveLength(1);
        expect(second?.record.reloaded).toBeUndefined();
        expect(second?.frames.some((frame) => frame.type === 'stale')).toBe(true);
        controller.dispose();
    });

    it('checks the environment again after a reload', async () => {
        const options = { env: 'local', changed: [['/app/.env']], confirm: null };
        const { controller, fake, prompts } = setup(options);
        controller.onDidChangeState.event(() => {
            // The edited .env says production from the next boot on.
            if (controller.phase === 'reloading') options.env = 'production';
        });
        expect(await controller.run(request('User::truncate();'))).toBeUndefined();
        expect(prompts[0]?.environment).toBe('production');
        expect(execs(fake.workers)).toEqual([0, 0]);
        controller.dispose();
    });

    it('starts a new worker when the old one no longer answers', async () => {
        const { controller, fake } = setup();
        await controller.run(request('1;'));
        fake.workers[0]?.kill();
        const finished = await controller.run(request('2;'));
        expect(finished?.result.ok).toBe(true);
        expect(fake.workers).toHaveLength(2);
        controller.dispose();
    });
});
