import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { Snippet } from '../state/snippetStore';
import { FORM_STYLES } from '../ui/formStyles';

export function collectSnippetParameters(
    snippet: Snippet,
    /** Where it will run, to say so on the form. */
    targetName?: string,
): Promise<Record<string, string> | undefined> {
    if (snippet.parameters.length === 0) return Promise.resolve({});
    return new Promise((resolve) => {
        const panel = vscode.window.createWebviewPanel(
            'opentinker.snippetForm',
            `Run ${snippet.name}`,
            vscode.ViewColumn.Active,
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] },
        );
        const nonce = randomUUID().replaceAll('-', '');
        const parameters = JSON.stringify(snippet.parameters).replaceAll('<', '\\u003c');
        panel.webview.html = `<!doctype html><html lang="en"><head><meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
<style nonce="${nonce}">
${FORM_STYLES}
</style></head><body><h1>${escapeHtml(snippet.name)}</h1><p class="lead">${escapeHtml(snippet.description || 'Fill in the values to run this snippet.')}${targetName ? ` Runs on ${escapeHtml(targetName)}.` : ''}</p><form id="form"></form>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const parameters = ${parameters};
const form = document.getElementById('form');
const hints = { string: 'Text', number: 'Number', bool: 'True or false', json: 'JSON' };
for (const param of parameters) {
    const label = document.createElement('label');
    label.textContent = param.name;
    let input;
    if (param.type === 'bool') {
        input = document.createElement('select');
        for (const value of ['false', 'true']) {
            const option = document.createElement('option'); option.value = value; option.textContent = value; input.appendChild(option);
        }
    } else if (param.type === 'json') {
        input = document.createElement('textarea'); input.rows = 4; input.placeholder = '{"key": "value"}';
        input.required = true;
        input.addEventListener('input', () => input.setCustomValidity(''));
    } else {
        input = document.createElement('input'); input.type = param.type === 'number' ? 'number' : 'text'; input.required = true;
    }
    input.name = param.name;
    label.appendChild(input);
    const hint = document.createElement('small'); hint.textContent = hints[param.type] || param.type; label.appendChild(hint);
    form.appendChild(label);
}
const actions = document.createElement('div'); actions.className = 'actions';
const run = document.createElement('button'); run.type = 'submit'; run.className = 'btn primary'; run.textContent = 'Run snippet';
const cancel = document.createElement('button'); cancel.type = 'button'; cancel.className = 'btn'; cancel.textContent = 'Cancel';
cancel.addEventListener('click', () => vscode.postMessage({ kind: 'cancel' }));
actions.append(run, cancel); form.appendChild(actions);
form.querySelector('input, textarea, select')?.focus();
form.addEventListener('submit', (event) => {
    event.preventDefault();
    const values = {};
    for (const param of parameters) {
        const input = form.elements.namedItem(param.name);
        if (param.type === 'json') {
            try { JSON.parse(input.value); }
            catch { input.setCustomValidity('Enter valid JSON.'); input.reportValidity(); return; }
        }
        values[param.name] = input.value;
    }
    vscode.postMessage({ kind: 'submit', values });
});
</script></body></html>`;
        let settled = false;
        panel.webview.onDidReceiveMessage((message: { kind?: string; values?: unknown }) => {
            if (message.kind === 'cancel') {
                panel.dispose();
                return;
            }
            if (
                settled ||
                message.kind !== 'submit' ||
                !message.values ||
                typeof message.values !== 'object'
            )
                return;
            const values = message.values as Record<string, unknown>;
            if (!snippet.parameters.every((param) => typeof values[param.name] === 'string'))
                return;
            settled = true;
            resolve(values as Record<string, string>);
            panel.dispose();
        });
        panel.onDidDispose(() => {
            if (!settled) resolve(undefined);
            settled = true;
        });
    });
}

function escapeHtml(value: string): string {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
