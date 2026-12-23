import { describe, expect, it } from 'vitest';
import { compareRuns } from '../src/run/compare';
import { findOpaqueCalls, findWrites, productionMessage, productionPrompt } from '../src/run/guard';
import { normalizeEnvironment } from '../src/shared/environment';
import type { RunFrame } from '../src/shared/protocol';

describe('production guard', () => {
    it('finds data changes and side effects', () => {
        expect(findWrites('User::find(1)->update(["name" => "x"]);')).toContain('update records');
        expect(findWrites('$user->delete();')).toContain('delete records');
        expect(findWrites('Order::create([]);')).toContain('create records');
        expect(findWrites('Mail::to($u)->send(new Welcome);')).toContain(
            'send mail or notifications',
        );
        expect(findWrites("Artisan::call('cache:clear');")).toContain('run Artisan commands');
        expect(findWrites('dispatch(new SyncJob);')).toContain('dispatch jobs');
    });

    it('ignores reads, comments and strings', () => {
        expect(findWrites('User::where("status", "delete")->count();')).toEqual([]);
        expect(findWrites('// $user->delete();\nUser::first();')).toEqual([]);
        expect(findWrites('User::latest()->first();')).toEqual([]);
    });

    it('applies the confirm policy', () => {
        expect(productionPrompt('User::count();', 'writes')).toBeUndefined();
        expect(productionPrompt('User::count();', 'always')).toEqual({
            writes: [],
            opaque: [],
        });
        expect(productionPrompt('$u->delete();', 'never')).toBeUndefined();
        // Nobody can tell what this does, so "only ask about changes" asks too.
        expect(productionPrompt('app(Billing::class)->chargeAll();', 'writes')).toEqual({
            writes: [],
            opaque: ['Billing::chargeAll()'],
        });
    });

    it('names calls into code it cannot see', () => {
        expect(findOpaqueCalls('app(App\\Services\\Billing::class)->chargeAll();')).toEqual([
            'Billing::chargeAll()',
        ]);
        expect(findOpaqueCalls('resolve(Billing::class)->run();')).toEqual(['Billing::run()']);
        expect(findOpaqueCalls('(new SyncOrders($id))->handle();')).toEqual([
            'SyncOrders::handle()',
        ]);
        expect(findOpaqueCalls('Invoice::settleAll();')).toEqual(['Invoice::settleAll()']);
        expect(findOpaqueCalls('$user->purge();')).toEqual(['$user->purge()']);
    });

    it('does not name queries, collections or writes it already recognises', () => {
        for (const code of [
            "User::where('a', 1)->latest()->take(5)->get();",
            'Order::all()->map(fn ($o) => $o->total)->sum();',
            "Str::of('x')->upper()->trim();",
            '$user->delete();',
            'now()->subDays(3)->toDateString();',
            '// Billing::chargeAll();',
        ])
            expect(findOpaqueCalls(code), code).toEqual([]);
    });

    it('says what it cannot know instead of calling a run harmless', () => {
        const check = {
            target: 'Live (ssh · deploy@example.test)',
            environment: 'production',
            production: true,
            writes: [],
            opaque: ['Billing::chargeAll()'],
            rollback: false,
            fake: false,
        };
        const hidden = productionMessage(check);
        expect(hidden).toContain('Live (ssh · deploy@example.test) reports APP_ENV=production.');
        expect(hidden).toContain("can't see what Billing::chargeAll() does");
        expect(hidden).toContain('Everything it does is real.');
        expect(productionMessage({ ...check, opaque: [] })).toContain(
            'only reads the code itself, not the methods, observers or listeners',
        );
        expect(productionMessage({ ...check, writes: ['delete records'] })).toContain(
            'looks like it will delete records.',
        );
        expect(productionMessage({ ...check, rollback: true })).toContain(
            'Mail, jobs, files, cache and calls to other services are real.',
        );
    });

    it('reads anything like production as production', () => {
        for (const value of ['production', 'prod-1', 'PRD', 'live', 'eu-live'])
            expect(normalizeEnvironment(value), value).toBe('production');
        expect(normalizeEnvironment('staging')).toBe('staging');
        expect(normalizeEnvironment('testing')).toBe('local');
        for (const value of ['', undefined, 'delivery', 'olive'])
            expect(normalizeEnvironment(value), String(value)).toBe('unknown');
    });
});

describe('run comparison', () => {
    const frames = (value: string): RunFrame[] => [
        { type: 'value', id: 'r', stmt: 1, line: 1, html: '', short: 'same' },
        { type: 'statement', id: 'r', stmt: 1, line: 1, ok: true, ms: 1, memory: 0 },
        { type: 'value', id: 'r', stmt: 2, line: 2, html: '', short: value },
        { type: 'statement', id: 'r', stmt: 2, line: 2, ok: true, ms: 1, memory: 0 },
    ];
    const code = '$a = 1;\n$b = time();';

    it('marks changed and unchanged statements', () => {
        const first = compareRuns(frames('1'), code, undefined);
        const second = compareRuns(frames('2'), code, first.signatures);
        expect(second.changes).toEqual({ 1: 'same', 2: 'changed' });
    });

    it('matches statements by their text when lines move', () => {
        const first = compareRuns(frames('1'), code, undefined);
        const moved = compareRuns(
            frames('1').map((frame) =>
                'line' in frame && typeof frame.line === 'number'
                    ? { ...frame, line: frame.line + 1 }
                    : frame,
            ) as RunFrame[],
            '\n' + code,
            first.signatures,
        );
        expect(moved.changes).toEqual({ 1: 'same', 2: 'same' });
    });
});
