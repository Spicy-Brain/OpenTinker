// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PanelContext, PanelMessage, RunView } from '../../src/shared/panelMessages';
import type { ResultFrame, RunFrame, StatementFrame } from '../../src/shared/protocol';
import { previewView, tableView } from '../../src/webview/results/components';
import { ResultsApp } from '../../src/webview/results/main';
import {
    applyFrame,
    beginRun,
    isHidden,
    orderedCards,
    outcomes,
    sortedRows,
    summaryText,
    toCsv,
    toMarkdown,
} from '../../src/webview/results/model';

const fixture = JSON.parse(readFileSync('test/webview/fixtures/frames.json', 'utf8')) as {
    code: string;
    frames: RunFrame[];
};

const run: RunView = {
    id: 'demo',
    label: 'scratch-1.php',
    code: fixture.code,
    imports: [],
    sourceLine: 1,
    hasSource: true,
    scratch: true,
    target: 'compose · app · /var/www',
    targetName: 'app',
    environment: 'local',
    sessionMode: 'fresh',
    rollback: false,
    fake: false,
    reloaded: [],
    at: Date.now(),
};

const statement = (extra: Partial<StatementFrame> = {}): StatementFrame => ({
    type: 'statement',
    id: 'demo',
    stmt: 1,
    line: 2,
    ok: true,
    ms: 3,
    memory: 0,
    ...extra,
});
const result = (extra: Partial<ResultFrame> = {}): ResultFrame => ({
    type: 'result',
    id: 'demo',
    ok: true,
    statements: 1,
    ms: 3,
    memory: 1048576,
    ...extra,
});

