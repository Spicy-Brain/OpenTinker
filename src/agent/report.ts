import { findOpaqueCalls, joinList } from '../run/guard';
import type { DumpFrame, ErrorFrame, ResultFrame, RunFrame, ValueFrame } from '../shared/protocol';
import {
    applyFrame,
    beginRun,
    changeText,
    excerpt,
    formatMs,
    isHidden,
    orderedCards,
    sideEffectName,
    statusText,
    toMarkdown,
} from '../webview/results/model';

const MAX_REPORT = 40_000;
const MAX_VALUE = 8_000;
const MAX_ROWS = 50;
const MAX_QUERIES = 20;

/** A run as text for a language model: each statement with what it returned and did. */
export function runReport(
    code: string,
    frames: RunFrame[],
    result: ResultFrame,
): { text: string; ok: boolean } {
    const model = beginRun({
        id: result.id,
        label: '',
        code,
        imports: [],
        sourceLine: 1,
        hasSource: false,
        scratch: false,
        target: '',
        targetName: '',
        environment: '',
        sessionMode: 'fresh',
        rollback: true,
        fake: true,
        reloaded: [],
        at: 0,
    });
    for (const frame of [...frames, result]) applyFrame(model, frame);

    // The promise made to the agent and the person behind it. If it did not
    // hold, that matters more than anything the code returned.
    const safe = result.rolledBack === true && result.faked === true;
    const head = [`${statusText(result)} in ${formatMs(result.ms)}.`];
    if (result.rolledBack !== true)
        head.push(
            'WARNING: rollback did not cover everything. Some database changes may be saved.',
        );
    if (result.faked !== true) head.push('WARNING: side effects were not faked. They may be real.');
    head.push(...(result.notices ?? []).map((notice) => `Note: ${notice}`));
    if (result.rolledBack === true) {
        const changes = (result.changes ?? []).map(changeText);
        if (result.uncountedWrites)
            changes.push(`${result.uncountedWrites} more writes whose rows could not be counted`);
        head.push(
            changes.length
                ? `Database changes, all rolled back: ${changes.join('; ')}.`
                : 'No database rows were changed.',
        );
    }
    const opaque = findOpaqueCalls(code);
    if (opaque.length)
        head.push(
            `OpenTinker could not see into ${joinList(opaque.slice(0, 5))}. Anything that did to files, the cache or other services outside Laravel's HTTP client was real.`,
        );

    const sections = orderedCards(model)
        .filter((card) => !isHidden(card))
        .map((card) => {
            const lines: string[] = [];
            for (const item of card.items) {
                if (item.kind === 'output') lines.push(`Output:\n${clip(item.text.trimEnd())}`);
                else if (item.kind === 'inline') lines.push(`//? ${item.text}`);
                else if (item.kind === 'value') lines.push(clip(valueText(item.frame)));
                else lines.push(errorText(item.frame));
            }
            if (card.exit) lines.push(`Ended: ${card.exit}`);
            for (const effect of card.sideEffects)
                lines.push(`Faked ${sideEffectName(effect.kind)}: ${effect.summary}`);
            if (card.changes.length)
                lines.push(`Rolled back: ${card.changes.map(changeText).join('; ')}`);
            const total = card.sql?.total ?? card.queries.length;
            if (total) {
                const shown = card.queries.slice(0, MAX_QUERIES);
                lines.push(
                    `SQL, ${total} ${total === 1 ? 'query' : 'queries'}${total > shown.length ? `, first ${shown.length}` : ''}:`,
                    ...shown.map((query) => `  ${query.sql}${bindings(query.bindings)}`),
                );
                for (const repeat of card.sql?.repeated ?? [])
                    lines.push(`  Ran ${repeat.count} times (N+1?): ${repeat.sql}`);
            }
            const title =
                card.stmt === 0
                    ? 'Run'
                    : `Line ${card.line}: ${excerpt(model.run, card.line, card.endLine)}`;
            return [`## ${title}`, ...(lines.length ? lines : ['No value.'])].join('\n');
        });

    let text = [head.join('\n'), ...sections].join('\n\n');
    if (text.length > MAX_REPORT)
        text = `${text.slice(0, MAX_REPORT)}\n\n[Cut off here. Select fewer columns or rows to see the rest.]`;
    return { text, ok: result.ok && safe };
}

function bindings(values: string[]): string {
    return values.length ? ` [${values.join(', ')}]` : '';
}

/**
 * The model card and the table leave out attributes the app hides, such as
 * password hashes, so they are used before the dump, which shows everything.
 */
function valueText(frame: DumpFrame | ValueFrame): string {
    const prefix = frame.type === 'dump' ? 'dump(): ' : 'Returned: ';
    if (frame.model) {
        const { model } = frame;
        return [
            `${prefix}${model.class}${model.key === null ? '' : ` #${model.key}`} (table ${model.table}${model.exists ? '' : ', not saved'})`,
            ...model.attributes.map(
                (attribute) =>
                    `  ${attribute.name}: ${attribute.hidden ? '(hidden)' : attribute.value}${model.exists && attribute.dirty ? ' (unsaved change)' : ''}`,
            ),
            ...model.relations.map((relation) => `  ${relation.name} → ${relation.summary}`),
        ].join('\n');
    }
    if (frame.table?.columns.length && frame.table.rows.length) {
        const { columns, rows, truncated } = frame.table;
        const shown = rows.slice(0, MAX_ROWS);
        const more = truncated || rows.length > shown.length;
        return `${prefix}${more ? `the first ${shown.length} rows` : `${rows.length} ${rows.length === 1 ? 'row' : 'rows'}`}\n${toMarkdown(columns, shown)}`;
    }
    return prefix + dumpText(frame.html);
}

function errorText(frame: ErrorFrame | { type: 'fatal'; message: string }): string {
    if (frame.type === 'fatal') return `Error: ${frame.message}`;
    const where = frame.file ? `\n  at ${frame.file}:${frame.errorLine ?? '?'}` : '';
    const own = (frame.frames ?? [])
        .filter((item) => item.kind === 'app' || item.kind === 'scratch')
        .slice(0, 10)
        .map((item) => `\n  from ${item.file ?? 'your code'}:${item.line ?? '?'} ${item.call}`);
    return `${frame.errorClass}: ${frame.message}${where}${own.join('')}`;
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** VarDumper's HTML as the text a terminal would show. */
export function dumpText(html: string): string {
    return html
        .replace(/<[^>]*>/g, '')
        .replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (whole, decimal, hex, name) =>
            decimal
                ? String.fromCodePoint(Number(decimal))
                : hex
                  ? String.fromCodePoint(parseInt(hex, 16))
                  : (ENTITIES[name as string] ?? whole),
        )
        .trim();
}

function clip(text: string): string {
    return text.length > MAX_VALUE
        ? `${text.slice(0, MAX_VALUE)}\n[${text.length - MAX_VALUE} more characters]`
        : text;
}
