import { normalizeEnvironment } from '../../shared/environment';
import type {
    HostMessage,
    PanelAction,
    PanelContext,
    PanelMessage,
    StatementChange,
} from '../../shared/panelMessages';
import type { ScopeFrame } from '../../shared/protocol';
import {
    copyMenu,
    dumpView,
    errorView,
    outcomeView,
    sideEffectsView,
    sqlView,
    valueView,
    type Ctx,
} from './components';
import { button, commandKey, h, iconButton, shortClass, shortcut } from './dom';
import { icon } from './icons';
import {
    applyFrame,
    beginRun,
    changeText,
    detailTexts,
    emptyContext,
    emptyRun,
    excerpt,
    formatMs,
    isHidden,
    orderedCards,
    outcomes,
    sourceLine,
    statusText,
    summaryText,
    type Card,
    type RunModel,
} from './model';
import './styles.css';

interface VsCodeApi {
    postMessage(message: PanelMessage): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

interface CardView {
    root: HTMLDetailsElement;
    line: HTMLButtonElement;
    excerpt: HTMLElement;
    change: HTMLElement;
    meta: HTMLElement;
    body: HTMLElement;
    effects: HTMLElement;
    sql: HTMLElement;
    rendered: number;
    outputs: Map<number, HTMLElement>;
    /** What the SQL and side-effect sections were built from, so they only rebuild on change. */
    built: { queries?: unknown; sideEffects?: unknown };
}

/** The parts of a card that search looks at: its content, not its buttons and menus. */
const SEARCHABLE = [
    '.excerpt',
    'pre.output',
    // The shown view of a value (dump, model, table), without its copy menu.
    '.value-body',
    '.inline-result',
    '.error-class',
    '.error-message',
    '.trace',
    '.sql-text',
    '.n-plus-one',
    '.side-effect-summary',
].join(', ');

/** Below this many variables a filter box is only in the way. */
const FILTER_FROM = 8;

interface Switch {
    root: HTMLLabelElement;
    input: HTMLInputElement;
}

/** A labelled on/off switch. The host answers with the new state. */
function toggle(label: string, onChange: () => void): Switch {
    const input = h('input', { attrs: { type: 'checkbox', role: 'switch', switch: '' } });
    input.addEventListener('change', onChange);
    return { root: h('label', { class: 'switch' }, input, h('span', { text: label })), input };
}

export class ResultsApp {
    private model: RunModel = emptyRun();
    private context: PanelContext = emptyContext();
    private scope: ScopeFrame | null = null;
    private scopeNote = '';
    private readonly views = new Map<number, CardView>();
    /** Highest statement with a card, so cards arriving in order are simply appended. */
    private lastStmt = -1;
    /** The welcome or "no output" message shown instead of cards. */
    private placeholder?: HTMLElement;
    private announced = '';
    private noteId = '';
    private readonly ctx: Ctx;

    private readonly el = {
        note: h('div', { class: 'note' }),
        /** Screen readers hear state changes and the final summary, not every frame. */
        announcer: h('div', {
            class: 'sr-only',
            attrs: { role: 'status', 'aria-live': 'polite' },
        }),
        summary: h('div', { class: 'summary' }),
        code: h('div', { class: 'code-view', attrs: { id: 'code-view' } }),
        memory: h('span'),
        outcome: h('div', { class: 'outcome' }),
        cards: h('div', { class: 'cards' }),
        noMatches: h('div', { class: 'empty' }),
        results: h('section', {
            class: 'results',
            attrs: { role: 'tabpanel', id: 'results-panel', 'aria-labelledby': 'results-tab' },
        }),
        variables: h('section', {
            class: 'variables',
            attrs: {
                role: 'tabpanel',
                id: 'variables-panel',
                'aria-labelledby': 'variables-tab',
            },
        }),
        search: h('input', {
            class: 'search',
            title: `Search results (${shortcut('F')})`,
            attrs: {
                type: 'search',
                placeholder: 'Search results…',
                'aria-label': 'Search results',
            },
        }),
        resultsTab: h('button', {
            class: 'tab',
            text: 'Results',
            attrs: {
                type: 'button',
                role: 'tab',
                id: 'results-tab',
                'aria-controls': 'results-panel',
            },
        }),
        variablesTab: h('button', {
            class: 'tab',
            text: 'Variables',
            attrs: {
                type: 'button',
                role: 'tab',
                id: 'variables-tab',
                'aria-controls': 'variables-panel',
            },
        }),
        varHead: h('div', { class: 'var-head' }),
        varFilter: h('input', {
            class: 'search',
            attrs: {
                type: 'search',
                placeholder: 'Filter variables…',
                'aria-label': 'Filter variables',
            },
        }),
        varList: h('div', { class: 'var-list' }),
    };

