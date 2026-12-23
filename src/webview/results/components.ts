import type { PanelAction, PanelMessage, RunView } from '../../shared/panelMessages';
import type {
    DumpFrame,
    ErrorFrame,
    FatalFrame,
    HtmlPreview,
    ModelCard,
    QueryRecord,
    SideEffect,
    SqlSummary,
    TableValue,
    TraceFrame,
    ValueFrame,
} from '../../shared/protocol';
import { button, h, shortClass } from './dom';
import { icon } from './icons';
import { menuButton } from './menu';
import {
    formatMs,
    isNumeric,
    sideEffectName,
    sideEffectText,
    sortedRows,
    sourceLine,
    toCsv,
    toMarkdown,
    type Outcome,
} from './model';

export interface Ctx {
    post(message: PanelMessage): void;
    run(): RunView | null;
}

const DUMP_TAGS = new Set(['PRE', 'SPAN', 'SAMP', 'ABBR', 'A', 'CODE']);
const DUMP_ATTRIBUTES = new Set(['class', 'title', 'data-depth', 'data-indent-pad']);

/**
 * Copies VarDumper's markup into `target`, keeping only the elements and
 * attributes a dump uses. Anything else (images, styles, links out) becomes
 * its text: the HTML crosses a process boundary, so it is not trusted.
 */
function copyDump(source: Node, target: Node): void {
    for (const node of source.childNodes) {
        if (node.nodeType === 3) {
            target.appendChild(document.createTextNode(node.textContent ?? ''));
            continue;
        }
        if (node.nodeType !== 1) continue;
        const element = node as Element;
        const tag = element.tagName.toUpperCase();
        if (tag === 'SCRIPT' || tag === 'STYLE') continue;
        if (!DUMP_TAGS.has(tag)) {
            copyDump(element, target);
            continue;
        }
        const copy = document.createElement(tag.toLowerCase());
        for (const { name, value } of element.attributes) {
            if (DUMP_ATTRIBUTES.has(name)) copy.setAttribute(name, value);
        }
        target.appendChild(copy);
        copyDump(element, copy);
    }
}

/**
 * VarDumper HTML without its bundled script: add our own expand/collapse
 * toggles to each nested level.
 */
export function dumpView(html: string): HTMLElement {
    const container = h('div', { class: 'dump' });
    // A template's content is inert: nothing in it loads or runs while parsed.
    const template = document.createElement('template');
    template.innerHTML = html.trimEnd();
    copyDump(template.content, container);
    for (const samp of container.querySelectorAll<HTMLElement>('samp[data-depth]')) {
        const collapsed = samp.classList.contains('sf-dump-compact');
        const toggle = h('button', {
            class: 'dump-toggle',
            text: collapsed ? '▸' : '▾',
            title: collapsed ? 'Expand' : 'Collapse',
            attrs: { type: 'button', 'aria-expanded': String(!collapsed) },
        });
        toggle.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            const expand = samp.classList.contains('sf-dump-compact');
            samp.classList.toggle('sf-dump-compact', !expand);
            samp.classList.toggle('sf-dump-expanded', expand);
            toggle.textContent = expand ? '▾' : '▸';
            toggle.title = expand ? 'Collapse' : 'Expand';
            toggle.setAttribute('aria-expanded', String(expand));
        });
        samp.before(toggle);
    }
    return container;
}

export interface CopyOption {
    label: string;
    value: () => string;
    save?: string;
}

/** A "Copy" button, or a menu when there are several formats. */
export function copyMenu(ctx: Ctx, options: CopyOption[]): HTMLElement {
    const run = (option: CopyOption): void =>
        ctx.post(
            option.save
                ? { kind: 'save', filename: option.save, content: option.value() }
                : { kind: 'copy', text: option.value() },
        );
    const [only] = options;
    if (only && options.length === 1)
        return h(
            'span',
            { class: 'copy-menu' },
            button('Copy', () => run(only), {
                class: 'link-button copy-button',
                title: `Copy ${only.label}`,
            }),
        );
    return menuButton(
        'Copy',
        'Copy this value',
        options.map((option) => ({ label: option.label, run: () => run(option) })),
    );
}