describe('results model', () => {
    it('builds one card per statement in source order and hides clean imports', () => {
        const model = beginRun(run);
        for (const frame of fixture.frames) applyFrame(model, frame);
        const visible = orderedCards(model).filter((card) => !isHidden(card));
        expect(visible.map((card) => card.line)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14]);
        expect(summaryText(model)).toMatch(/^Failed · 9 statements · 4 queries/);
    });

    it('merges streamed output fragments', () => {
        const model = beginRun(run);
        applyFrame(model, { type: 'output', id: 'demo', stmt: 1, line: 1, text: 'Hel' });
        applyFrame(model, { type: 'output', id: 'demo', stmt: 1, line: 1, text: 'lo' });
        expect(model.cards.get(1)?.items).toEqual([{ kind: 'output', text: 'Hello' }]);
    });

    it('keeps newlines that arrive as their own fragments', () => {
        // PsySH flushes each echo, so `echo $i, PHP_EOL;` arrives as "1", "\n", "2", "\n".
        const model = beginRun(run);
        for (const text of ['1', '\n', '2', '\n'])
            applyFrame(model, { type: 'output', id: 'demo', stmt: 1, line: 1, text });
        expect(model.cards.get(1)?.items).toEqual([{ kind: 'output', text: '1\n2\n' }]);
        applyFrame(model, { type: 'output', id: 'demo', stmt: 2, line: 2, text: '\n' });
        expect(model.cards.has(2)).toBe(false);
    });

    it('exports tables safely', () => {
        expect(toCsv(['a'], [['=SUM(1)'], ['x"y']])).toBe('"a"\r\n"\'=SUM(1)"\r\n"x""y"');
        expect(toCsv(['n'], [['-12.50'], ['+44'], ['1e5'], ['-cmd'], ['@user']])).toBe(
            '"n"\r\n"-12.50"\r\n"+44"\r\n"1e5"\r\n"\'-cmd"\r\n"\'@user"',
        );
        expect(toMarkdown(['a', 'b'], [['1|2', 'x']])).toBe(
            '| a | b |\n| --- | --- |\n| 1\\|2 | x |',
        );
        expect(toMarkdown(['a'], [['one\r\ntwo\rthree']])).toBe(
            '| a |\n| --- |\n| one two three |',
        );
    });

    it('says what rollback undid, and offers to keep it', () => {
        const model = beginRun({ ...run, rollback: true });
        applyFrame(model, statement());
        applyFrame(
            model,
            result({
                rolledBack: true,
                changes: [
                    { table: 'orders', updated: 1, deleted: 8 },
                    { table: 'logs', connection: 'audit', inserted: 2 },
                ],
                uncountedWrites: 1,
            }),
        );
        const [outcome] = outcomes(model);
        expect(outcome).toMatchObject({
            tone: 'safe',
            title: 'Rolled back, nothing was saved',
            lines: [
                'orders: 1 updated, 8 deleted',
                'audit.logs: 2 inserted',
                '1 more write whose rows could not be counted',
            ],
            action: { action: 'runAndKeep' },
        });
        expect(summaryText(model)).toContain('orders: 1 updated, 8 deleted');
    });

    it('does not offer to keep a run that failed or changed nothing', () => {
        const failed = beginRun(run);
        applyFrame(
            failed,
            result({ ok: false, rolledBack: true, changes: [{ table: 'users', updated: 1 }] }),
        );
        expect(outcomes(failed)[0]?.action).toBeUndefined();
        const nothing = beginRun(run);
        applyFrame(nothing, result({ rolledBack: true }));
        expect(outcomes(nothing)[0]).toMatchObject({ detail: 'This code changed no rows.' });
        expect(outcomes(nothing)[0]?.action).toBeUndefined();
    });

    it('warns when rollback or fakes did not hold', () => {
        const model = beginRun(run);
        applyFrame(model, result({ rolledBack: false, faked: false }));
        expect(outcomes(model).map((item) => [item.tone, item.title])).toEqual([
            ['warn', 'Some changes may have been saved'],
            ['warn', 'Side effects were not faked'],
        ]);
    });

    it('tells reloaded code from older code', () => {
        const reloaded = beginRun({ ...run, reloaded: ['/app/app/Models/User.php'] });
        expect(outcomes(reloaded)[0]).toMatchObject({
            tone: 'info',
            detail: 'User.php had changed.',
        });
        const stale = beginRun(run);
        applyFrame(stale, {
            type: 'stale',
            id: 'demo',
            files: ['/app/a.php', '/app/b.php', '/app/c.php', '/app/.env'],
        });
        expect(outcomes(stale)[0]).toMatchObject({
            tone: 'warn',
            detail: 'a.php, b.php and 2 more changed after the session started.',
            action: { action: 'restartSession' },
        });
    });

    it('sorts numbers as numbers and leaves empty cells last', () => {
        const rows = [['9'], ['null'], ['10'], ['-1']];
        expect(sortedRows(rows, 0, false)).toEqual([3, 0, 2, 1]);
        expect(sortedRows(rows, 0, true)).toEqual([2, 0, 3, 1]);
        expect(sortedRows([['b2'], ['B10'], ['a']], 0, false)).toEqual([2, 0, 1]);
    });

    it('sorts a table by a column, then puts it back', () => {
        const view = tableView({
            columns: ['id', 'name'],
            rows: [
                ['2', 'Grace'],
                ['10', 'Ada'],
                ['1', 'Linus'],
            ],
            truncated: false,
        });
        const [id] = view.querySelectorAll<HTMLButtonElement>('.sort');
        const ids = (): Array<string | null> =>
            [...view.querySelectorAll('tbody tr')].map((row) => row.children[0]?.textContent ?? '');
        const order = (): string | null =>
            view.querySelector('th')?.getAttribute('aria-sort') ?? null;
        id?.click();
        expect([ids(), order()]).toEqual([['1', '2', '10'], 'ascending']);
        id?.click();
        expect([ids(), order()]).toEqual([['10', '2', '1'], 'descending']);
        id?.click();
        expect([ids(), order()]).toEqual([['2', '10', '1'], null]);
    });

    it('cuts long table cells off until they are opened', () => {
        const text = 'x'.repeat(200);
        const view = tableView({ columns: ['body'], rows: [[text]], truncated: false });
        const cell = view.querySelector<HTMLButtonElement>('.long-cell');
        expect(cell?.textContent).toBe(text);
        expect(cell?.getAttribute('aria-expanded')).toBe('false');
        cell?.click();
        expect(cell?.getAttribute('aria-expanded')).toBe('true');
        cell?.click();
        expect(cell?.getAttribute('aria-expanded')).toBe('false');
    });

    it('blocks remote images in previews until asked', () => {
        const view = previewView({
            kind: 'mailable',
            html: '<p>Hi</p><img src="https://track.example/pixel.gif">',
        });
        const frame = view.querySelector('iframe') as HTMLIFrameElement;
        expect(frame.srcdoc).toContain('img-src data:;');
        (view.querySelector('.preview-note button') as HTMLButtonElement).click();
        expect(frame.srcdoc).toContain('img-src data: https:;');
        expect(view.querySelector('.preview-note')).toBeNull();
        expect(previewView({ kind: 'html', html: '<p>No images</p>' }).tagName).toBe('IFRAME');
    });
});