    private readonly switches = {
        keep: toggle('Keep variables', () => this.action('toggleMode')),
        rollback: toggle('Rollback', () => this.action('toggleRollback')),
        fakes: toggle('Fakes', () => this.action('toggleFakes')),
    };

    private readonly buttons: Record<'run' | 'target' | 'code' | 'clear', HTMLButtonElement>;

    constructor(
        private readonly root: HTMLElement,
        private readonly api: VsCodeApi,
    ) {
        this.ctx = { post: (message) => this.api.postMessage(message), run: () => this.model.run };
        this.buttons = {
            // One button that switches between Run and Stop, so focus stays put.
            run: button('', () => this.action(this.busy ? 'stop' : 'run'), { class: 'tool run' }),
            target: button('', () => this.action('chooseTarget'), { class: 'tool target' }),
            code: button('Show code', () => this.showCode(!!this.el.code.hidden), {
                class: 'link-button',
            }),
            clear: iconButton('trash', 'Clear results', () => this.action('clear')),
        };
        this.buttons.code.setAttribute('aria-controls', 'code-view');
        this.layout();
        this.renderContext();
        this.renderRun();
        this.renderVariables();
    }

    handle(message: HostMessage): void {
        switch (message.kind) {
            case 'begin':
                this.model = beginRun(message.run);
                this.renderRun();
                break;
            case 'frame': {
                const card = applyFrame(this.model, message.frame);
                if (card) this.renderCard(card);
                if (message.frame.type === 'stale') this.renderOutcome();
                this.renderStatus();
                break;
            }
            case 'finish':
                applyFrame(this.model, message.result);
                this.applyChanges(message.changes);
                this.finishRun();
                break;
            case 'render':
                this.model = beginRun(message.run);
                this.model.running = false;
                this.model.stored = true;
                for (const frame of message.frames) applyFrame(this.model, frame);
                this.applyChanges(message.changes);
                this.renderRun();
                break;
            case 'scope':
                this.scope = message.scope;
                this.scopeNote = message.note ?? '';
                this.renderVariables();
                break;
            case 'context': {
                const modeChanged = message.context.sessionMode !== this.context.sessionMode;
                this.context = message.context;
                this.renderContext();
                this.renderStatus();
                if (!this.model.run) this.renderWelcome();
                if (modeChanged) this.renderVariables();
                break;
            }
            case 'clear':
                this.model = emptyRun();
                this.renderRun();
                break;
        }
    }

    private get busy(): boolean {
        return this.context.state !== 'idle' || this.model.running;
    }

    private action(action: PanelAction): void {
        this.api.postMessage({ kind: 'action', action });
    }

    private applyChanges(changes: Record<number, StatementChange>): void {
        for (const [stmt, change] of Object.entries(changes)) {
            const card = this.model.cards.get(Number(stmt));
            if (card) card.change = change;
        }
    }

    private layout(): void {
        const { el, buttons, switches } = this;
        el.search.addEventListener('input', () => this.applySearch());
        el.resultsTab.addEventListener('click', () => this.showTab('results'));
        el.variablesTab.addEventListener('click', () => this.showTab('variables'));
        el.varFilter.addEventListener('input', () => this.renderVariableList());
        this.shortcuts();

        const tablist = h(
            'div',
            { class: 'tabs', attrs: { role: 'tablist' } },
            el.resultsTab,
            el.variablesTab,
        );
        tablist.addEventListener('keydown', (event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next =
                event.key === 'Home'
                    ? 'results'
                    : event.key === 'End'
                      ? 'variables'
                      : el.results.hidden
                        ? 'results'
                        : 'variables';
            this.showTab(next);
            (next === 'results' ? el.resultsTab : el.variablesTab).focus();
        });

        const header = h(
            'header',
            {},
            // The editor tab shows the name already, so this is for screen readers.
            h('h1', { class: 'sr-only', text: 'OpenTinker results' }),
            h(
                'div',
                { class: 'run-bar' },
                h('div', { class: 'start' }, buttons.run, buttons.target),
                h(
                    'div',
                    { class: 'switches', attrs: { role: 'group', 'aria-label': 'Run options' } },
                    switches.keep.root,
                    switches.rollback.root,
                    switches.fakes.root,
                ),
            ),
            h(
                'div',
                { class: 'tab-bar' },
                tablist,
                h(
                    'div',
                    { class: 'tools' },
                    el.search,
                    iconButton('collapse', 'Collapse all', () => this.setAllOpen(false)),
                    iconButton('expand', 'Expand all', () => this.setAllOpen(true)),
                    buttons.clear,
                ),
            ),
        );

        el.results.append(el.summary, el.code, el.outcome, el.cards, el.noMatches);
        el.variables.append(el.varHead, el.varFilter, el.varList);
        this.root.replaceChildren(header, el.note, el.results, el.variables, el.announcer);
        this.showTab('results');
    }