/** What the run left behind or held back: rolled back rows, faked mail, old code. */
export function outcomeView(outcome: Outcome, act: (action: PanelAction) => void): HTMLElement {
    const { action, lines } = outcome;
    return h(
        'div',
        { class: `outcome-item ${outcome.tone}` },
        icon(outcome.icon),
        h(
            'div',
            { class: 'outcome-text' },
            h('strong', { text: outcome.title }),
            outcome.detail ? h('span', { class: 'muted', text: outcome.detail }) : null,
            lines?.length
                ? h('ul', { class: 'outcome-lines' }, ...lines.map((text) => h('li', { text })))
                : null,
        ),
        action
            ? button(action.label, () => act(action.action), {
                  class: 'tool',
                  title: action.title,
              })
            : null,
    );
}

/** A dumped or returned value, with switchable views and copy formats. */
export function valueView(ctx: Ctx, frame: DumpFrame | ValueFrame): HTMLElement {
    const section = h('div', { class: `value-item ${frame.type}` });
    const views: Array<{ name: string; build: () => HTMLElement }> = [];

    // The most useful view comes first and opens by default: a model's card, a
    // collection's table, a mailable or response rendered. The dump is always there.
    const preview = frame.preview?.html ? frame.preview : undefined;
    const rendered = preview
        ? { name: previewLabel(preview), build: () => previewView(preview) }
        : undefined;
    if (frame.model)
        views.push({ name: 'Model', build: () => modelView(frame.model as ModelCard) });
    if (frame.table?.columns.length && frame.table.rows.length)
        views.push({ name: 'Table', build: () => tableView(frame.table as TableValue) });
    if (rendered && preview?.kind !== 'html') views.push(rendered);
    views.push({ name: 'Dump', build: () => dumpView(frame.html) });
    if (rendered && preview?.kind === 'html') views.push(rendered);

    const body = h('div', { class: 'value-body' });
    const built = new Map<string, HTMLElement>();
    const tabs = h('div', { class: 'view-tabs', attrs: { role: 'group', 'aria-label': 'View' } });
    const show = (name: string): void => {
        for (const tab of tabs.children)
            tab.setAttribute('aria-pressed', String(tab.textContent === name));
        let view = built.get(name);
        if (!view) {
            view = views.find((item) => item.name === name)?.build() ?? h('div');
            built.set(name, view);
        }
        body.replaceChildren(view);
    };

    if (views.length > 1) {
        for (const view of views) {
            tabs.append(
                h('button', {
                    class: 'view-tab',
                    text: view.name,
                    attrs: { type: 'button', 'aria-pressed': 'false' },
                    on: { click: () => show(view.name) },
                }),
            );
        }
    }

    const copyOptions: CopyOption[] = [
        {
            label: 'As text',
            value: () =>
                ((built.get('Dump') ?? dumpView(frame.html)).textContent ?? '')
                    .replace(/[▸▾]/g, '')
                    .trim(),
        },
    ];
    if (frame.copy?.json)
        copyOptions.push({ label: 'As JSON', value: () => frame.copy?.json ?? '' });
    if (frame.copy?.php)
        copyOptions.push({ label: 'As PHP array', value: () => frame.copy?.php ?? '' });
    const table = frame.table;
    if (table?.columns.length) {
        copyOptions.push({ label: 'As CSV', value: () => toCsv(table.columns, table.rows) });
        copyOptions.push({
            label: 'As Markdown table',
            value: () => toMarkdown(table.columns, table.rows),
        });
        copyOptions.push({
            label: 'Save as CSV…',
            value: () => toCsv(table.columns, table.rows),
            save: 'opentinker-results.csv',
        });
    }

    const prefix = frame.type === 'value' ? h('span', { class: 'value-prefix', text: '=' }) : null;
    if (views.length === 1) {
        // A plain value reads best on one line: "= 42 … Copy".
        section.classList.add('single');
        section.append(...(prefix ? [prefix] : []), body, copyMenu(ctx, copyOptions));
    } else {
        const bar = h('div', { class: 'value-bar' }, tabs, copyMenu(ctx, copyOptions));
        section.append(bar, body);
    }
    show(views[0]?.name ?? 'Dump');
    return section;
}

function previewLabel(preview: HtmlPreview): string {
    return preview.kind === 'mailable'
        ? 'Email'
        : preview.kind === 'response'
          ? 'Response'
          : 'HTML';
}