const baseContext: PanelContext = {
    targetName: 'app',
    targetDetail: 'compose · app',
    environment: 'local',
    sessionMode: 'fresh',
    rollback: false,
    fake: false,
    state: 'idle',
    fork: true,
    hasTarget: true,
    scratchName: 'scratch-1.php',
};

const visibleCards = (): Element[] =>
    [...document.querySelectorAll('.card')].filter((card) => !(card as HTMLElement).hidden);

describe('results panel', () => {
    let posted: PanelMessage[];
    let app: ResultsApp;

    beforeEach(() => {
        document.body.innerHTML = '<div id="app"></div>';
        // Its own list: panels from earlier tests still listen for keys.
        const own: PanelMessage[] = [];
        posted = own;
        app = new ResultsApp(document.getElementById('app') as HTMLElement, {
            postMessage: (message) => own.push(message),
        });
        app.handle({ kind: 'context', context: baseContext });
    });

    const render = (): void =>
        app.handle({
            kind: 'render',
            run,
            frames: fixture.frames,
            changes: { 3: 'changed', 4: 'same' },
        });

    it('shows a welcome with actions before the first run', () => {
        expect(document.querySelector('.welcome')?.textContent).toContain('Tinker with your app');
        // With a scratch file open, running it is the main action.
        (document.querySelector('.welcome-actions .primary') as HTMLButtonElement).click();
        expect(posted).toContainEqual({ kind: 'action', action: 'run' });
        const create = [...document.querySelectorAll('.welcome-actions button')].find(
            (item) => item.textContent === 'New scratch file',
        ) as HTMLButtonElement;
        create.click();
        expect(posted).toContainEqual({ kind: 'action', action: 'newScratch' });
    });

    it('updates the welcome when the context changes', () => {
        app.handle({
            kind: 'context',
            context: { ...baseContext, scratchName: '', hasTarget: false },
        });
        expect(document.querySelector('.welcome-actions .primary')?.textContent).toBe(
            'New scratch file',
        );
        expect(document.querySelector('.welcome-actions')?.textContent).toContain('Choose target');
    });

    it('renders cards with model, table, dump, preview, SQL and error views', () => {
        render();
        const cards = [...document.querySelectorAll('.card')].filter(
            (card) => !(card as HTMLElement).hidden,
        );
        expect(cards).toHaveLength(9);
        expect(document.querySelector('.model-class')?.textContent).toBe('User');
        expect(
            [...document.querySelectorAll('.attributes th')].map((th) => th.textContent),
        ).toContain('email');
        expect(document.querySelector('.model-title')?.textContent).toContain('not saved');
        expect(document.querySelectorAll('.dump-toggle').length).toBeGreaterThan(0);
        expect(document.querySelector('.n-plus-one')?.textContent).toContain('Ran 4 times');
        expect(document.querySelector('.error-message')?.textContent).toBe(
            'Something went wrong in the scratch file',
        );
        expect(document.querySelector('.inline-result')?.textContent).toBe('//? 42');
        expect(document.querySelector('.summary-status')?.textContent).toBe('Failed');
        expect(document.querySelector('.badge.change.changed')).not.toBeNull();
    });

    it('opens a collection as a table, with the dump a click away', () => {
        render();
        expect([...document.querySelectorAll('table.grid th')].map((th) => th.textContent)).toEqual(
            ['id', 'name'],
        );
        const item = document.querySelector('table.grid')?.closest('.value-item') as HTMLElement;
        const tabs = [...item.querySelectorAll('.view-tab')] as HTMLButtonElement[];
        expect(tabs.map((tab) => [tab.textContent, tab.getAttribute('aria-pressed')])).toEqual([
            ['Table', 'true'],
            ['Dump', 'false'],
        ]);
        tabs[1].click();
        expect(item.querySelector('.value-body .dump')).not.toBeNull();
    });

    it('jumps to the source line and copies values in several formats', () => {
        render();
        const firstVisible = [...document.querySelectorAll('.card')].find(
            (card) => !(card as HTMLElement).hidden,
        ) as HTMLElement;
        (firstVisible.querySelector('.line-badge') as HTMLButtonElement).click();
        expect(posted).toContainEqual({ kind: 'openLine', line: 6 });
        const menu = document.querySelector('.value-item .copy-menu') as HTMLElement;
        (menu.querySelector('.copy-button') as HTMLButtonElement).click();
        const json = [...menu.querySelectorAll('.menu-item')].find(
            (item) => item.textContent === 'As JSON',
        ) as HTMLButtonElement;
        json.click();
        const copied = posted.find((message) => message.kind === 'copy');
        expect(copied && 'text' in copied ? copied.text : '').toContain(
            '"email": "ada@example.com"',
        );
    });

    it('expands and collapses nested dump levels', () => {
        render();
        const toggle = document.querySelector('.dump-toggle') as HTMLButtonElement;
        const samp = toggle.nextElementSibling as HTMLElement;
        const wasCompact = samp.classList.contains('sf-dump-compact');
        toggle.click();
        expect(samp.classList.contains('sf-dump-compact')).toBe(!wasCompact);
    });

    const toggle = (name: string): HTMLInputElement =>
        [...document.querySelectorAll('.switches label')]
            .find((label) => label.textContent?.trim() === name)
            ?.querySelector('input') as HTMLInputElement;
    const search = (term: string): void => {
        const input = document.querySelector('input.search') as HTMLInputElement;
        input.value = term;
        input.dispatchEvent(new Event('input'));
    };
    const streamed = (): RunFrame[] =>
        fixture.frames.filter(
            (frame) => frame.type !== 'result' && frame.type !== ('scope' as string),
        );

    it('filters cards with search', () => {
        render();
        search('Grace');
        expect(visibleCards()).toHaveLength(1);
    });

    it('searches card content, not button and menu labels', () => {
        render();
        search('as json');
        expect(visibleCards()).toHaveLength(0);
    });

    it('applies search to cards that stream in', () => {
        search('Grace');
        app.handle({ kind: 'begin', run });
        for (const frame of streamed()) app.handle({ kind: 'frame', frame });
        expect(visibleCards()).toHaveLength(1);
    });

    it('finishes a run in place, keeping collapsed cards and focus', () => {
        app.handle({ kind: 'context', context: { ...baseContext, state: 'running' } });
        app.handle({ kind: 'begin', run });
        for (const frame of streamed()) app.handle({ kind: 'frame', frame });
        const first = visibleCards()[0] as HTMLDetailsElement;
        first.open = false;
        const runButton = document.querySelector('.tool.run') as HTMLButtonElement;
        expect(runButton.textContent).toBe('Stop');
        runButton.focus();

        app.handle({ kind: 'context', context: baseContext });
        app.handle({
            kind: 'finish',
            result: fixture.frames.find((frame) => frame.type === 'result') as ResultFrame,
            changes: {},
        });
        expect(first.isConnected).toBe(true);
        expect(first.open).toBe(false);
        expect(document.activeElement).toBe(runButton);
        expect(runButton.textContent).toBe('Run');
        expect(document.querySelector('[role="status"]')?.textContent).toMatch(
            /^Failed · 9 statements/,
        );
    });

    it('streams a live run and swaps Run for Stop', () => {
        app.handle({
            kind: 'context',
            context: {
                ...baseContext,
                targetDetail: '',
                environment: 'production',
                sessionMode: 'keep',
                rollback: true,
                state: 'running',
            },
        });
        app.handle({ kind: 'begin', run });
        app.handle({
            kind: 'frame',
            frame: fixture.frames.find((frame) => frame.type === 'output') as RunFrame,
        });
        expect(document.querySelector('.output')?.textContent).toContain('Hello from OpenTinker');
        const stop = document.querySelector('.tool.run') as HTMLButtonElement;
        expect(stop.textContent).toBe('Stop');
        expect(document.querySelector('.summary-status')?.textContent).toBe('Running line 8…');
        stop.click();
        expect(posted).toContainEqual({ kind: 'action', action: 'stop' });
        expect(document.querySelector('.tool.target')?.className).toContain('production');
        expect(document.querySelector('.tool.target .env')?.textContent).toBe('PRODUCTION');
        expect(toggle('Rollback').checked).toBe(true);
        expect(toggle('Keep variables').checked).toBe(true);
        expect(toggle('Fakes').checked).toBe(false);
        expect(document.body.classList.contains('production')).toBe(true);
    });

    it('shows what a statement would have sent when side effects are faked', () => {
        app.handle({ kind: 'context', context: { ...baseContext, fake: true } });
        expect(toggle('Fakes').checked).toBe(true);
        toggle('Fakes').click();
        expect(posted).toContainEqual({ kind: 'action', action: 'toggleFakes' });

        app.handle({
            kind: 'render',
            run: {
                ...run,
                code: "<?php\nMail::to('ada@example.com')->send(new Welcome);\n",
                fake: true,
            },
            frames: [
                {
                    type: 'statement',
                    id: 'demo',
                    stmt: 1,
                    line: 2,
                    ok: true,
                    ms: 3,
                    memory: 0,
                    sideEffects: [
                        {
                            kind: 'mail',
                            summary: 'App\\Mail\\Welcome to ada@example.com',
                            html: '<p>Welcome, Ada</p>',
                        },
                        { kind: 'http', summary: 'POST https://api.example.com/charges' },
                    ],
                },
                {
                    type: 'result',
                    id: 'demo',
                    ok: true,
                    statements: 1,
                    ms: 3,
                    memory: 0,
                    faked: true,
                },
            ],
            changes: {},
        });
        expect(document.querySelector('.side-effects summary')?.textContent).toBe(
            'Faked 1 email, 1 HTTP request',
        );
        expect(
            [...document.querySelectorAll('.side-effect-summary')].map((item) => item.textContent),
        ).toEqual([
            'App\\Mail\\Welcome to ada@example.com',
            'POST https://api.example.com/charges',
        ]);
        expect(document.querySelector('.badge.faked')?.textContent).toBe('2 faked');
        expect(document.querySelector('.outcome')?.textContent).toContain(
            'Faked 1 email, 1 HTTP request',
        );

        const preview = [...document.querySelectorAll('.side-effect button')].find(
            (item) => item.textContent === 'Preview',
        ) as HTMLButtonElement;
        preview.click();
        expect(
            (document.querySelector('.side-effect iframe') as HTMLIFrameElement).srcdoc,
        ).toContain('Welcome, Ada');
        search('api.example.com');
        expect(visibleCards()).toHaveLength(1);
    });

    it('lists variables and expands their dumps on demand', () => {
        app.handle({
            kind: 'scope',
            scope: fixture.frames.find((frame) => frame.type === 'scope') as never,
        });
        (document.querySelectorAll('.tab')[1] as HTMLButtonElement).click();
        const names = [...document.querySelectorAll('.var-name')].map((item) => item.textContent);
        expect(names).toEqual(['$user', '$i', '$total']);
        const first = document.querySelector('details.var') as HTMLDetailsElement;
        first.open = true;
        first.dispatchEvent(new Event('toggle'));
        expect(first.querySelector('.dump')).not.toBeNull();
    });

    it('names each variable once and leaves nothing odd in the heading', () => {
        app.handle({
            kind: 'scope',
            scope: {
                type: 'scope',
                id: 's',
                vars: [
                    { name: 'n', type: 'int', short: '42', html: '42' },
                    {
                        name: 'users',
                        type: 'Illuminate\\Support\\Collection',
                        short: 'Collection(3)',
                        html: '',
                    },
                ],
                truncated: false,
            },
        });
        const rows = [...document.querySelectorAll('.var summary')].map((row) =>
            [...row.children].map((part) => part.textContent),
        );
        expect(rows).toEqual([
            ['$n', 'int', '42'],
            ['$users', 'Collection(3)'],
        ]);
        expect(document.querySelector('.var-head')?.textContent).not.toMatch(/null|undefined/);
    });

    it('offers to run a rolled back run for real', () => {
        app.handle({
            kind: 'render',
            run: { ...run, rollback: true },
            frames: [
                statement({ changes: [{ table: 'orders', deleted: 8 }] }),
                result({ rolledBack: true, changes: [{ table: 'orders', deleted: 8 }] }),
            ],
            changes: {},
        });
        expect(document.querySelector('.card .rows')?.textContent).toBe('orders: 8 deleted');
        const keep = [...document.querySelectorAll('.outcome button')].find(
            (item) => item.textContent === 'Run and keep changes',
        ) as HTMLButtonElement;
        keep.click();
        expect(posted).toContainEqual({ kind: 'action', action: 'runAndKeep' });
    });

    it('says what a starting run is waiting for', () => {
        const text = (phase: PanelContext['phase']): string | null | undefined => {
            app.handle({
                kind: 'context',
                context: { ...baseContext, state: 'starting', phase, pending: 'bill.php' },
            });
            return document.querySelector('.summary-status')?.textContent;
        };
        expect(text('booting')).toBe('Starting…');
        expect(text('reloading')).toBe('Your code changed, reloading the app…');
        expect(text('confirming')).toBe('Waiting for you to confirm');
        expect(document.querySelector('.summary-details')?.textContent).toBe('bill.php');
        expect(document.querySelector('.tool.run')?.textContent).toBe('Stop');
    });

    it('asks its questions in the panel and reports the answer', () => {
        const note = { id: 'gitignore' as const, text: 'Keep it out?', action: 'Update' };
        app.handle({ kind: 'context', context: { ...baseContext, note } });
        const element = document.querySelector('.note') as HTMLElement;
        expect(element.hidden).toBe(false);
        const [accept, dismiss] = element.querySelectorAll('button');
        dismiss?.click();
        accept?.click();
        expect(posted.filter((message) => message.kind === 'note')).toEqual([
            { kind: 'note', id: 'gitignore', accept: false },
            { kind: 'note', id: 'gitignore', accept: true },
        ]);
        app.handle({ kind: 'context', context: baseContext });
        expect(element.hidden).toBe(true);
    });

    it('says so when a search matches nothing', () => {
        render();
        search('no such text');
        const empty = [...document.querySelectorAll('.results .empty')].find((item) =>
            item.textContent?.includes('Nothing matches'),
        ) as HTMLElement;
        expect(empty.hidden).toBe(false);
        search('');
        expect(empty.hidden).toBe(true);
    });

    it('runs from the keyboard, but only when nothing is running', () => {
        const enter = (): void => {
            const mac = /mac/i.test(navigator.platform);
            document.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Enter', metaKey: mac, ctrlKey: !mac }),
            );
        };
        const runs = (): number =>
            posted.filter((message) => message.kind === 'action' && message.action === 'run')
                .length;
        app.handle({ kind: 'context', context: { ...baseContext, state: 'running' } });
        enter();
        expect(runs()).toBe(0);
        app.handle({ kind: 'context', context: baseContext });
        enter();
        expect(runs()).toBe(1);
    });
});