    private shortcuts(): void {
        document.addEventListener('keydown', (event) => {
            if (!commandKey(event) || event.altKey || event.shiftKey) return;
            if (event.key === 'Enter' && !this.busy && !this.buttons.run.disabled) {
                event.preventDefault();
                this.action('run');
            } else if (event.key.toLowerCase() === 'f') {
                event.preventDefault();
                const field = this.el.results.hidden ? this.el.varFilter : this.el.search;
                field.focus();
                field.select();
            }
        });
        for (const field of [this.el.search, this.el.varFilter]) {
            field.addEventListener('keydown', (event) => {
                if (event.key !== 'Escape' || !field.value) return;
                event.preventDefault();
                field.value = '';
                field.dispatchEvent(new Event('input'));
            });
        }
    }

    private showTab(tab: 'results' | 'variables'): void {
        const variables = tab === 'variables';
        this.el.results.hidden = variables;
        this.el.variables.hidden = !variables;
        this.el.search.parentElement?.toggleAttribute('hidden', variables);
        this.el.resultsTab.setAttribute('aria-selected', String(!variables));
        this.el.variablesTab.setAttribute('aria-selected', String(variables));
        this.el.resultsTab.tabIndex = variables ? -1 : 0;
        this.el.variablesTab.tabIndex = variables ? 0 : -1;
        if (variables && this.context.sessionMode === 'keep') this.action('refreshScope');
    }

    private renderContext(): void {
        const { context, switches } = this;
        const env = normalizeEnvironment(context.environment);
        document.body.classList.toggle('production', env === 'production');

        const { target } = this.buttons;
        target.className = `tool target ${context.hasTarget ? env : 'none'}`;
        target.replaceChildren(
            h('span', { class: 'dot', attrs: { 'aria-hidden': 'true' } }),
            h('span', {
                class: 'target-name',
                text: context.hasTarget ? context.targetName : 'Choose target',
            }),
            context.hasTarget
                ? h('span', {
                      class: 'env',
                      text: env === 'production' ? 'PRODUCTION' : context.environment || env,
                  })
                : '',
            icon('chevron'),
        );
        target.title = [
            context.targetDetail || 'Choose where code runs',
            context.hasTarget ? `APP_ENV: ${context.environment}\nClick to change target` : '',
        ]
            .filter(Boolean)
            .join('\n');

        switches.keep.input.checked = context.sessionMode === 'keep';
        switches.keep.root.title =
            context.sessionMode === 'keep'
                ? 'On: variables and imports carry over between runs.'
                : `Off: every run starts from a freshly booted app${context.fork ? '' : ' (this restarts PHP each time, because pcntl is not available)'}.`;
        switches.rollback.input.checked = context.rollback;
        switches.rollback.root.title = context.rollback
            ? 'On: database changes are undone after each run, and you see which rows would have changed. Mail, jobs and files are not undone.'
            : 'Off: database changes are saved.';
        switches.fakes.input.checked = context.fake;
        switches.fakes.root.title = context.fake
            ? 'On: mail, notifications, jobs and Laravel HTTP calls are held back, and you see what would have been sent.'
            : 'Off: mail, notifications, jobs and HTTP calls are real.';

        this.renderNote();
        this.renderButtons();
    }

    private renderNote(): void {
        const { note } = this.context;
        const id = note ? `${note.id}:${note.text}` : '';
        this.el.note.hidden = !note;
        // Left alone while it is the same, so its buttons keep their focus.
        if (!note || id === this.noteId) {
            this.noteId = id;
            return;
        }
        this.noteId = id;
        const answer = (accept: boolean) => () =>
            this.api.postMessage({ kind: 'note', id: note.id, accept });
        this.el.note.replaceChildren(
            h('span', { text: note.text }),
            button(note.action, answer(true)),
            iconButton('close', 'Dismiss', answer(false)),
        );
        this.announce(note.text);
    }