export function modelView(model: ModelCard): HTMLElement {
    const card = h('div', { class: 'model-card' });
    const title = h(
        'div',
        { class: 'model-title' },
        h('span', { class: 'model-class', text: shortClass(model.class), title: model.class }),
        model.key !== null ? h('span', { class: 'model-key', text: `#${model.key}` }) : null,
        h('span', { class: 'model-table', text: model.table }),
        !model.exists ? h('span', { class: 'badge warn', text: 'not saved' }) : null,
        model.recentlyCreated ? h('span', { class: 'badge ok', text: 'just created' }) : null,
        model.exists && model.dirty.length
            ? h('span', { class: 'badge warn', text: `unsaved: ${model.dirty.join(', ')}` })
            : null,
    );
    card.append(title);

    const rows = h('tbody');
    for (const attribute of model.attributes) {
        rows.append(
            h(
                'tr',
                { class: model.exists && attribute.dirty ? 'dirty' : '' },
                h('th', { text: attribute.name, attrs: { scope: 'row' } }),
                h('td', { class: `attr-value type-${attribute.type}`, text: attribute.value }),
                h(
                    'td',
                    { class: 'attr-meta' },
                    attribute.cast ? h('span', { class: 'badge', text: attribute.cast }) : null,
                    attribute.hidden ? h('span', { class: 'badge muted', text: 'hidden' }) : null,
                ),
            ),
        );
    }

    if (model.attributes.length > 12) {
        const filter = h('input', {
            class: 'filter',
            attrs: {
                type: 'search',
                placeholder: 'Filter attributes…',
                'aria-label': 'Filter attributes',
            },
        });
        filter.addEventListener('input', () => {
            const term = filter.value.toLowerCase();
            for (const row of rows.rows)
                row.hidden = !!term && !row.textContent?.toLowerCase().includes(term);
        });
        card.append(filter);
    }

    card.append(h('table', { class: 'attributes' }, rows));

    if (model.relations.length) {
        const list = h('ul', { class: 'relations' });
        for (const relation of model.relations) {
            list.append(h('li', {}, h('code', { text: relation.name }), ` ${relation.summary}`));
        }
        card.append(h('div', { class: 'section-label', text: 'Loaded relations' }), list);
    }

    return card;
}

/** A short list needs no filter box. */
const FILTER_FROM = 10;

/** Cells longer than this are cut off with an ellipsis until they are clicked. */
const LONG_CELL = 40;

function longCell(text: string): HTMLButtonElement {
    const cell = button(
        text,
        () =>
            cell.setAttribute(
                'aria-expanded',
                String(cell.getAttribute('aria-expanded') !== 'true'),
            ),
        { class: 'long-cell', title: text },
    );
    cell.setAttribute('aria-expanded', 'false');
    return cell;
}

export function tableView(table: TableValue): HTMLElement {
    const rows = table.rows.map(() => h('tr'));
    const body = h('tbody', {}, ...rows);
    const headers = table.columns.map((column, index) => {
        const numeric = isNumeric(table.rows.map((cells) => cells[index] ?? ''));
        rows.forEach((row, at) => {
            const cell = table.rows[at]?.[index] ?? '';
            const kind = cell === 'null' ? 'empty' : numeric ? 'number' : '';
            row.append(
                cell.length > LONG_CELL
                    ? h('td', { class: kind }, longCell(cell))
                    : h('td', { class: kind, text: cell }),
            );
        });
        return h(
            'th',
            { class: numeric ? 'number' : '', attrs: { scope: 'col' } },
            button([column, icon('chevron')], () => sortBy(index), {
                class: 'sort',
                title: `Sort by ${column}`,
            }),
        );
    });

    const sortBy = (index: number): void => {
        const header = headers[index];
        const now = header?.getAttribute('aria-sort');
        for (const other of headers) other.removeAttribute('aria-sort');
        // Up, down, then back to the order the query returned.
        if (now === 'descending') {
            body.append(...rows);
            return;
        }
        const descending = now === 'ascending';
        header?.setAttribute('aria-sort', descending ? 'descending' : 'ascending');
        body.append(...sortedRows(table.rows, index, descending).flatMap((row) => rows[row] ?? []));
    };

    const count = `${table.rows.length} ${table.rows.length === 1 ? 'row' : 'rows'}`;
    const tools = h('div', { class: 'table-tools' });
    if (table.rows.length >= FILTER_FROM) {
        const filter = h('input', {
            class: 'filter',
            attrs: {
                type: 'search',
                placeholder: 'Filter rows…',
                'aria-label': 'Filter table rows',
            },
        });
        filter.addEventListener('input', () => {
            const term = filter.value.toLowerCase();
            for (const row of rows)
                row.hidden = !!term && !row.textContent?.toLowerCase().includes(term);
        });
        tools.append(filter);
    }
    tools.append(
        h('span', {
            class: 'muted',
            text: `${table.truncated ? 'First ' : ''}${count} · ${table.columns.length} ${table.columns.length === 1 ? 'column' : 'columns'}`,
        }),
    );

    return h(
        'div',
        { class: 'table-view' },
        // Focusable, so the keyboard can scroll it too.
        h(
            'div',
            {
                class: 'table-scroll',
                attrs: { tabindex: '0', role: 'region', 'aria-label': `Table, ${count}` },
            },
            h('table', { class: 'grid' }, h('thead', {}, h('tr', {}, ...headers)), body),
        ),
        tools,
    );
}

