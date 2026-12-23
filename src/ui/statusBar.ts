import * as vscode from 'vscode';
import type { RunState } from '../run/runController';
import { isProduction, targetSummary, type Target } from '../targets/target';

export interface StatusInfo {
    target: Target | undefined;
    environment: string;
    state: RunState;
    /** A run is waiting for an answer to the production question. */
    confirming: boolean;
    sessionMode: 'fresh' | 'keep';
    rollback: boolean;
    fake: boolean;
    booting: boolean;
    /** The active scratch file; the Run button only shows for scratch files. */
    scratchName?: string;
}

/** The run options on one line, as the status bar and CodeLens show them. */
export function runOptionsLabel(options: {
    sessionMode: 'fresh' | 'keep';
    rollback: boolean;
    fake: boolean;
}): string {
    return [
        options.sessionMode === 'fresh' ? '$(refresh) Fresh session' : '$(history) Keep variables',
        ...(options.rollback ? ['$(shield) Rollback'] : []),
        ...(options.fake ? ['$(debug-disconnect) Fakes'] : []),
    ].join(' · ');
}

/** "Cmd+Alt+C" on a Mac, "Ctrl+Alt+C" elsewhere. */
export function shortcut(keys: string): string {
    return `${process.platform === 'darwin' ? 'Cmd' : 'Ctrl'}+${keys}`;
}

/**
 * A Run/Stop button while a scratch file is active, then two items: where code
 * runs and how it runs. Clicking either changes it. Only production is red.
 */
export class StatusBar implements vscode.Disposable {
    private readonly run = vscode.window.createStatusBarItem(
        'opentinker.run',
        vscode.StatusBarAlignment.Left,
        41,
    );
    private readonly target = vscode.window.createStatusBarItem(
        'opentinker.target',
        vscode.StatusBarAlignment.Left,
        40,
    );
    private readonly mode = vscode.window.createStatusBarItem(
        'opentinker.mode',
        vscode.StatusBarAlignment.Left,
        39,
    );

    constructor() {
        this.run.name = 'OpenTinker run';
        this.target.name = 'OpenTinker target';
        this.target.command = 'opentinker.selectTarget';
        this.mode.name = 'OpenTinker run options';
        this.mode.command = 'opentinker.runOptions';
    }

    update(info: StatusInfo): void {
        const { target, environment, state } = info;
        const production =
            isProduction(environment) || (target ? isProduction(target.environment) : false);
        const icon =
            !info.confirming && (state === 'running' || state === 'starting' || info.booting)
                ? '$(loading~spin)'
                : production
                  ? '$(warning)'
                  : '$(beaker)';

        if (!target) {
            this.target.text = '$(beaker) OpenTinker: choose target';
            this.target.tooltip = 'Choose where OpenTinker runs code';
            this.target.backgroundColor = undefined;
        } else {
            const env = environment && environment !== 'unknown' ? ` · ${environment}` : '';
            this.target.text = `${icon} ${target.name}${env}`;
            const tooltip = new vscode.MarkdownString(undefined, true);
            // Names and APP_ENV come from the target; appendText keeps them literal.
            tooltip.appendMarkdown('**OpenTinker** runs code on ');
            tooltip.appendText(target.name);
            tooltip.appendMarkdown('\n\n');
            tooltip.appendText(targetSummary(target));
            tooltip.appendMarkdown('\n\nEnvironment: ');
            tooltip.appendText(environment || target.environment);
            if (production) tooltip.appendMarkdown(' — production data');
            tooltip.appendMarkdown('\n\nClick to change target.');
            this.target.tooltip = tooltip;
            this.target.backgroundColor = production
                ? new vscode.ThemeColor('statusBarItem.errorBackground')
                : undefined;
        }

        this.mode.text = runOptionsLabel(info);
        this.mode.tooltip = [
            info.sessionMode === 'fresh'
                ? 'Every run starts from a freshly booted app.'
                : 'Variables carry over between runs.',
            info.rollback
                ? 'Database changes are rolled back after each run.'
                : 'Database changes are kept.',
            info.fake
                ? 'Mail, notifications, jobs and Laravel HTTP calls are faked.'
                : 'Mail, notifications, jobs and HTTP calls are real.',
            'Click to change.',
        ].join('\n');

        const busy = state === 'running' || state === 'starting' || state === 'stopping';
        if (busy) {
            this.run.text = '$(debug-stop) Stop';
            this.run.tooltip = `Stop the current run (${shortcut('Alt+C')})`;
            this.run.command = 'opentinker.stop';
            this.run.show();
        } else if (info.scratchName) {
            this.run.text = '$(play) Run';
            this.run.tooltip = `Run ${info.scratchName} (${shortcut('Enter')})`;
            this.run.command = 'opentinker.runFile';
            this.run.show();
        } else {
            this.run.hide();
        }

        this.target.show();
        this.mode.show();
    }

    dispose(): void {
        this.run.dispose();
        this.target.dispose();
        this.mode.dispose();
    }
}