    private renderButtons(): void {
        const { busy } = this;
        const run = this.model.run;
        const scratch = this.context.scratchName;
        const { run: runButton, clear } = this.buttons;
        const label = busy ? 'Stop' : 'Run';
        if (runButton.textContent !== label)
            runButton.replaceChildren(icon(busy ? 'stop' : 'play'), label);
        runButton.className = busy ? 'tool run' : 'tool run primary';
        runButton.disabled = busy ? this.context.state === 'stopping' : !run?.code && !scratch;
        runButton.title = busy
            ? 'Stop the current run'
            : `${run && !run.scratch ? `Run ${run.label} again` : `Run ${scratch || run?.label || 'the scratch file'}`} (${shortcut('Enter')})`;
        clear.disabled = busy || !run;
    }

    /** The line above the cards: what is happening, or how the run went. */
    private renderStatus(): void {
        const { model, context, el } = this;
        const { state, phase } = context;
        const pending = state === 'starting';
        const { result, run } = model;
        let mark: Node = h('span', { class: 'spinner', attrs: { 'aria-hidden': 'true' } });
        let tone = 'busy';
        let text = '';
        let details = run ? [run.label] : [];

        if (pending) {
            details = context.pending ? [context.pending] : [];
            text =
                phase === 'confirming'
                    ? 'Waiting for you to confirm'
                    : phase === 'reloading'
                      ? 'Your code changed, reloading the app…'
                      : 'Starting…';
            if (phase === 'confirming') mark = icon('pause');
            this.announce(text);
        } else if (state === 'stopping') {
            text = 'Stopping…';
            this.announce(text);
        } else if (state === 'running' || model.running) {
            const last = this.lastVisibleCard();
            text = last ? `Running line ${sourceLine(run, last.line)}…` : 'Running…';
            this.announce('Running…');
        } else if (result && run) {
            tone = result.ok ? 'ok' : result.stopped ? 'stopped' : 'failed';
            mark = icon(
                result.stopped
                    ? 'stop'
                    : result.ended === 'exit' || result.ended === 'dd'
                      ? 'ended'
                      : result.ok
                        ? 'check'
                        : 'error',
            );
            text = statusText(result);
            details = [run.label, ...detailTexts(model)];
            if (model.stored) details.push(`from history, ${new Date(run.at).toLocaleString()}`);
        } else if (run) {
            tone = 'stored';
            mark = icon('history');
            text = 'From history';
            details = [run.label, new Date(run.at).toLocaleString()];
        }

        this.root.classList.toggle('pending', pending);
        el.summary.hidden = !text;
        el.summary.className = `summary ${tone}`;
        el.summary.replaceChildren(
            mark,
            h('span', { class: 'summary-status', text }),
            h('span', { class: 'summary-details', text: details.join(' · ') }),
            run && !pending ? this.buttons.code : '',
        );
        this.renderButtons();
    }

    private announce(text: string): void {
        if (text === this.announced) return;
        this.announced = text;
        this.el.announcer.textContent = text;
    }

    private lastVisibleCard(): Card | undefined {
        let last: Card | undefined;
        for (const card of this.model.cards.values()) {
            if (!isHidden(card) && (!last || card.stmt > last.stmt)) last = card;
        }
        return last;
    }

    private renderRun(): void {
        const { el, model } = this;
        const run = model.run;
        el.code.replaceChildren();
        if (run) {
            el.code.append(
                ...(run.imports.length
                    ? [
                          h('div', { class: 'muted', text: 'Imports applied from the file:' }),
                          h('pre', { text: run.imports.join('\n') }),
                      ]
                    : []),
                h('pre', { text: run.code.trim() }),
                h(
                    'div',
                    { class: 'code-meta muted' },
                    h('span', {
                        text: [
                            run.target,
                            run.sessionMode === 'fresh' ? 'fresh session' : 'kept session',
                            run.rollback ? 'rollback' : '',
                            run.fake ? 'fakes' : '',
                        ]
                            .filter(Boolean)
                            .join(' · '),
                    }),
                ),
                copyMenu(this.ctx, [{ label: 'the code', value: () => run.code }]),
            );
        }
        this.renderMemory();
        this.showCode(false);

        this.views.clear();
        this.lastStmt = -1;
        this.placeholder = undefined;
        el.cards.replaceChildren();
        for (const card of orderedCards(model)) this.renderCard(card);
        this.renderOutcome();
        this.renderPlaceholder();
        this.renderStatus();
        this.applySearch();
    }

