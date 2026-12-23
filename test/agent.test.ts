import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    clientSetup,
    installRuntime,
    projectFile,
    readProject,
    removeProject,
    writeProject,
    type AgentProject,
} from '../src/agent/connection';
import { refusals, targetRefusal } from '../src/agent/policy';
import { dumpText, runReport } from '../src/agent/report';
import { AgentRunner } from '../src/agent/runner';
import { McpServer, type Tool, type ToolAnswer } from '../src/agent/server';
import { agentTools } from '../src/agent/tools';
import type { ResultFrame, RunFrame } from '../src/shared/protocol';
import type { Target } from '../src/targets/target';
import { fakeTransport, type FakeOptions } from './support/fakeWorker';

const local: Target = {
    id: 't1',
    kind: 'local',
    name: 'Local PHP',
    workingDir: '',
    environment: 'local',
};
const project: AgentProject = {
    workspace: '/ws',
    target: local,
    phpBinary: 'php',
    bootstrap: 'auto',
};

describe('what agents may run', () => {
    it.each([
        ["exec('ls');", 'shell'],
        ['`ls`;', 'shell'],
        ["Process::run('ls');", 'shell'],
        ["file_put_contents('a', 'b');", 'files'],
        ["Storage::put('a', 'b');", 'files'],
        ["Storage::disk('s3')->delete('a');", 'files'],
        ["Cache::put('a', 1);", 'cache'],
        ["Cache::remember('a', 60, fn () => 1);", 'cache'],
        ["cache(['a' => 1]);", 'cache'],
        ["cache()->forget('a');", 'cache'],
        ['Redis::flushall();', 'cache'],
        ["Cache::store('redis')->forever('a', 1);", 'cache'],
        ["Schema::drop('users');", 'schema'],
        ["DB::select('drop table users');", 'schema'],
        ["DB::statement('anything');", 'SQL statements'],
        ["DB::connection('b')->statement('x');", 'SQL statements'],
        ['DB::commit();', 'SQL statements'],
        ['User::truncate();', 'truncate'],
        ["Artisan::call('migrate:fresh');", 'Artisan'],
        ['curl_exec($ch);', 'other services'],
        ["(new \\GuzzleHttp\\Client)->get('https://a.test');", 'other services'],
        ["file_get_contents('https://a.test');", 'other services'],
        ["mail('a@b.test', 'x', 'y');", 'other services'],
        ["eval('1;');", 'chosen while it runs'],
        ["require 'x.php';", 'chosen while it runs'],
        ['$name();', 'chosen while it runs'],
        ['$user->$method();', 'chosen while it runs'],
        ['$class::make();', 'chosen while it runs'],
        ['new $class;', 'chosen while it runs'],
        ["array_map('unlink', $files);", 'by name'],
    ])('refuses %s', (code, reason) => {
        expect(refusals(code).join(' ')).toContain(reason);
    });

    it.each([
        "User::where('email', 'a@b.test')->first();",
        "$user = User::first();\n$user->update(['name' => 'Ada']);\n$user->delete();",
        "User::find(1)?->orders()->create(['total' => 1]);",
        "DB::table('users')->where('id', 1)->update(['name' => 'x']);",
        'DB::transaction(fn () => User::factory()->create());',
        "Mail::to('a@b.test')->send(new Welcome($user));",
        "Http::post('https://a.test', ['a' => 1])->json();",
        "Cache::get('a');",
        "Cache::store('redis')->get('a');",
        "Storage::disk('s3')->files('a');",
        "Storage::exists('a');",
        'now()->copy()->addDay();',
        'app(App\\Services\\Billing::class)->total();',
        "// exec('ls');\ncollect([1, 2])->map(fn ($n) => $n * 2)->sum();",
        "['system' => true, 'mail' => 'x'];",
    ])('allows %s', (code) => {
        expect(refusals(code)).toEqual([]);
    });

    it('stays on this computer and out of staging and production', () => {
        expect(targetRefusal(local)).toBeUndefined();
        expect(targetRefusal({ ...local, environment: 'production' })).toContain('production');
        expect(targetRefusal({ ...local, environment: 'staging' })).toContain('staging');
        expect(
            targetRefusal({
                ...local,
                kind: 'ssh',
                host: 'a.test',
                user: 'x',
                port: 22,
                workingDir: '/srv',
            }),
        ).toContain('remote server');
    });
});