const REMOTE_IMAGE =
    /(?:src|srcset|background|poster|href)\s*=\s*["']?\s*https:|url\(\s*["']?\s*https:/i;

/**
 * HTML in a sandboxed frame with no scripts. Remote images stay blocked until
 * asked for: in an email they can be tracking pixels that tell the sender it
 * was opened, from where.
 */
export function previewView(preview: HtmlPreview): HTMLElement {
    const frame = h('iframe', {
        class: 'preview',
        attrs: { sandbox: '', title: previewLabel(preview) + ' preview' },
    });
    const load = (remoteImages: boolean): void => {
        const images = remoteImages ? 'data: https:' : 'data:';
        frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${images}; font-src data:">${preview.html}`;
    };
    load(false);
    if (!REMOTE_IMAGE.test(preview.html)) return frame;

    const note = h('div', { class: 'preview-note muted' }, 'Remote images are blocked. ');
    note.append(
        button(
            'Load remote images',
            () => {
                load(true);
                note.remove();
            },
            { title: 'Remote images can tell the sender that this was opened' },
        ),
    );
    return h('div', { class: 'preview-wrap' }, note, frame);
}

export function errorView(ctx: Ctx, frame: ErrorFrame | FatalFrame): HTMLElement {
    const box = h('div', { class: 'error-box' });

    if (frame.type === 'fatal') {
        box.append(h('div', { class: 'error-message', text: frame.message }));
        return box;
    }

    const copyText = [
        `${frame.errorClass}: ${frame.message}`,
        ...(frame.frames ?? [])
            .filter((item) => item.file)
            .map(
                (item, index) =>
                    `  at ${item.call || (index ? '{main}' : 'throw')} (${item.file}:${item.line ?? '?'})`,
            ),
    ].join('\n');
    const run = ctx.run();
    const line = frame.scratchLine ?? frame.line ?? null;
    box.append(
        h(
            'div',
            { class: 'error-head' },
            h('span', {
                class: 'error-class',
                text: shortClass(frame.errorClass),
                title: frame.errorClass,
            }),
            line && run?.hasSource
                ? button(
                      `Line ${sourceLine(run, line)}`,
                      () => ctx.post({ kind: 'openLine', line: sourceLine(run, line) }),
                      {
                          class: 'link-button line-link',
                          title: 'Go to this line',
                      },
                  )
                : null,
            copyMenu(ctx, [{ label: 'the error and its trace', value: () => copyText }]),
        ),
        h('div', { class: 'error-message', text: frame.message }),
    );

    const frames = frame.frames ?? [];
    const appFrames = frames.filter((item) => item.kind === 'app');
    const vendorFrames = frames.filter((item) => item.kind === 'vendor');

    if (appFrames.length) {
        const list = h('ol', { class: 'trace' });
        for (const item of appFrames) list.append(traceItem(ctx, item, item === frames[0]));
        box.append(list);
    }

    if (vendorFrames.length) {
        const list = h('ol', { class: 'trace vendor' });
        for (const item of vendorFrames) list.append(traceItem(ctx, item, item === frames[0]));
        box.append(
            h(
                'details',
                { class: 'vendor-frames' },
                h('summary', {
                    text: `${vendorFrames.length} vendor ${vendorFrames.length === 1 ? 'frame' : 'frames'}`,
                }),
                list,
            ),
        );
    }

    return box;
}

function traceItem(ctx: Ctx, item: TraceFrame, origin: boolean): HTMLElement {
    const file = item.file ?? '';
    const location = `${file.split('/').slice(-3).join('/')}${item.line ? ':' + item.line : ''}`;
    return h(
        'li',
        {},
        item.call
            ? h('code', { class: 'call', text: item.call })
            : h('span', { class: 'muted', text: origin ? 'thrown at' : 'called from' }),
        ' ',
        file
            ? button(location, () => ctx.post({ kind: 'openFile', file, line: item.line }), {
                  class: 'link-button file-link',
                  title: `Open ${file}`,
              })
            : null,
    );
}

/** What a statement would have sent, captured by fakes instead. */
export function sideEffectsView(effects: SideEffect[]): HTMLElement | null {
    if (!effects.length) return null;
    const details = h('details', { class: 'side-effects' });
    details.open = true;
    details.append(
        h(
            'summary',
            {},
            h('span', { class: 'side-effects-label', text: 'Faked' }),
            ` ${sideEffectText(effects)}`,
        ),
    );

    const list = h('ul', { class: 'side-effect-list' });
    for (const effect of effects) {
        const item = h(
            'li',
            { class: `side-effect ${effect.kind}` },
            h('span', { class: 'badge', text: sideEffectName(effect.kind) }),
            h('span', { class: 'side-effect-summary', text: effect.summary }),
        );
        const html = effect.html;
        if (html) {
            let preview: HTMLElement | undefined;
            const toggle = button(
                'Preview',
                () => {
                    if (preview) {
                        preview.remove();
                        preview = undefined;
                        toggle.textContent = 'Preview';
                        return;
                    }
                    preview = previewView({ kind: 'mailable', html });
                    item.append(preview);
                    toggle.textContent = 'Hide preview';
                },
                { title: 'Show the email that would have been sent' },
            );
            item.append(toggle);
        }
        list.append(item);
    }
    details.append(list);
    return details;
}

export function sqlView(
    ctx: Ctx,
    queries: QueryRecord[],
    summary: SqlSummary | undefined,
): HTMLElement | null {
    const total = summary?.total ?? queries.length;
    if (!total) return null;

    const time = summary?.time ?? queries.reduce((sum, query) => sum + (query.time ?? 0), 0);
    const details = h('details', { class: 'sql' });
    details.append(
        h(
            'summary',
            {},
            h('span', { class: 'sql-label', text: 'SQL' }),
            ` ${total} ${total === 1 ? 'query' : 'queries'} · ${formatMs(time)}`,
            summary?.repeated.length
                ? h('span', { class: 'badge warn', text: 'possible N+1' })
                : null,
        ),
    );

    for (const repeated of summary?.repeated ?? []) {
        details.append(
            h(
                'div',
                { class: 'n-plus-one' },
                h('strong', { text: `Ran ${repeated.count} times: ` }),
                h('code', { text: repeated.sql }),
                h('div', {
                    class: 'muted',
                    text: 'Eager load the relation (with()) or batch the lookup.',
                }),
            ),
        );
    }

    for (const query of queries) {
        details.append(
            h(
                'div',
                { class: 'query' },
                h('code', { class: 'sql-text', text: query.sql }),
                h(
                    'div',
                    { class: 'query-meta' },
                    query.bindings.length
                        ? h('span', { text: `[${query.bindings.join(', ')}]` })
                        : null,
                    typeof query.time === 'number'
                        ? h('span', { text: formatMs(query.time) })
                        : null,
                    copyMenu(ctx, [{ label: 'the SQL', value: () => query.sql }]),
                ),
            ),
        );
    }

    if (total > queries.length) {
        details.append(
            h('div', { class: 'muted', text: `${total - queries.length} more not listed.` }),
        );
    }

    return details;
}