    /** Rarely what you look for, so it is with the code rather than in the summary. */
    private renderMemory(): void {
        const memory = this.model.result?.memory;
        this.el.memory.textContent = memory ? `${(memory / 1048576).toFixed(1)} MB memory` : '';
        this.el.code.querySelector('.code-meta')?.append(this.el.memory);
    }

    private showCode(open: boolean): void {
        this.el.code.hidden = !open;
        this.buttons.code.textContent = open ? 'Hide code' : 'Show code';
        this.buttons.code.setAttribute('aria-expanded', String(open));
    }

    /** Updates cards in place when a run ends, so open cards, chosen views and focus survive. */
    private finishRun(): void {
        for (const card of this.model.cards.values()) this.renderCard(card);
        this.renderMemory();
        this.renderOutcome();
        this.renderPlaceholder();
        this.renderStatus();
        this.applySearch();
        this.announce(summaryText(this.model));
    }

    private renderOutcome(): void {
        const items = outcomes(this.model);
        this.el.outcome.hidden = items.length === 0;
        this.el.outcome.replaceChildren(
            ...items.map((item) => outcomeView(item, (action) => this.action(action))),
        );
    }

    /** The welcome before any run, or a note when a run has nothing to show. */
    private renderPlaceholder(): void {
        const { model } = this;
        if (!model.run) {
            this.renderWelcome();
            return;
        }
        this.removePlaceholder();
        if (model.running || orderedCards(model).some((card) => !isHidden(card))) return;
        const lost = model.stored && !model.result;
        this.placeholder = h(
            'div',
            { class: 'empty' },
            h('p', {
                text: lost
                    ? 'The output of this run was not kept.'
                    : 'Finished with no output. End a line with an expression, or use dump(), to see values.',
            }),
            lost
                ? h('p', {
                      class: 'small',
                      text: 'To keep output after the window closes, turn on opentinker.history.persistResults.',
                  })
                : null,
            lost
                ? button([icon('play'), 'Run it again'], () => this.action('rerun'), {
                      class: 'tool',
                  })
                : null,
        );
        this.el.cards.append(this.placeholder);
    }

    private removePlaceholder(): void {
        this.placeholder?.remove();
        this.placeholder = undefined;
    }

    private renderWelcome(): void {
        const { scratchName, hasTarget } = this.context;
        const key = (keys: string, text: string): HTMLElement =>
            h('div', { class: 'hint' }, h('dt', {}, h('kbd', { text: keys })), h('dd', { text }));
        this.placeholder = h(
            'div',
            { class: 'welcome' },
            h('h2', { text: 'Tinker with your app' }),
            h('p', {
                class: 'muted',
                text: 'Write PHP in a scratch file and run it against your app. Every line gets its own result here.',
            }),
            h(
                'div',
                { class: 'welcome-actions' },
                scratchName
                    ? button([icon('play'), `Run ${scratchName}`], () => this.action('run'), {
                          class: 'tool primary',
                      })
                    : null,
                button('New scratch file', () => this.action('newScratch'), {
                    class: scratchName ? 'tool' : 'tool primary',
                }),
                hasTarget
                    ? null
                    : button('Choose target', () => this.action('chooseTarget'), {
                          class: 'tool',
                      }),
            ),
            h(
                'dl',
                { class: 'hints' },
                key(shortcut('Enter'), 'Run the scratch file'),
                key(shortcut('Enter', true), 'Run the selection, in any PHP file'),
                key('//?', 'At the end of a line, shows its value next to it'),
            ),
        );
        this.el.cards.replaceChildren(this.placeholder);
    }