describe('agent runs', () => {
    function setup(options: FakeOptions = {}, value: AgentProject | null = project) {
        const fake = fakeTransport(options);
        const state = { project: value ?? undefined };
        const runner = new AgentRunner({
            project: async () => state.project,
            transport: () => fake.transport,
            log: () => undefined,
        });
        const sent = () =>
            fake.workers.flatMap((worker) =>
                worker.requests.filter((item) => item.type === 'exec'),
            );
        return { runner, fake, state, sent };
    }

    it('always asks for a fresh run with rollback and fakes', async () => {
        const { runner, sent } = setup();
        const answer = await runner.run('1;', 1000);
        expect(answer.isError).toBe(false);
        expect(answer.text).toContain('Completed');
        expect(sent()[0]).toMatchObject({ fresh: true, rollback: true, fake: true });
        runner.dispose();
    });

    it('starts nothing for refused code', async () => {
        const { runner, fake } = setup();
        const answer = await runner.run("exec('ls');", 1000);
        expect(answer).toMatchObject({ isError: true });
        expect(answer.text).toContain('Not run. This code would run shell commands.');
        expect(fake.workers).toHaveLength(0);
        runner.dispose();
    });

    it.each([
        [{ env: 'production' }, 'APP_ENV=production'],
        [{ env: 'staging' }, 'APP_ENV=staging'],
        [{ env: 'whatever' }, 'APP_ENV=whatever'],
        [{ fakes: false }, "can't fake mail"],
        [{ database: false }, 'no database connection'],
    ])('refuses an app that is not safe to use: %o', async (options, reason) => {
        const { runner, sent } = setup(options);
        const answer = await runner.run('1;', 1000);
        expect(answer.isError).toBe(true);
        expect(answer.text).toContain(reason);
        expect(sent()).toHaveLength(0);
        runner.dispose();
    });

    it('stops working as soon as the user disconnects', async () => {
        const { runner, state, sent } = setup();
        await runner.run('1;', 1000);
        state.project = undefined;
        const answer = await runner.run('2;', 1000);
        expect(answer.isError).toBe(true);
        expect(answer.text).toContain('not connected');
        expect(sent()).toHaveLength(1);
        runner.dispose();
    });

    it('follows the target chosen in the editor', async () => {
        const { runner, state, fake } = setup();
        await runner.run('1;', 1000);
        state.project = { ...project, phpBinary: '/opt/php' };
        await runner.run('2;', 1000);
        expect(fake.workers).toHaveLength(2);
        runner.dispose();
    });

    it('loads code that changed since the last run', async () => {
        const { runner, fake } = setup({ changed: [[], ['/app/app/Models/User.php']] });
        await runner.run('1;', 1000);
        await runner.run('2;', 1000);
        expect(fake.workers).toHaveLength(2);
        runner.dispose();
    });

    it('stops runs that take too long or are cancelled', async () => {
        const { runner } = setup({ hang: (code) => code.startsWith('sleep') });
        const slow = await runner.run('sleep(60);', 30);
        expect(slow.isError).toBe(true);
        expect(slow.text).toContain('Stopped after 0.03 s');
        const controller = new AbortController();
        const running = runner.run('sleep(60);', 60_000, controller.signal);
        setTimeout(() => controller.abort(), 20);
        expect((await running).isError).toBe(true);
        expect((await runner.run('1;', 1000)).isError).toBe(false);
        runner.dispose();
    });
});