    private renderCard(card: Card): void {
        if (!this.model.run) return;
        let view = this.views.get(card.stmt);

        if (!view) {
            view = this.createCardView(card);
            this.views.set(card.stmt, view);
            this.removePlaceholder();
            const next = card.stmt > this.lastStmt ? undefined : this.viewAfter(card.stmt);
            this.el.cards.insertBefore(view.root, next?.root ?? null);
            this.lastStmt = Math.max(this.lastStmt, card.stmt);
        }

        view.root.className = `card ${card.status}`;
        const run = this.model.run;
        const line = sourceLine(run, card.line);
        view.line.textContent = card.stmt === 0 ? 'Run' : `Line ${line}`;
        view.line.disabled = !run.hasSource || card.stmt === 0;
        view.excerpt.textContent = card.stmt === 0 ? '' : excerpt(run, card.line, card.endLine);
        view.excerpt.title = view.excerpt.textContent;

        view.change.hidden = !card.change || card.change === 'same';
        view.change.textContent = card.change === 'new' ? 'new' : 'changed';
        view.change.className = `badge change ${card.change ?? ''}`;
        view.change.title =
            card.change === 'changed'
                ? 'Different from the previous run of this file'
                : 'Not in the previous run';

        const meta: Array<Node | string> = [];
        if (card.sideEffects.length)
            meta.push(
                h('span', { class: 'badge faked', text: `${card.sideEffects.length} faked` }),
            );
        if (card.changes.length)
            meta.push(
                h('span', {
                    class: 'rows',
                    text: card.changes.map(changeText).join('; '),
                    title: `${card.changes.map(changeText).join('\n')}\n(rolled back)`,
                }),
            );
        if (card.sql?.repeated.length)
            meta.push(
                h('span', {
                    class: 'badge warn',
                    text: 'N+1?',
                    title: 'The same query ran many times. See SQL below.',
                }),
            );
        else if (card.sql?.total)
            // The SQL section says this too, so it shows only while the card is closed.
            meta.push(h('span', { class: 'when-closed', text: `${card.sql.total} SQL` }));
        if (card.exit) meta.push(h('span', { class: 'exit', text: card.exit }));
        if (card.ms !== undefined) meta.push(h('span', { text: formatMs(card.ms) }));
        view.meta.replaceChildren(...meta);

        card.items.forEach((item, index) => {
            if (index < view.rendered) {
                // Echo output streams in fragments that merge into one item.
                const output = view.outputs.get(index);
                if (item.kind === 'output' && output) output.textContent = item.text;
                return;
            }
            if (item.kind === 'output') {
                const pre = h('pre', { class: 'output', text: item.text });
                view.outputs.set(index, pre);
                view.body.append(
                    h(
                        'div',
                        { class: 'output-block' },
                        pre,
                        copyMenu(this.ctx, [
                            { label: 'the output', value: () => pre.textContent ?? '' },
                        ]),
                    ),
                );
            } else if (item.kind === 'value') view.body.append(valueView(this.ctx, item.frame));
            else if (item.kind === 'inline')
                view.body.append(h('div', { class: 'inline-result', text: `//? ${item.text}` }));
            else view.body.append(errorView(this.ctx, item.frame));
        });
        view.rendered = card.items.length;

        // Rebuilt only when a statement frame brings new data, so open sections stay open.
        if (view.built.queries !== card.queries) {
            view.built.queries = card.queries;
            const sql = sqlView(this.ctx, card.queries, card.sql);
            view.sql.replaceChildren(...(sql ? [sql] : []));
        }
        if (view.built.sideEffects !== card.sideEffects) {
            view.built.sideEffects = card.sideEffects;
            const effects = sideEffectsView(card.sideEffects);
            view.effects.replaceChildren(...(effects ? [effects] : []));
        }
        this.updateVisibility(view, card);
    }

    /** The first card view after this statement, to insert a late card before it. */
    private viewAfter(stmt: number): CardView | undefined {
        let next: [number, CardView] | undefined;
        for (const entry of this.views) {
            if (entry[0] > stmt && (!next || entry[0] < next[0])) next = entry;
        }
        return next?.[1];
    }

    private createCardView(card: Card): CardView {
        const root = h('details', { class: 'card' });
        root.open = true;
        const line = button(
            '',
            () => {
                const run = this.model.run;
                if (run?.hasSource)
                    this.api.postMessage({
                        kind: 'openLine',
                        line: sourceLine(run, this.model.cards.get(card.stmt)?.line ?? card.line),
                    });
            },
            { class: 'line-badge', title: 'Go to this line' },
        );
        const excerptEl = h('code', { class: 'excerpt' });
        const change = h('span', { class: 'badge change' });
        const meta = h('span', { class: 'meta' });
        const body = h('div', { class: 'card-body' });
        const effects = h('div', { class: 'card-effects' });
        const sql = h('div', { class: 'card-sql' });
        root.append(
            h('summary', { class: 'card-head' }, line, excerptEl, change, meta),
            body,
            effects,
            sql,
        );
        return {
            root,
            line,
            excerpt: excerptEl,
            change,
            meta,
            body,
            effects,
            sql,
            rendered: 0,
            outputs: new Map(),
            built: {},
        };
    }

    private renderVariables(): void {
        const keep = this.context.sessionMode === 'keep';
        const count = this.scope?.vars.length ?? 0;
        this.el.variablesTab.replaceChildren(
            'Variables',
            count ? h('span', { class: 'count', text: String(count) }) : '',
        );
        this.el.varFilter.hidden = count < FILTER_FROM;
        this.el.varHead.replaceChildren(
            h(
                'span',
                {},
                keep
                    ? 'Kept for the next run'
                    : 'Left behind by the last run. The next run starts without them.',
                this.scope?.truncated ? ' ' : '',
                this.scope?.truncated
                    ? h('span', { class: 'badge warn', text: 'some left out' })
                    : '',
            ),
            keep
                ? h(
                      'span',
                      { class: 'actions' },
                      button('Refresh', () => this.action('refreshScope')),
                      button('Clear variables', () => this.action('clearVariables'), {
                          title: 'Start the next run without them. The app stays booted.',
                      }),
                      button('Restart session', () => this.action('restartSession'), {
                          title: 'Boot the app again. This clears the variables too.',
                      }),
                  )
                : '',
        );
        this.renderVariableList();
    }

    private renderVariableList(): void {
        const vars = this.scope?.vars ?? [];
        const term = this.el.varFilter.value.trim().toLowerCase().replace(/^\$/, '');
        const list = this.el.varList;
        list.replaceChildren();
        const shown = this.el.varFilter.hidden
            ? vars
            : vars.filter((item) => item.name.toLowerCase().includes(term));
        for (const variable of shown) {
            const type = shortClass(variable.type ?? '');
            const item = h(
                'details',
                { class: 'var' },
                h(
                    'summary',
                    {},
                    h('code', { class: 'var-name', text: `$${variable.name}` }),
                    // "Collection(3)" already says what it is.
                    type && !variable.short?.startsWith(type)
                        ? h('span', { class: 'var-type', text: type, title: variable.type })
                        : null,
                    variable.short ? h('span', { class: 'var-short', text: variable.short }) : null,
                ),
            );
            item.addEventListener('toggle', () => {
                if (item.open && !item.querySelector('.dump')) item.append(dumpView(variable.html));
            });
            list.append(item);
        }
        if (!vars.length)
            list.append(
                h('div', {
                    class: 'empty',
                    text: this.scopeNote || 'Run some code to see the variables it leaves behind.',
                }),
            );
        else if (!shown.length)
            list.append(h('div', { class: 'empty', text: `No variable matches “${term}”.` }));
    }

    private searchTerm(): string {
        return this.el.search.value.trim().toLowerCase();
    }

    private updateVisibility(view: CardView, card: Card, term = this.searchTerm()): void {
        view.root.hidden = isHidden(card) || (!!term && !matches(view.root, term));
    }

    private applySearch(): void {
        const term = this.searchTerm();
        let shown = false;
        for (const [stmt, view] of this.views) {
            const card = this.model.cards.get(stmt);
            if (!card) continue;
            this.updateVisibility(view, card, term);
            shown ||= !view.root.hidden;
        }
        this.el.noMatches.hidden = !term || shown || !this.views.size;
        this.el.noMatches.textContent = `Nothing matches “${this.el.search.value.trim()}”.`;
    }

    private setAllOpen(open: boolean): void {
        for (const view of this.views.values()) view.root.open = open;
    }
}

function matches(root: HTMLElement, term: string): boolean {
    for (const element of root.querySelectorAll(SEARCHABLE)) {
        if (element.textContent?.toLowerCase().includes(term)) return true;
    }
    return false;
}

export function start(): ResultsApp {
    const api = acquireVsCodeApi();
    const root = document.getElementById('app') ?? document.body;
    const app = new ResultsApp(root, api);
    window.addEventListener('message', (event: MessageEvent<HostMessage>) => {
        if (event.data && typeof event.data.kind === 'string') app.handle(event.data);
    });
    api.postMessage({ kind: 'ready' });
    return app;
}

if (typeof acquireVsCodeApi === 'function') start();