describe('agent report', () => {
    const result = (extra: Partial<ResultFrame> = {}): ResultFrame => ({
        type: 'result',
        id: 'r',
        ok: true,
        statements: 1,
        ms: 12,
        memory: 0,
        rolledBack: true,
        faked: true,
        ...extra,
    });
    const statement = (extra: object = {}): RunFrame => ({
        type: 'statement',
        id: 'r',
        stmt: 1,
        line: 1,
        ok: true,
        ms: 1,
        memory: 0,
        ...extra,
    });

    it('says what changed, what was faked and which SQL ran', () => {
        const { text, ok } = runReport(
            'User::first()->delete();',
            [
                statement({
                    changes: [{ table: 'users', deleted: 1 }],
                    sideEffects: [{ kind: 'mail', summary: 'Goodbye to ada@example.com' }],
                    queries: [{ sql: 'delete from users where id = ?', bindings: ['1'], time: 1 }],
                }),
            ],
            result({ changes: [{ table: 'users', deleted: 1 }] }),
        );
        expect(ok).toBe(true);
        expect(text).toContain('Database changes, all rolled back: users: 1 deleted.');
        expect(text).toContain('## Line 1: User::first()->delete();');
        expect(text).toContain('Faked email: Goodbye to ada@example.com');
        expect(text).toContain('delete from users where id = ? [1]');
    });

    it('puts a broken promise first and calls it an error', () => {
        const { text, ok } = runReport('1;', [statement()], result({ rolledBack: false }));
        expect(ok).toBe(false);
        expect(text).toContain('WARNING: rollback did not cover everything.');
    });

    it('names calls it could not see into', () => {
        const { text } = runReport('app(Billing::class)->charge();', [statement()], result());
        expect(text).toContain('could not see into Billing::charge()');
    });

    it('leaves hidden attributes out', () => {
        const { text } = runReport(
            'User::first();',
            [
                {
                    type: 'value',
                    id: 'r',
                    stmt: 1,
                    line: 1,
                    html: 'password: secret-hash',
                    short: 'User #1',
                    model: {
                        class: 'App\\Models\\User',
                        key: '1',
                        keyName: 'id',
                        table: 'users',
                        exists: true,
                        recentlyCreated: false,
                        attributes: [
                            { name: 'name', value: 'Ada', type: 'string' },
                            { name: 'password', value: '', type: 'string', hidden: true },
                        ],
                        relations: [],
                        dirty: [],
                    },
                } as unknown as RunFrame,
                statement(),
            ],
            result(),
        );
        expect(text).toContain('name: Ada');
        expect(text).toContain('password: (hidden)');
        expect(text).not.toContain('secret-hash');
    });

    it('turns dump markup into text', () => {
        expect(
            dumpText(
                '<span class=sf-dump-note>array:1</span> [<samp data-depth=1>\n  "<span class=sf-dump-key>a</span>" =&gt; "&lt;b&gt; &#039;x&#039;"\n</samp>]\n',
            ),
        ).toBe('array:1 [\n  "a" => "<b> \'x\'"\n]');
    });
});

describe('MCP server', () => {
    function setup(call: Tool['call'] = async () => ({ text: 'done', isError: false })) {
        const sent: Array<Record<string, any>> = [];
        const tool: Tool = {
            name: 'run_php',
            title: 'Run',
            description: 'Runs',
            inputSchema: { type: 'object' },
            annotations: {},
            call,
        };
        const server = new McpServer(
            { name: 'opentinker', title: 'OpenTinker', version: '1.0.0' },
            'How to use it',
            [tool],
            (message) => sent.push(message as Record<string, any>),
        );
        const ask = (message: object): void =>
            server.receive(JSON.stringify({ jsonrpc: '2.0', ...message }));
        return { server, sent, ask };
    }
    const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

    it('answers the initialize handshake with a version both sides know', () => {
        const { sent, ask } = setup();
        ask({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
        ask({ id: 2, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
        ask({ method: 'notifications/initialized' });
        expect(sent).toHaveLength(2);
        expect(sent[0]?.result).toMatchObject({
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'opentinker' },
        });
        expect(sent[0]?.result).not.toHaveProperty('resultType');
        expect(sent[1]?.result.protocolVersion).toBe('2025-11-25');
    });

    it('serves clients that send their version with every request', () => {
        const { sent, ask } = setup();
        const _meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
        ask({ id: 'd', method: 'server/discover', params: { _meta } });
        ask({ id: 't', method: 'tools/list', params: { _meta } });
        expect(sent[0]).toMatchObject({
            id: 'd',
            result: { resultType: 'complete', supportedVersions: ['2026-07-28'] },
        });
        expect(sent[1]?.result).toMatchObject({ resultType: 'complete', cacheScope: 'public' });
        ask({
            id: 'x',
            method: 'tools/list',
            params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } },
        });
        expect(sent[2]?.error).toMatchObject({
            code: -32022,
            data: { supported: ['2026-07-28'], requested: '1900-01-01' },
        });
    });

    it('lists and calls tools', async () => {
        const { sent, ask } = setup();
        ask({ id: 1, method: 'tools/list' });
        expect(sent[0]?.result.tools[0].name).toBe('run_php');
        ask({ id: 2, method: 'tools/call', params: { name: 'run_php', arguments: {} } });
        await settle();
        expect(sent[1]).toEqual({
            jsonrpc: '2.0',
            id: 2,
            result: { content: [{ type: 'text', text: 'done' }], isError: false },
        });
    });

    it('reports mistakes without dying', async () => {
        const { sent, ask, server } = setup(async () => {
            throw new Error('boom');
        });
        server.receive('not json');
        server.receive('[]');
        server.receive('');
        ask({ id: 1, method: 'resources/list' });
        ask({ id: 2, method: 'tools/call', params: { name: 'nope' } });
        ask({ id: 3, method: 'tools/call', params: { name: 'run_php' } });
        await settle();
        expect(sent.map((message) => message.error?.code)).toEqual([
            -32700,
            -32600,
            -32601,
            -32602,
            undefined,
        ]);
        expect(sent[4]?.result).toMatchObject({ isError: true, content: [{ text: 'boom' }] });
    });

    it('runs one call at a time and drops cancelled ones', async () => {
        const order: string[] = [];
        const { sent, ask } = setup(async (args, signal): Promise<ToolAnswer> => {
            order.push(`start ${String(args.n)}`);
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, args.n === 1 ? 500 : 1);
                signal.addEventListener('abort', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
            order.push(`end ${String(args.n)}`);
            return { text: String(args.n), isError: false };
        });
        for (const n of [1, 2])
            ask({ id: n, method: 'tools/call', params: { name: 'run_php', arguments: { n } } });
        await settle();
        ask({ method: 'notifications/cancelled', params: { requestId: 1 } });
        await settle();
        await settle();
        expect(order).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);
        expect(sent.map((message) => message.id)).toEqual([2]);
    });

    it('checks what it is given and tells clients to ask first', async () => {
        const seen: number[] = [];
        const runner = {
            run: async (_code: string, ms: number) => {
                seen.push(ms);
                return { text: '', isError: false };
            },
        } as unknown as AgentRunner;
        const [run] = agentTools(runner);
        const signal = new AbortController().signal;
        expect((await run?.call({}, signal))?.isError).toBe(true);
        await run?.call({ code: '1;' }, signal);
        await run?.call({ code: '1;', timeout_seconds: 9999 }, signal);
        await run?.call({ code: '1;', timeout_seconds: 'x' }, signal);
        expect(seen).toEqual([30_000, 120_000, 30_000]);
        expect(run?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    });
});

describe('agent connection', () => {
    it('keeps one file per project and forgets it on request', async () => {
        const directory = await mkdtemp(path.join(tmpdir(), 'opentinker-agent-'));
        try {
            expect(await readProject(directory, '/ws')).toBeUndefined();
            await writeProject(directory, project);
            await writeProject(directory, { ...project, workspace: '/other' });
            expect(await readProject(directory, '/ws')).toEqual(project);
            expect(projectFile(directory, '/ws')).not.toBe(projectFile(directory, '/other'));
            await removeProject(directory, '/ws');
            expect(await readProject(directory, '/ws')).toBeUndefined();
            expect(await readProject(directory, '/other')).toBeDefined();

            await installRuntime(directory, { server: 'one', worker: 'w' });
            await installRuntime(directory, { server: 'two', worker: 'w' });
            expect(await readFile(path.join(directory, 'opentinker-mcp.js'), 'utf8')).toBe('two');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('writes setup that survives spaces in paths', () => {
        const server = {
            command: 'node',
            args: ['/Users/a b/agent/opentinker-mcp.js', "--project=/w/it's"],
        };
        expect(clientSetup('claude', server, false)).toBe(
            "claude mcp add opentinker -- node '/Users/a b/agent/opentinker-mcp.js' '--project=/w/it'\\''s'",
        );
        expect(JSON.parse(clientSetup('json', server))).toEqual({
            mcpServers: { opentinker: server },
        });
        expect(
            clientSetup(
                'claude',
                { command: 'C:\\Code.exe', args: ['x'], env: { ELECTRON_RUN_AS_NODE: '1' } },
                true,
            ),
        ).toBe('claude mcp add opentinker -e ELECTRON_RUN_AS_NODE=1 -- "C:\\Code.exe" x');
    });
});
