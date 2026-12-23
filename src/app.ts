import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { AgentAccess } from './agent/agentAccess';
import { clientSetup, type AgentProject } from './agent/connection';
import { targetRefusal } from './agent/policy';
import { collectSnippetParameters } from './panels/snippetForm';
import { callableCode, type CallableTarget } from './run/callable';
import { productionMessage } from './run/guard';
import {
    FakesUnavailableError,
    NoTargetError,
    RunController,
    type FinishedRun,
    type ProductionCheck,
    type ProductionChoice,
    type RunRequest,
    type RunSettings,
} from './run/runController';
import { resolveRunTarget } from './run/target';
import { ScratchManager } from './scratch/scratchManager';
import { TinkerSession } from './session/session';
import type { Transport } from './session/transport';
import { createTransport } from './session/transports';
import { settings } from './settings';
import type {
    HostMessage,
    PanelContext,
    PanelMessage,
    PanelNote,
    RunView,
    StatementChange,
} from './shared/panelMessages';
import type { RunFrame, ScopeFrame } from './shared/protocol';
import { getImportedSshEndpoint, listImportedSshEndpoints } from './ssh/openVsdbBridge';
import { sameSshSource } from './ssh/types';
import { RunOptions, type RunOptionValues } from './state/runOptions';
import { RunStore, type RunRecord } from './state/runStore';
import { renderSnippet, SnippetStore, type Snippet } from './state/snippetStore';
import {
    detectTargets,
    hasComposeFile,
    listComposeServiceNames,
    listRunningContainers,
    obviousChoice,
    type DetectedTarget,
} from './targets/detect';
import { explain } from './targets/explain';
import {
    isGuarded,
    isProduction,
    targetDetail,
    targetSummary,
    toLocalPath,
    type Target,
} from './targets/target';
import { TargetStore } from './targets/targetStore';
import { OpenTinkerCodeLens } from './ui/codeLens';
import { InlineResults } from './ui/inlineResults';
import { ProductionBanner } from './ui/productionBanner';
import { ResultsHost } from './ui/resultsHost';
import { StatusBar } from './ui/statusBar';
import { openTargetForm } from './ui/targetForm';
import { OpenTinkerViewProvider } from './views/opentinkerView';

interface Displayed {
    record: RunRecord;
    frames: RunFrame[];
    changes: Record<number, StatementChange>;
    finished: boolean;
}

/** Which setting each switch sits on top of. */
const RUN_OPTION_SETTINGS: Record<keyof RunOptionValues, string> = {
    sessionMode: 'opentinker.session.mode',
    rollback: 'opentinker.database.rollback',
    fake: 'opentinker.fakeSideEffects',
};

const GITIGNORE_DECLINED = 'opentinker.gitignoreDeclined';

const KEYMAP_CONFLICTS: Record<string, string> = {
    'k--kato.intellij-idea-keybindings':
        'IntelliJ IDEA Keybindings binds Cmd/Ctrl+Enter to "insert line break".',
};

/**
 * Wires the run controller, targets and all UI surfaces together. Each
 * surface only renders; state lives in the controller and the stores.
 */
export class OpenTinkerApp implements vscode.Disposable {
    readonly output = vscode.window.createOutputChannel('OpenTinker');
    private readonly logOutput = vscode.window.createOutputChannel('OpenTinker: Laravel log');
    readonly folder = projectFolder(vscode.workspace.workspaceFolders ?? []);
    readonly targets: TargetStore;
    readonly store: RunStore;
    readonly runOptions: RunOptions;
    readonly scratch?: ScratchManager;
    readonly snippets?: SnippetStore;
    readonly controller: RunController;
    readonly results: ResultsHost;
    readonly statusBar = new StatusBar();
    readonly inline: InlineResults;
    readonly codeLens: OpenTinkerCodeLens;
    readonly banner: ProductionBanner;
    readonly sidebar: OpenTinkerViewProvider;

    private displayed?: Displayed;
    /** The scratch file most recently focused, for run buttons outside the editor. */
    private lastScratch?: vscode.Uri;
    private scope: ScopeFrame | null = null;
    private scopeNote = '';
    private targetNote?: PanelNote;
    private targetNoteSeen = false;
    private gitignoreNote?: PanelNote;
    private workerSource?: string;
    private booting = new Set<string>();
    private logTimer?: NodeJS.Timeout;
    private disposed = false;
    private detecting?: Promise<Target | undefined>;
    private readonly agents: AgentAccess;
    private readonly disposables: vscode.Disposable[] = [];

    constructor(private readonly context: vscode.ExtensionContext) {
        this.agents = new AgentAccess(
            path.join(context.globalStorageUri.fsPath, 'agent'),
            context.asAbsolutePath('dist'),
        );
        this.targets = new TargetStore(context.workspaceState, {
            workingDir: settings.defaultWorkingDir(),
            phpBinary: settings.phpBinary(),
        });
        this.store = new RunStore(
            context.workspaceState,
            settings.historyLimit(),
            settings.persistResults(),
        );
        this.runOptions = new RunOptions(context.workspaceState, () => settings.run());
        if (this.folder) {
            this.scratch = new ScratchManager(this.folder, settings.scratchDir());
            this.snippets = new SnippetStore(this.folder.uri.fsPath, settings.scratchDir());
        }

        this.controller = new RunController({
            workspacePath: this.workspacePath,
            settings: () => this.runSettings(),
            createTransport: (target) => this.transportFor(target),
            validateTarget: (target) => this.validateTarget(target),
            confirmProduction: (check) => this.confirmProduction(check),
            targetFor: (key) => this.targets.forFile(key || undefined),
            previousSignatures: (key) => this.store.latestForFile(key)?.record.signatures,
            log: (line) => this.output.appendLine(line),
        });

        this.results = new ResultsHost(
            context.extensionUri,
            () => settings.resultsLocation(),
            (message) =>
                void this.handlePanel(message).catch((error: unknown) => this.showError(error)),
            () => this.snapshot(),
        );
        this.inline = new InlineResults(() => settings.inlineResults());
        this.codeLens = new OpenTinkerCodeLens({
            isScratch: (uri) => this.scratch?.isScratch(uri) ?? false,
            targetFor: (uri) => this.targets.forFile(uri.toString()),
            hasOwnTarget: (uri) => !!this.targets.fileOverride(uri.toString()),
            environment: (target) => this.controller.environment(target),
            options: () => this.runSettings(),
            runMethods: () => settings.codeLensRunMethods(),
            tinkerModel: () => settings.codeLensTinkerModel(),
        });
        this.banner = new ProductionBanner(
            (uri) => this.scratch?.isScratch(uri) ?? false,
            (uri) => this.targets.forFile(uri.toString()),
            (target) => this.controller.environment(target),
        );
        this.sidebar = new OpenTinkerViewProvider(
            {
                target: () => this.currentTarget(),
                targetForFile: (uri) => this.targets.forFile(uri.toString()),
                hasOwnTarget: (uri) => !!this.targets.fileOverride(uri.toString()),
                environment: (target) => this.controller.environment(target),
                status: () => this.statusText(),
            },
            this.scratch,
            this.store,
            this.snippets,
        );

        this.wireController();
        this.disposables.push(
            this.output,
            this.logOutput,
            this.statusBar,
            this.inline,
            this.banner,
            this.results,
            this.targets.onDidChange(() => {
                this.refreshUi();
                this.refreshAgents();
            }),
            vscode.window.registerWebviewViewProvider('opentinker.results', this.results, {
                webviewOptions: { retainContextWhenHidden: true },
            }),
            vscode.window.registerTreeDataProvider('opentinker.main', this.sidebar),
            vscode.languages.registerCodeLensProvider({ language: 'php' }, this.codeLens),
            vscode.window.onDidChangeActiveTextEditor(() => this.onEditorChange()),
            vscode.window.onDidChangeVisibleTextEditors(() => this.banner.refresh()),
            vscode.workspace.onDidChangeConfiguration((event) => this.onConfigChange(event)),
            vscode.workspace.onDidSaveTextDocument((document) => {
                if (this.snippets?.isSnippet(document.uri.fsPath)) this.sidebar.refresh();
            }),
            vscode.workspace.onDidGrantWorkspaceTrust(() => this.refreshUi()),
            // A deleted or renamed scratch file must not leave its target behind
            // for the next file that gets the same name.
            vscode.workspace.onDidDeleteFiles((event) =>
                this.targets.forgetFiles(event.files.map((uri) => uri.toString())),
            ),
            vscode.workspace.onDidRenameFiles((event) =>
                this.targets.forgetFiles(event.files.map((file) => file.oldUri.toString())),
            ),
        );
        this.onEditorChange();
        this.refreshUi();
        this.refreshAgents();
    }

    get workspacePath(): string {
        return this.folder?.uri.fsPath ?? '';
    }

    /** The settings, with the switches in the UI on top. */
    private runSettings(): RunSettings {
        return { ...settings.run(), ...this.runOptions.get() };
    }

    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.logTimer) clearTimeout(this.logTimer);
        this.controller.dispose();
        for (const disposable of this.disposables) disposable.dispose();
    }

    // ---- Running -------------------------------------------------------

    /** Runs code, choosing a target first if none is set up yet. */
    async run(request: RunRequest): Promise<FinishedRun | undefined> {
        if (!vscode.workspace.isTrusted) {
            void vscode.window
                .showWarningMessage(
                    'OpenTinker runs code only in trusted workspaces.',
                    'Manage Workspace Trust',
                )
                .then((choice) => {
                    if (choice) void vscode.commands.executeCommand('workbench.trust.manage');
                });
            return undefined;
        }
        if (this.controller.state !== 'idle') {
            const running = this.controller.sequence;
            const choice = await vscode.window.showInformationMessage(
                'OpenTinker is already running code.',
                'Stop it',
            );
            // The notification can be clicked long after; only stop the run it was about.
            if (choice && this.controller.sequence === running) this.controller.stop();
            return undefined;
        }

        if (!request.target && !this.targets.forFile(request.key || undefined)) {
            // Several saved targets and no default: ask, never guess.
            const target = this.targets.all().length
                ? await this.pickTarget({ title: 'Where should OpenTinker run code?' })
                : await this.ensureTarget();
            if (!target) return undefined;
        }

        this.results.show(true);
        try {
            return await this.controller.run(request);
        } catch (error) {
            if (error instanceof NoTargetError) {
                await this.selectTarget();
                return undefined;
            }
            if (error instanceof FakesUnavailableError) {
                const choice = await vscode.window.showWarningMessage(
                    error.message,
                    'Turn off Fake Side Effects',
                );
                if (choice) await this.toggleFakes();
                return undefined;
            }
            this.showStartError(error, request.target ?? this.targets.forFile(request.key));
            return undefined;
        }
    }

    async runEditor(editor: vscode.TextEditor, mode: 'auto' | 'file' | 'selection'): Promise<void> {
        const document = editor.document;
        if (document.languageId !== 'php') {
            void vscode.window.showInformationMessage('OpenTinker runs PHP files.');
            return;
        }
        const isScratch = this.scratch?.isScratch(document.uri) ?? false;
        const fileName = path.basename(document.fileName);
        if (!(await this.confirmFolder(document.uri))) return;

        if (mode === 'file' || (mode === 'auto' && isScratch && editor.selection.isEmpty)) {
            const code = document.getText();
            if (!code.trim()) {
                void vscode.window.showInformationMessage('This file is empty.');
                return;
            }
            await this.run({
                code,
                mode: isScratch ? settings.executionMode() : 'file',
                label: fileName,
                key: document.uri.toString(),
                sourceLine: 1,
            });
            return;
        }

        const target = resolveRunTarget({
            hasSelection: !editor.selection.isEmpty,
            selectionText: document.getText(editor.selection),
            lineText: document.lineAt(editor.selection.active.line).text,
            lineNumber: editor.selection.active.line + 1,
            fileText: document.getText(),
            isScratch: false,
            fileName,
        });
        if (!target?.code.trim()) {
            void vscode.window.showInformationMessage('Nothing to run on this line.');
            return;
        }
        const sourceLine =
            target.mode === 'selection'
                ? editor.selection.start.line + 1
                : editor.selection.active.line + 1;
        await this.run({
            code: target.code,
            mode: 'statements',
            label: target.label,
            key: document.uri.toString(),
            sourceLine,
            contextSource: isScratch ? undefined : document.getText(),
        });
    }

    /**
     * The Run buttons in the status bar and editor toolbar: runs the active PHP
     * file, or else what the results panel's Run button would.
     */
    async runScratch(): Promise<void> {
        const active = vscode.window.activeTextEditor;
        if (active?.document.languageId === 'php') return this.runEditor(active, 'file');
        return this.runFromPanel();
    }

    /**
     * The results panel's Run button, matching its tooltip: a run that did not
     * come from a scratch file runs again; otherwise the scratch file last
     * worked on runs. It never runs whichever PHP editor happens to be active,
     * which in the bottom panel layout would be any file.
     */
    async runFromPanel(): Promise<void> {
        const record = this.displayed?.record;
        if (record?.code && !this.isScratchKey(record.key)) return this.rerunDisplayed();
        const uri = this.lastScratch ?? (record?.key ? vscode.Uri.parse(record.key) : undefined);
        if (!uri) return this.openTinkerWindow();
        const visible = vscode.window.visibleTextEditors.find(
            (editor) => editor.document.uri.toString() === uri.toString(),
        );
        const editor = visible ?? (await this.scratch?.open(uri));
        if (editor) await this.runEditor(editor, 'file');
    }

    private isScratchKey(key: string): boolean {
        try {
            return this.scratch?.isScratch(vscode.Uri.parse(key)) ?? false;
        } catch {
            return false;
        }
    }

    async runClipboard(): Promise<void> {
        const code = await vscode.env.clipboard.readText();
        if (!code.trim()) {
            void vscode.window.showInformationMessage('The clipboard is empty.');
            return;
        }
        await this.run({
            code,
            mode: 'statements',
            label: 'Clipboard',
            key: '',
            sourceLine: 1,
            // The target the status bar shows, which may be the scratch file's own.
            target: this.currentTarget(),
        });
    }

    /**
     * OpenTinker runs in one folder's app. Code from another folder of a
     * multi-root workspace would run there too, so say so first.
     */
    private async confirmFolder(uri: vscode.Uri): Promise<boolean> {
        if (!this.folder || uri.scheme !== 'file') return true;
        const relative = path.relative(this.folder.uri.fsPath, uri.fsPath);
        if (!relative.startsWith('..') && !path.isAbsolute(relative)) return true;
        const choice = await vscode.window.showWarningMessage(
            `${path.basename(uri.fsPath)} is outside ${this.folder.name}, the project OpenTinker runs code in.`,
            { modal: true, detail: `It will run in ${this.folder.name}'s app, not its own.` },
            'Run anyway',
        );
        return choice === 'Run anyway';
    }

    async runCallable(target: CallableTarget): Promise<void> {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(target.key));
        if (document.isDirty) {
            const choice = await vscode.window.showWarningMessage(
                'Save the file first: the app loads the saved version of this class.',
                'Save and run',
            );
            if (choice !== 'Save and run' || !(await document.save())) return;
        }
        if (!(await this.confirmFolder(document.uri))) return;
        await this.run({
            code: callableCode(target),
            mode: 'file',
            label: target.label,
            key: target.key,
            sourceLine: target.line,
            // The guard sees only the generated wrapper, not what the method does.
            effects: [`call ${target.label.replace(/^Run\s+/i, '')} in your application`],
        });
    }

    async rerunDisplayed(): Promise<void> {
        await this.rerun(this.displayed?.record);
    }

    /** Runs a recorded run's code again, exactly as it was. */
    async rerun(
        record: RunRecord | undefined,
        options: Pick<RunRequest, 'rollback' | 'fake'> = {},
    ): Promise<void> {
        if (!record?.code) return;
        let saved = this.targets.get(record.targetId);
        if (!saved && this.targets.all().length) {
            // The target it ran on is gone (or was never recorded): ask rather
            // than fall back to whatever is active, which could be production.
            saved = await this.pickTarget({
                title: `"${record.target}" is no longer saved. Where should this run?`,
            });
            if (!saved) return;
        }
        await this.run({
            code: record.code,
            mode: record.mode,
            label: record.label,
            key: record.key,
            sourceLine: record.sourceLine,
            imports: record.imports ?? [],
            target: saved,
            ...options,
        });
    }

    // ---- Scratch files, snippets, models --------------------------------

    /** Opens the Tinker window: latest scratch file on the left, results on the right. */
    async openTinkerWindow(): Promise<void> {
        if (!this.requireFolder()) return;
        const [latest] = (await this.scratch?.list()) ?? [];
        const uri = latest ?? (await this.scratch?.create());
        if (!uri) return;
        const editor = await this.scratch?.open(uri, vscode.ViewColumn.One);
        this.results.show(true);
        if (editor) {
            await vscode.window.showTextDocument(editor.document, {
                viewColumn: editor.viewColumn,
                preserveFocus: false,
            });
            this.showStoredRun(uri.toString());
        }
    }

    async newScratch(content?: string, prefix?: string): Promise<vscode.Uri | undefined> {
        if (!this.requireFolder() || !this.scratch) return undefined;
        const uri = await this.scratch.create(content, prefix);
        // A new file never inherits the target of a deleted file with its name.
        await this.targets.forgetFiles([uri.toString()]);
        const editor = await this.scratch.open(uri, vscode.ViewColumn.One);
        const end = editor.document.lineAt(editor.document.lineCount - 1).range.end;
        editor.selection = new vscode.Selection(end, end);
        this.results.show(true);
        this.sidebar.refresh();
        void this.checkIntelephense();
        return uri;
    }

    async openScratch(uri?: vscode.Uri): Promise<void> {
        if (!this.scratch) return;
        if (!uri) {
            const files = await this.scratch.list();
            if (!files.length) {
                await this.newScratch();
                return;
            }
            const picked = await vscode.window.showQuickPick(
                files.map((file) => ({
                    label: path.basename(file.fsPath),
                    description: this.targets.fileOverride(file.toString())?.name,
                    uri: file,
                })),
                { placeHolder: 'Open a scratch file' },
            );
            if (!picked) return;
            uri = picked.uri;
        }
        await this.scratch.open(uri, vscode.ViewColumn.One);
    }

    /** The sidebar's Run button on a scratch file. */
    async runScratchFile(uri: vscode.Uri): Promise<void> {
        const editor = await this.scratch?.open(uri, vscode.ViewColumn.One);
        if (editor) await this.runEditor(editor, 'file');
    }

    async deleteScratch(uri: vscode.Uri): Promise<void> {
        if (!this.scratch?.isScratch(uri)) return;
        const name = path.basename(uri.fsPath);
        const choice = await vscode.window.showWarningMessage(
            `Delete ${name}?`,
            { modal: true, detail: 'You can restore it from the trash.' },
            'Move to Trash',
        );
        if (choice !== 'Move to Trash') return;
        await vscode.workspace.fs.delete(uri, { useTrash: true });
        const key = uri.toString();
        await this.targets.forgetFiles([key]);
        if (this.lastScratch?.toString() === key) this.lastScratch = undefined;
        const tabs = vscode.window.tabGroups.all
            .flatMap((group) => group.tabs)
            .filter(
                (tab) =>
                    tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === key,
            );
        await vscode.window.tabGroups.close(tabs);
        this.refreshUi();
    }

    async tinkerModel(className: string): Promise<void> {
        if (!/^[A-Za-z_][\w\\]*$/.test(className)) return;
        const short = className.split('\\').at(-1) ?? className;
        const content = `<?php\n\nuse ${className};\n\n${short}::query()->latest()->first();\n`;
        const uri = await this.newScratch(content, short.toLowerCase());
        const editor = vscode.window.visibleTextEditors.find(
            (item) => item.document.uri.toString() === uri?.toString(),
        );
        if (editor) await this.runEditor(editor, 'file');
    }

    async saveSnippet(): Promise<void> {
        if (!this.snippets) return;
        const editor = vscode.window.activeTextEditor;
        const selected =
            editor?.document.languageId === 'php' && !editor.selection.isEmpty
                ? editor.document.getText(editor.selection)
                : undefined;
        const code =
            selected ||
            (editor && this.scratch?.isScratch(editor.document.uri)
                ? editor.document.getText()
                : '') ||
            this.displayed?.record.code ||
            '';
        if (!code.trim()) {
            void vscode.window.showInformationMessage(
                'Select or run some PHP first, then save it as a snippet.',
            );
            return;
        }
        const name = await vscode.window.showInputBox({
            title: 'Save snippet (1/2): name',
            prompt: 'Snippets are saved in .tinker/snippets so your team can share them.',
            value: this.displayed?.record.label.replace(/\.php$/, '') ?? '',
            validateInput: (value) => (value.trim() ? undefined : 'Enter a name'),
        });
        if (!name) return;
        const description = await vscode.window.showInputBox({
            title: 'Save snippet (2/2): description',
            prompt: 'Optional. Use {{name}}, {{id:number}}, {{flag:bool}} or {{data:json}} in the code for inputs.',
        });
        if (description === undefined) return;
        const snippet = await this.snippets.save(name, code, description);
        this.sidebar.refresh();
        if (snippet.file)
            await vscode.window.showTextDocument(vscode.Uri.file(snippet.file), {
                viewColumn: vscode.ViewColumn.One,
            });
    }

    async runSnippet(provided?: Snippet): Promise<void> {
        const snippet = provided ?? (await this.pickSnippet('Run snippet'));
        if (!snippet) return;
        const fresh =
            (await this.snippets?.list())?.find((item) => item.id === snippet.id) ?? snippet;
        const values = await collectSnippetParameters(fresh, this.currentTarget()?.name);
        if (!values) return;
        try {
            await this.run({
                code: renderSnippet(fresh, values),
                mode: 'statements',
                label: fresh.name,
                key: '',
                sourceLine: 1,
                target: this.currentTarget(),
            });
        } catch (error) {
            this.showError(error);
        }
    }

    async openSnippet(provided?: Snippet): Promise<void> {
        const snippet = provided ?? (await this.pickSnippet('Edit snippet'));
        if (snippet?.file)
            await vscode.window.showTextDocument(vscode.Uri.file(snippet.file), {
                viewColumn: vscode.ViewColumn.One,
            });
    }

    async generateModelHints(): Promise<void> {
        const target = await this.targetOrAsk();
        if (!target || !this.scratch) return;
        await vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: 'OpenTinker: reading your models',
            },
            async () => {
                try {
                    const session = await this.controller.currentSessionFor(target);
                    const hints = await session.modelHints();
                    if (!hints.count) {
                        void vscode.window.showWarningMessage(
                            `No Eloquent models found in app/Models.${hints.skipped.length ? ' ' + hints.skipped[0] : ''}`,
                        );
                        return;
                    }
                    await this.scratch?.ensureDirectory();
                    const file = path.join(this.scratch?.directory ?? '', '_ide_helper_models.php');
                    await writeFile(file, hints.php, 'utf8');
                    void vscode.window.showInformationMessage(
                        `Model hints written for ${hints.count} models. $user-> now completes real columns in scratch files.`,
                    );
                    void this.checkIntelephense(true);
                } catch (error) {
                    this.showError(error);
                }
            },
        );
    }

    // ---- Targets ---------------------------------------------------------

    currentTarget(): Target | undefined {
        const editor = vscode.window.activeTextEditor;
        const key =
            editor && this.scratch?.isScratch(editor.document.uri)
                ? editor.document.uri.toString()
                : undefined;
        return this.targets.forFile(key);
    }

    /** The first-run path: detect, pick the obvious target silently, or ask. */
    async ensureTarget(): Promise<Target | undefined> {
        if (!this.requireFolder()) return undefined;
        this.detecting ??= this.detectAndChoose().finally(() => {
            this.detecting = undefined;
        });
        return this.detecting;
    }

    private async detectAndChoose(): Promise<Target | undefined> {
        const candidates = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: 'OpenTinker: finding your app' },
            () => detectTargets(this.workspacePath),
        );
        const obvious = obviousChoice(candidates);
        if (obvious) {
            // Said in the panel, next to the results: a notification would cover them.
            this.targetNote = {
                id: 'target',
                text: `Found your app. Code runs ${obvious.target.kind === 'compose' ? `in the Docker Compose service ${obvious.target.service}` : 'with PHP on this machine'}.`,
                action: 'Change target',
            };
            await this.adopt(obvious.target);
            return obvious.target;
        }
        if (candidates.length)
            return this.pickTarget({
                detected: candidates,
                title: 'Where should OpenTinker run code?',
            });
        void vscode.window.showInformationMessage(
            'OpenTinker could not find your app automatically. Tell it where the app runs.',
        );
        await this.editTarget();
        return undefined;
    }

    /** Gives a scratch file its own target; other files run on the workspace default. */
    async selectTargetForFile(uri?: vscode.Uri): Promise<void> {
        const active = vscode.window.activeTextEditor?.document.uri;
        const file = uri ?? (active && this.scratch?.isScratch(active) ? active : this.lastScratch);
        if (!file || !this.scratch?.isScratch(file)) {
            void vscode.window.showInformationMessage(
                'Open a scratch file to give it its own target.',
            );
            return;
        }
        await this.selectTarget(file);
    }

    async selectTarget(forFile?: vscode.Uri): Promise<void> {
        if (!this.requireFolder()) return;
        this.targetNote = undefined;
        await this.pickTarget({
            forFile,
            title: forFile
                ? `Where should ${path.basename(forFile.fsPath)} run?`
                : 'Where should OpenTinker run code?',
        });
    }

    private async pickTarget(options: {
        forFile?: vscode.Uri;
        detected?: DetectedTarget[];
        title: string;
    }): Promise<Target | undefined> {
        type Item = vscode.QuickPickItem & {
            target?: Target;
            detected?: DetectedTarget;
            action?: 'new' | 'default' | 'detect';
        };
        const picker = vscode.window.createQuickPick<Item>();
        picker.title = options.title;
        picker.placeholder = 'Pick a target, or add a new one';
        picker.matchOnDescription = true;
        const edit: vscode.QuickInputButton = {
            iconPath: new vscode.ThemeIcon('gear'),
            tooltip: 'Edit target',
        };
        const current = options.forFile
            ? this.targets.fileOverride(options.forFile.toString())
            : this.targets.active();
        let detected = options.detected;
        let settled = false;

        const render = (): void => {
            const saved = this.targets.all();
            const items: Item[] = saved.map((target) => ({
                label: `${target.id === current?.id ? '$(check) ' : ''}${target.name}`,
                description: `${targetSummary(target)}${target.kind === 'local' ? '' : ' · ' + target.workingDir}`,
                detail: isGuarded(target, this.controller.environment(target))
                    ? '$(warning) production'
                    : undefined,
                target,
                buttons: [edit],
            }));
            const fresh = (detected ?? []).filter(
                (candidate) => !saved.some((target) => sameRuntime(target, candidate.target)),
            );
            if (fresh.length) {
                items.push({
                    label: 'Found in this project',
                    kind: vscode.QuickPickItemKind.Separator,
                });
                for (const candidate of fresh) {
                    items.push({
                        label: `$(search) ${candidate.target.name}`,
                        description: `${targetSummary(candidate.target)}${candidate.running ? '' : ' · stopped'}`,
                        detail: candidate.reason,
                        detected: candidate,
                    });
                }
            }
            items.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
            if (!detected)
                items.push({
                    label: '$(search) Look for targets in this project',
                    action: 'detect',
                });
            items.push({
                label: '$(add) New target…',
                description: 'Docker, local PHP or SSH',
                action: 'new',
            });
            if (options.forFile && this.targets.fileOverride(options.forFile.toString())) {
                items.push({ label: '$(discard) Use the workspace default', action: 'default' });
            }
            picker.items = items;
        };

        render();
        if (!detected) {
            picker.busy = true;
            void detectTargets(this.workspacePath)
                .then((found) => {
                    detected = found;
                    picker.busy = false;
                    if (!settled) render();
                })
                .catch(() => {
                    picker.busy = false;
                });
        }

        return new Promise((resolve) => {
            const done = (target: Target | undefined): void => {
                if (settled) return;
                settled = true;
                resolve(target);
                picker.hide();
            };
            picker.onDidTriggerItemButton(({ item }) => {
                if (item.target) {
                    done(undefined);
                    void this.editTarget(item.target);
                }
            });
            const accept = async (): Promise<void> => {
                const [item] = picker.selectedItems;
                if (!item) return;
                if (item.action === 'new') {
                    done(undefined);
                    await this.editTarget();
                    return;
                }
                if (item.action === 'detect') {
                    picker.busy = true;
                    detected = await detectTargets(this.workspacePath);
                    picker.busy = false;
                    render();
                    return;
                }
                if (item.action === 'default' && options.forFile) {
                    await this.targets.setForFile(options.forFile.toString(), undefined);
                    done(this.targets.active());
                    return;
                }
                const target = item.target ?? item.detected?.target;
                if (!target) return;
                if (item.detected) await this.targets.save(target);
                if (options.forFile)
                    await this.targets.setForFile(options.forFile.toString(), target.id);
                else await this.targets.setActive(target.id);
                done(target);
            };
            picker.onDidAccept(() => {
                void accept().catch((error: unknown) => {
                    done(undefined);
                    this.showError(error);
                });
            });
            picker.onDidHide(() => {
                done(undefined);
                picker.dispose();
            });
            picker.show();
        });
    }

    async editTarget(existing?: Target): Promise<void> {
        if (!this.requireFolder()) return;
        const [services, containers, endpoints] = await Promise.all([
            listComposeServiceNames(this.workspacePath),
            listRunningContainers(),
            listImportedSshEndpoints().catch(() => undefined),
        ]);
        openTargetForm({
            existing,
            draft: existing
                ? undefined
                : {
                      kind: hasComposeFile(this.workspacePath)
                          ? 'compose'
                          : !existsSync(path.join(this.workspacePath, 'vendor')) &&
                              containers.length
                            ? 'docker'
                            : 'local',
                  },
            composeFile: hasComposeFile(this.workspacePath),
            services,
            containers,
            endpoints: endpoints ?? [],
            defaultWorkingDir: settings.defaultWorkingDir(),
            test: (target) => this.testTarget(target),
            save: async (target, use) => {
                await this.targets.save(target);
                this.controller.invalidate(target.id);
                if (use || !this.targets.active()) await this.targets.setActive(target.id);
                void vscode.window.setStatusBarMessage(
                    `OpenTinker: saved target ${target.name}`,
                    3000,
                );
            },
            remove: async (target) => {
                this.controller.invalidate(target.id);
                await this.targets.remove(target.id);
            },
        });
    }

    private async adopt(target: Target): Promise<void> {
        await this.targets.save(target);
        await this.targets.setActive(target.id);
    }

    private async targetOrAsk(): Promise<Target | undefined> {
        return this.currentTarget() ?? (await this.ensureTarget());
    }

    /** Starts a throwaway worker to prove a target works, and explains failures. */
    async testTarget(target: Target): Promise<{ ok: boolean; text: string }> {
        const session = new TinkerSession(await this.transportFor(target), {
            onFrame: () => undefined,
            onStatus: () => undefined,
        });
        const started = Date.now();
        try {
            await this.validateTarget(target);
            await session.ensureStarted();
            const info = session.readyInfo;
            if (!info) throw new Error('The worker did not report its environment.');
            const lines = [
                `Connected in ${((Date.now() - started) / 1000).toFixed(1)} s`,
                `PHP ${info.php} · ${info.laravel ? `Laravel ${info.laravel}` : info.framework} · PsySH ${info.psysh ?? '?'}`,
                `APP_ENV: ${info.env}${isProduction(info.env) ? '  ⚠ production' : ''}`,
                `Project: ${info.basePath}`,
                info.capabilities?.fork
                    ? 'Fresh sessions: fast (each run forks from the booted app)'
                    : 'Fresh sessions: restart PHP each run (pcntl is not available)',
                info.capabilities?.database
                    ? 'Database: available (rollback supported)'
                    : 'Database: not configured',
            ];
            return { ok: true, text: `✓ ${lines.join('\n')}` };
        } catch (error) {
            return { ok: false, text: `✗ ${explain(error, target)}` };
        } finally {
            session.dispose();
        }
    }

    // ---- Checks ------------------------------------------------------------

    async doctor(): Promise<void> {
        const report: string[] = ['OpenTinker setup check', ''];
        const problems: string[] = [];
        const add = (ok: boolean, text: string): void => {
            report.push(`${ok ? '✓' : '✗'} ${text}`);
            if (!ok) problems.push(text);
        };

        add(
            vscode.workspace.isTrusted,
            vscode.workspace.isTrusted
                ? 'Workspace is trusted'
                : 'Workspace is not trusted, so code cannot run',
        );
        const target = await this.targetOrAsk();
        add(
            !!target,
            target ? `Target: ${target.name} (${targetSummary(target)})` : 'No target selected',
        );
        if (target) {
            const result = await this.testTarget(target);
            report.push(...result.text.split('\n').map((line) => `  ${line}`));
            if (!result.ok) problems.push(`Could not start ${target.name}`);
        }

        for (const [id, why] of Object.entries(KEYMAP_CONFLICTS)) {
            if (vscode.extensions.getExtension(id)) {
                add(false, `${why} Add a user keybinding so Cmd/Ctrl+Enter runs scratch files.`);
            }
        }
        if (vscode.extensions.getExtension('xdebug.php-debug')) {
            report.push(
                'ℹ The Xdebug "Run PHP File" button runs host PHP without your app. In scratch files, use OpenTinker’s ▶ button or Cmd/Ctrl+Enter.',
            );
        }
        const excluded = this.intelephenseExcludes();
        add(
            !excluded,
            excluded
                ? `Intelephense excludes ${excluded}, so scratch files get no completion`
                : 'Intelephense indexes scratch files',
        );

        this.output.appendLine(report.join('\n'));
        this.output.appendLine('');
        this.output.show(true);

        const actions = problems.some((problem) => problem.includes('keybinding'))
            ? ['Copy keybinding']
            : [];
        const choice = await (problems.length
            ? vscode.window.showWarningMessage(
                  `OpenTinker: ${problems.length} ${problems.length === 1 ? 'thing needs' : 'things need'} attention. Details are in the output.`,
                  ...actions,
              )
            : vscode.window.showInformationMessage('OpenTinker: everything looks good.'));
        if (choice === 'Copy keybinding') {
            await vscode.env.clipboard.writeText(
                JSON.stringify(
                    {
                        key: process.platform === 'darwin' ? 'cmd+enter' : 'ctrl+enter',
                        command: 'opentinker.run',
                        when: 'editorTextFocus && opentinker.isScratch',
                    },
                    null,
                    4,
                ),
            );
            await vscode.commands.executeCommand('workbench.action.openGlobalKeybindingsFile');
            void vscode.window.showInformationMessage(
                'Paste the copied keybinding into the list in keybindings.json.',
            );
        }
    }

    private intelephenseExcludes(): string | undefined {
        const excludes =
            vscode.workspace.getConfiguration('intelephense').get<string[]>('files.exclude') ?? [];
        const dir = settings.scratchDir();
        return excludes.find(
            (pattern) => pattern.includes(dir) || pattern === '**/.*/**' || pattern === '**/.*',
        );
    }

    private async checkIntelephense(force = false): Promise<void> {
        const key = 'opentinker.intelephenseChecked';
        if (!force && this.context.workspaceState.get<boolean>(key)) return;
        await this.context.workspaceState.update(key, true);
        const excluded = this.intelephenseExcludes();
        if (!excluded) return;
        const choice = await vscode.window.showWarningMessage(
            `Intelephense excludes "${excluded}", so scratch files won't get completion.`,
            'Open settings',
        );
        if (choice)
            await vscode.commands.executeCommand(
                'workbench.action.openSettings',
                'intelephense.files.exclude',
            );
    }

    // ---- Log tail ------------------------------------------------------------

    async showLogs(): Promise<void> {
        const chosen = await this.targetOrAsk();
        if (!chosen) return;
        const targetId = chosen.id;
        let failures = 0;
        const read = async (start: boolean): Promise<boolean> => {
            // Look the target up each time: it may have been edited or removed.
            const target = this.targets.get(targetId);
            if (!target) {
                this.logOutput.replace('That target was removed. Stopped following the log.');
                return false;
            }
            if (this.controller.state !== 'idle') return true;
            // Only the first read may start a worker. Later ones wait for one
            // that is up, so a stopped or unreachable target is not retried.
            const session = start
                ? await this.controller.sessionFor(target)
                : this.controller.readySession(targetId);
            if (!session) return true;
            const frame = await session.readLog();
            this.logOutput.replace(
                `${target.name} · ${frame.path || 'No log file found'}\n\n${frame.lines || 'The log is empty.'}`,
            );
            return true;
        };
        const poll = async (start: boolean): Promise<void> => {
            let again = true;
            try {
                again = await read(start);
                failures = 0;
            } catch (error) {
                failures++;
                again = failures < 3;
                this.logOutput.replace(
                    `Could not read the log: ${error instanceof Error ? error.message : String(error)}${again ? '' : '\n\nStopped following the log. Run "OpenTinker: Follow Laravel Log" to try again.'}`,
                );
            }
            // One read at a time: the next is scheduled only when this one is done.
            if (again && !this.disposed && this.logTimer === timer)
                this.logTimer = timer = setTimeout(() => void poll(false), 3000);
        };
        if (this.logTimer) clearTimeout(this.logTimer);
        let timer: NodeJS.Timeout | undefined = (this.logTimer = setTimeout(() => undefined, 0));
        this.logOutput.show(true);
        await poll(true);
    }

    stopLogs(): void {
        if (this.logTimer) clearTimeout(this.logTimer);
        this.logTimer = undefined;
        this.logOutput.appendLine('\nStopped following the log.');
    }

    // ---- History -------------------------------------------------------------

    async openRecent(record?: RunRecord): Promise<void> {
        if (!record) return;
        if (record.key.startsWith('file:')) {
            try {
                await vscode.window.showTextDocument(vscode.Uri.parse(record.key), {
                    viewColumn: vscode.ViewColumn.One,
                    preview: false,
                });
            } catch {
                await vscode.window.showTextDocument(
                    await vscode.workspace.openTextDocument({
                        language: 'php',
                        content: record.code,
                    }),
                );
            }
        }
        const stored = this.store.get(record.id);
        if (stored) this.display(stored.record, stored.frames, {}, true);
        this.results.show(true);
    }

    searchHistory(): void {
        const picker = vscode.window.createQuickPick<
            vscode.QuickPickItem & { record: RunRecord }
        >();
        picker.title = 'OpenTinker: search run history';
        picker.placeholder = 'Search code, file, target or environment';
        const update = (query: string): void => {
            picker.items = this.store.recentRuns(query).map((record) => ({
                label: `${record.ok ? '$(pass)' : '$(error)'} ${record.label}`,
                description: `${new Date(record.at).toLocaleString()} · ${record.environment}`,
                detail: `${record.target} · ${record.code.replaceAll('\n', ' ').slice(0, 140)}`,
                alwaysShow: true,
                record,
            }));
        };
        update('');
        picker.onDidChangeValue(update);
        picker.onDidAccept(() => {
            const record = picker.selectedItems[0]?.record;
            picker.hide();
            if (record) void this.openRecent(record);
        });
        picker.onDidHide(() => picker.dispose());
        picker.show();
    }

    async clearHistory(): Promise<void> {
        const choice = await vscode.window.showWarningMessage(
            'Clear OpenTinker run history for this workspace?',
            { modal: true },
            'Clear history',
        );
        if (choice !== 'Clear history') return;
        await this.store.clear();
        this.sidebar.refresh();
    }

    // ---- Run options ---------------------------------------------------------

    /** One place for all three switches, opened from the status bar and CodeLens. */
    async pickRunOptions(): Promise<void> {
        const now = this.runSettings();
        const items: Array<vscode.QuickPickItem & { option: keyof RunOptionValues }> = [
            {
                option: 'sessionMode',
                label: '$(history) Keep variables',
                description: 'between runs, like a REPL',
                detail: 'Otherwise every run starts from a freshly booted app.',
                picked: now.sessionMode === 'keep',
            },
            {
                option: 'rollback',
                label: '$(shield) Roll back the database',
                description: 'after each run',
                detail: 'See which rows would change without saving them.',
                picked: now.rollback,
            },
            {
                option: 'fake',
                label: '$(debug-disconnect) Fake side effects',
                description: 'mail, notifications, jobs and Laravel HTTP calls',
                detail: 'See what would be sent without sending it.',
                picked: now.fake,
            },
        ];
        const picked = await vscode.window.showQuickPick(items, {
            canPickMany: true,
            title: 'How should OpenTinker run code?',
            placeHolder: 'Tick the options you want, then press Enter',
        });
        if (!picked) return;
        const on = (option: keyof RunOptionValues): boolean =>
            picked.some((item) => item.option === option);
        await this.setRunOptions({
            sessionMode: on('sessionMode') ? 'keep' : 'fresh',
            rollback: on('rollback'),
            fake: on('fake'),
        });
    }

    async toggleSessionMode(): Promise<void> {
        const next = this.runSettings().sessionMode === 'fresh' ? 'keep' : 'fresh';
        await this.setRunOptions(
            { sessionMode: next },
            next === 'fresh' ? 'each run starts fresh' : 'variables now carry over between runs',
        );
    }

    async toggleRollback(): Promise<void> {
        const next = !this.runSettings().rollback;
        await this.setRunOptions(
            { rollback: next },
            next ? 'database changes will be rolled back' : 'database changes will be kept',
        );
    }

    async toggleFakes(): Promise<void> {
        const next = !this.runSettings().fake;
        await this.setRunOptions(
            { fake: next },
            next
                ? 'mail, notifications, jobs and HTTP calls will be faked'
                : 'side effects will be real',
        );
    }

    private async setRunOptions(change: Partial<RunOptionValues>, message = ''): Promise<void> {
        await this.runOptions.set(change);
        this.refreshUi();
        if (message) void vscode.window.setStatusBarMessage(`OpenTinker: ${message}`, 3000);
    }

    /** Boots the app again. */
    async restartSession(): Promise<void> {
        await this.controller.restartSession(this.sessionTarget());
        this.forgetScope('Session restarted. Run some code to see its variables.');
        void vscode.window.setStatusBarMessage('OpenTinker: session restarted', 3000);
    }

    /** Empties the kept session, without booting the app again if possible. */
    async clearVariables(): Promise<void> {
        await this.controller.clearVariables(this.sessionTarget());
        this.forgetScope('Variables cleared. Run some code to see new ones.');
    }

    private sessionTarget(): Target | undefined {
        return this.targets.get(this.displayed?.record.targetId) ?? this.currentTarget();
    }

    private forgetScope(note: string): void {
        this.scope = null;
        this.scopeNote = note;
        this.results.post({ kind: 'scope', scope: null, note });
    }

    clearResults(): void {
        if (this.controller.state !== 'idle') return;
        this.displayed = undefined;
        this.results.post({ kind: 'clear' });
    }

    // ---- Internals -------------------------------------------------------------

    private wireController(): void {
        const { controller } = this;
        this.disposables.push(
            controller.onDidChangeState.event((state) => {
                void vscode.commands.executeCommand(
                    'setContext',
                    'opentinker.running',
                    state !== 'idle',
                );
                this.refreshUi();
            }),
            controller.onDidStartRun.event((run) => {
                this.display(run.record, [], {}, false);
                this.inline.begin(run.record.key);
            }),
            controller.onDidReceiveFrame.event(({ run, frame }) => {
                if (this.displayed?.record.id === run.record.id) {
                    this.displayed.frames = run.frames;
                    this.results.post({ kind: 'frame', frame });
                }
                this.inline.add(run.record.key, run.record.sourceLine, frame);
            }),
            controller.onDidReceiveScope.event(({ scope }) => {
                this.scope = scope;
                this.scopeNote = '';
                this.results.post({ kind: 'scope', scope });
            }),
            controller.onDidFinishRun.event((finished) => {
                if (this.isScratchKey(finished.record.key)) void this.askAboutGitignore();
                this.showNextNote();
                if (this.displayed?.record.id === finished.record.id) {
                    this.displayed = {
                        record: finished.record,
                        frames: finished.frames,
                        changes: finished.changes,
                        finished: true,
                    };
                    this.results.post({
                        kind: 'finish',
                        result: finished.result,
                        changes: finished.changes,
                    });
                }
                void this.store
                    .add(finished.record, finished.frames)
                    .catch((error: unknown) =>
                        this.output.appendLine(`History save failed: ${String(error)}`),
                    )
                    .finally(() => this.sidebar.refresh());
            }),
            controller.onDidChangeSession.event(({ target, status }) => {
                if (status === 'starting') this.booting.add(target.id);
                else this.booting.delete(target.id);
                this.refreshUi();
            }),
        );
    }

    private display(
        record: RunRecord,
        frames: RunFrame[],
        changes: Record<number, StatementChange>,
        finished: boolean,
    ): void {
        this.displayed = { record, frames, changes, finished };
        this.results.setTitle(record.label);
        if (finished)
            this.results.post({ kind: 'render', run: this.runView(record), frames, changes });
        else this.results.post({ kind: 'begin', run: this.runView(record) });
    }

    private showStoredRun(key: string): void {
        if (this.controller.state !== 'idle' || this.displayed?.record.key === key) return;
        const stored = this.store.latestForFile(key);
        if (stored) this.display(stored.record, stored.frames, {}, true);
    }

    private runView(record: RunRecord): RunView {
        return {
            id: record.id,
            label: record.label,
            code: record.code,
            imports: record.imports ?? [],
            sourceLine: record.sourceLine,
            hasSource: record.key.startsWith('file:') || record.key.startsWith('untitled:'),
            scratch: this.isScratchKey(record.key),
            target: record.target,
            targetName: this.targets.get(record.targetId)?.name ?? record.target,
            environment: record.environment,
            sessionMode: record.sessionMode ?? 'keep',
            rollback: record.rollback ?? false,
            fake: record.fake ?? false,
            reloaded: record.reloaded ?? [],
            at: record.at,
        };
    }

    /** After the first scratch run, so the question does not come before the first result. */
    private async askAboutGitignore(): Promise<void> {
        if (this.gitignoreNote || this.context.workspaceState.get<boolean>(GITIGNORE_DECLINED))
            return;
        const question = await this.scratch?.gitignoreQuestion();
        if (!question) return;
        this.gitignoreNote = { id: 'gitignore', text: question, action: 'Update .gitignore' };
        this.refreshUi();
    }

    /** "Found your app" is news for one run; then the next note can take its place. */
    private showNextNote(): void {
        if (this.targetNoteSeen) this.targetNote = undefined;
        this.targetNoteSeen = !!this.targetNote;
        this.refreshUi();
    }

    private async answerNote(id: PanelNote['id'], accept: boolean): Promise<void> {
        if (id === 'target') {
            this.targetNote = undefined;
            this.refreshUi();
            if (accept) await this.selectTarget();
            return;
        }
        this.gitignoreNote = undefined;
        this.refreshUi();
        if (accept) await this.scratch?.updateGitignore();
        else await this.context.workspaceState.update(GITIGNORE_DECLINED, true);
    }

    /** The target the panel's Run button will use (see runFromPanel). */
    private panelTarget(): Target | undefined {
        const record = this.displayed?.record;
        if (record?.code && !this.isScratchKey(record.key))
            return this.targets.get(record.targetId) ?? this.currentTarget();
        const uri = this.lastScratch ?? (record?.key ? vscode.Uri.parse(record.key) : undefined);
        return uri ? this.targets.forFile(uri.toString()) : this.currentTarget();
    }

    private panelContext(): PanelContext {
        // The header must describe where Run goes next, not where the shown run went.
        const target = this.panelTarget();
        const run = this.runSettings();
        return {
            targetName: target?.name ?? 'No target',
            targetDetail: target ? targetDetail(target, this.workspacePath) : '',
            environment: target ? this.controller.environment(target) : 'unknown',
            sessionMode: run.sessionMode,
            rollback: run.rollback,
            fake: run.fake,
            state: this.controller.state,
            phase: this.controller.phase,
            pending: this.controller.pending?.label,
            fork: this.controller.info(target)?.capabilities?.fork ?? true,
            hasTarget: !!target,
            scratchName: this.lastScratch ? path.basename(this.lastScratch.fsPath) : '',
            note: this.targetNote ?? this.gitignoreNote,
        };
    }

    /** Everything a freshly created results view needs to catch up. */
    private snapshot(): HostMessage[] {
        const messages: HostMessage[] = [{ kind: 'context', context: this.panelContext() }];
        const shown = this.displayed;
        if (shown) {
            if (shown.finished) {
                messages.push({
                    kind: 'render',
                    run: this.runView(shown.record),
                    frames: shown.frames,
                    changes: shown.changes,
                });
            } else {
                messages.push({ kind: 'begin', run: this.runView(shown.record) });
                for (const frame of shown.frames) messages.push({ kind: 'frame', frame });
            }
        }
        messages.push({ kind: 'scope', scope: this.scope, note: this.scopeNote });
        return messages;
    }

    private async handlePanel(message: PanelMessage): Promise<void> {
        switch (message.kind) {
            case 'action':
                switch (message.action) {
                    case 'run':
                        return this.runFromPanel();
                    case 'stop':
                        return this.controller.stop();
                    case 'rerun':
                        return this.rerunDisplayed();
                    case 'runAndKeep': {
                        // What was faked stays faked: only the database part was approved.
                        const record = this.displayed?.record;
                        return this.rerun(record, {
                            rollback: false,
                            ...(record?.fake ? { fake: true } : {}),
                        });
                    }
                    case 'restartSession':
                        return this.restartSession();
                    case 'clearVariables':
                        return this.clearVariables();
                    case 'clear':
                        return this.clearResults();
                    case 'toggleMode':
                        return this.toggleSessionMode();
                    case 'toggleRollback':
                        return this.toggleRollback();
                    case 'toggleFakes':
                        return this.toggleFakes();
                    case 'chooseTarget': {
                        const editor = vscode.window.visibleTextEditors.find((item) =>
                            this.scratch?.isScratch(item.document.uri),
                        );
                        return this.selectTarget(
                            editor && this.targets.fileOverride(editor.document.uri.toString())
                                ? editor.document.uri
                                : undefined,
                        );
                    }
                    case 'refreshScope': {
                        const target = this.sessionTarget();
                        const scope = target
                            ? await this.controller.scope(target).catch(() => undefined)
                            : undefined;
                        if (scope) {
                            this.scope = scope;
                            this.results.post({ kind: 'scope', scope });
                        }
                        return;
                    }
                    case 'newScratch':
                        await this.newScratch();
                        return;
                }
                return;
            case 'note':
                return this.answerNote(message.id, message.accept);
            case 'openLine': {
                const key = this.displayed?.record.key;
                if (!key) return;
                const editor = await vscode.window.showTextDocument(vscode.Uri.parse(key), {
                    viewColumn: vscode.ViewColumn.One,
                });
                reveal(editor, message.line);
                return;
            }
            case 'openFile': {
                const target = this.sessionTarget();
                const local = target
                    ? toLocalPath(target, message.file, this.workspacePath)
                    : undefined;
                if (!local || !existsSync(local)) {
                    void vscode.window.showInformationMessage(
                        `That file is inside the runtime: ${message.file}`,
                    );
                    return;
                }
                const editor = await vscode.window.showTextDocument(vscode.Uri.file(local), {
                    viewColumn: vscode.ViewColumn.One,
                });
                if (message.line) reveal(editor, message.line);
                return;
            }
            case 'copy':
                await vscode.env.clipboard.writeText(message.text);
                void vscode.window.setStatusBarMessage('Copied', 2000);
                return;
            case 'save': {
                const uri = await vscode.window.showSaveDialog({
                    defaultUri: vscode.Uri.joinPath(
                        this.folder?.uri ?? vscode.Uri.file(process.cwd()),
                        message.filename,
                    ),
                });
                if (uri)
                    await vscode.workspace.fs.writeFile(uri, Buffer.from(message.content, 'utf8'));
                return;
            }
            default:
                return;
        }
    }

    private refreshUi(): void {
        const target = this.currentTarget();
        const run = this.runSettings();
        this.statusBar.update({
            target,
            environment: target ? this.controller.environment(target) : '',
            state: this.controller.state,
            confirming: this.controller.phase === 'confirming',
            sessionMode: run.sessionMode,
            rollback: run.rollback,
            fake: run.fake,
            booting: target ? this.booting.has(target.id) : false,
            scratchName: this.activeScratchName(),
        });
        this.results.post({ kind: 'context', context: this.panelContext() });
        this.codeLens.refresh();
        this.banner.refresh();
        this.sidebar.refresh();
    }

    private statusText(): string {
        const { state, phase } = this.controller;
        if (phase === 'confirming') return 'waiting for you';
        if (phase === 'reloading') return 'reloading';
        if (state !== 'idle') return state;
        const target = this.currentTarget();
        if (target && this.booting.has(target.id)) return 'starting';
        return this.controller.info(target) ? 'ready' : '';
    }

    private activeScratchName(): string | undefined {
        const editor = vscode.window.activeTextEditor;
        return editor && this.scratch?.isScratch(editor.document.uri)
            ? path.basename(editor.document.fileName)
            : undefined;
    }

    private onEditorChange(): void {
        const editor = vscode.window.activeTextEditor;
        const isScratch = !!editor && (this.scratch?.isScratch(editor.document.uri) ?? false);
        void vscode.commands.executeCommand('setContext', 'opentinker.isScratch', isScratch);
        if (isScratch && editor) {
            this.lastScratch = editor.document.uri;
            this.showStoredRun(editor.document.uri.toString());
        }
        this.refreshUi();
    }

    private onConfigChange(event: vscode.ConfigurationChangeEvent): void {
        if (!event.affectsConfiguration('opentinker')) return;
        const edited = (Object.keys(RUN_OPTION_SETTINGS) as Array<keyof RunOptionValues>).filter(
            (name) => event.affectsConfiguration(RUN_OPTION_SETTINGS[name]),
        );
        if (edited.length) void this.runOptions.forget(edited).then(() => this.refreshUi());
        if (
            event.affectsConfiguration('opentinker.bootstrap') ||
            event.affectsConfiguration('opentinker.php.binary') ||
            event.affectsConfiguration('opentinker.ssh.phpBinary')
        ) {
            this.controller.invalidateAll();
            this.refreshAgents();
        }
        if (event.affectsConfiguration('opentinker.results.location') && this.displayed)
            this.results.show(true);
        if (event.affectsConfiguration('opentinker.history')) {
            void this.store
                .configure(settings.historyLimit(), settings.persistResults())
                .then(() => this.sidebar.refresh());
        }
        this.refreshUi();
    }

    private async transportFor(target: Target): Promise<Transport> {
        this.workerSource ??= await readFile(
            this.context.asAbsolutePath(path.join('dist', 'worker.php')),
            'utf8',
        );
        const storage = this.context.storageUri ?? this.context.globalStorageUri;
        return createTransport(
            target,
            {
                workspaceFolder: this.workspacePath,
                workingDir: target.kind === 'local' ? this.workspacePath : target.workingDir,
                phpBinary: this.phpBinaryFor(target),
                storageDir: storage.fsPath,
                workerSource: this.workerSource,
                bootstrap: target.bootstrap || settings.bootstrap(),
            },
            target.kind === 'ssh' ? target.source : undefined,
        );
    }

    private phpBinaryFor(target: Target): string {
        if (target.phpBinary) return target.phpBinary;
        if (target.kind === 'ssh') return settings.sshPhpBinary();
        // opentinker.php.binary is a path on this machine; containers get plain php.
        return target.kind === 'local' ? settings.phpBinary() : 'php';
    }

    // ---- AI agents -----------------------------------------------------

    /** Lets an AI agent run code in this app, and copies the setup for it. */
    async connectAgent(): Promise<void> {
        if (!this.requireFolder()) return;
        const target = await this.targetOrAsk();
        if (!target) return;
        const refused = targetRefusal(target);
        if (refused) {
            void vscode.window.showWarningMessage(refused);
            return;
        }
        const picked = await vscode.window.showQuickPick(
            [
                {
                    label: 'Claude Code',
                    description: 'copies a command for your terminal',
                    client: 'claude' as const,
                    next: 'Paste the command in a terminal opened in this project.',
                },
                {
                    label: 'Copilot, Cursor and others',
                    description: 'copies JSON for .mcp.json or your agent’s MCP settings',
                    client: 'json' as const,
                    next: 'Paste the JSON in your agent’s MCP configuration file.',
                },
            ],
            {
                title: `Let an AI agent run code in ${path.basename(this.workspacePath)}?`,
                placeHolder:
                    'Rollback and fakes are always on, and it only works where APP_ENV is local',
            },
        );
        if (!picked) return;
        const server = await this.agents.connect(this.agentProject(target));
        await vscode.env.clipboard.writeText(clientSetup(picked.client, server));
        const choice = await vscode.window.showInformationMessage(
            `Copied. ${picked.next}`,
            'What it can do',
        );
        if (choice)
            await vscode.env.openExternal(
                vscode.Uri.parse('https://github.com/Spicy-Brain/OpenTinker#ai-agents'),
            );
    }

    async disconnectAgents(): Promise<void> {
        if (!this.requireFolder()) return;
        const connected = await this.agents.isConnected(this.workspacePath);
        await this.agents.disconnect(this.workspacePath);
        void vscode.window.showInformationMessage(
            connected
                ? 'Agents can no longer run code in this project.'
                : 'No agent is connected to this project.',
        );
    }

    private agentProject(target: Target): AgentProject {
        return {
            workspace: this.workspacePath,
            target,
            phpBinary: this.phpBinaryFor(target),
            bootstrap: target.bootstrap || settings.bootstrap(),
        };
    }

    /** Keeps connected agents on the target and version in use here. */
    private refreshAgents(): void {
        const target = this.folder && this.targets.active();
        if (!target) return;
        void this.agents
            .refresh(this.agentProject(target))
            .catch((error: unknown) =>
                this.output.appendLine(`could not update agent access: ${String(error)}`),
            );
    }

    private async validateTarget(target: Target): Promise<void> {
        if (target.kind !== 'ssh' || !target.source) return;
        const current = await getImportedSshEndpoint(target.source.id);
        if (!current || !sameSshSource(target.source, current)) {
            throw new Error(
                `The OpenVSDB connection "${target.source.name}" changed or was removed. Edit the target "${target.name}" to confirm its details.`,
            );
        }
    }

    private async confirmProduction(check: ProductionCheck): Promise<ProductionChoice | undefined> {
        const { target, environment } = check;
        const production = isProduction(environment) || isProduction(target.environment);
        const run = production ? 'Run on production' : 'Run';
        const offerRollback = check.canRollBack && !check.rollback;
        const choice = await vscode.window.showWarningMessage(
            production ? 'Run this on PRODUCTION?' : `Run this on ${target.name}?`,
            {
                modal: true,
                detail: productionMessage({
                    ...check,
                    // "Local PHP (local php)" would say the same thing twice.
                    target:
                        target.kind === 'local'
                            ? target.name
                            : `${target.name} (${targetSummary(target)})`,
                    production,
                }),
            },
            // The first button is the default one, so Enter picks the safer run.
            ...(offerRollback ? ['Run with rollback'] : []),
            run,
        );
        if (choice === 'Run with rollback') return 'rollback';
        return choice === run ? 'run' : undefined;
    }

    private async pickSnippet(title: string): Promise<Snippet | undefined> {
        const available = (await this.snippets?.list()) ?? [];
        if (!available.length) {
            void vscode.window.showInformationMessage(
                'No snippets yet. Select some PHP and run "OpenTinker: Save Snippet".',
            );
            return undefined;
        }
        const picked = await vscode.window.showQuickPick(
            available.map((snippet) => ({
                label: snippet.name,
                description: snippet.parameters.length
                    ? `${snippet.parameters.length} inputs`
                    : snippet.description,
                detail: snippet.code
                    .replace(/^<\?php\s*/, '')
                    .replace(/\/\*\*[\s\S]*?\*\/\s*/, '')
                    .replaceAll('\n', ' ')
                    .slice(0, 140),
                snippet,
            })),
            { title, matchOnDetail: true, placeHolder: 'Search snippets' },
        );
        return picked?.snippet;
    }

    private requireFolder(): boolean {
        if (this.folder) return true;
        void vscode.window.showErrorMessage('Open your project folder to use OpenTinker.');
        return false;
    }

    private showStartError(error: unknown, target = this.currentTarget()): void {
        const message = target
            ? explain(error, target)
            : error instanceof Error
              ? error.message
              : String(error);
        this.output.appendLine(`start failed: ${message}`);
        void vscode.window
            .showErrorMessage(`OpenTinker: ${message}`, 'Check setup', 'Change target')
            .then((choice) => {
                if (choice === 'Check setup') void this.doctor();
                if (choice === 'Change target') void this.selectTarget();
            });
    }

    showError(error: unknown): void {
        void vscode.window.showErrorMessage(
            `OpenTinker: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

/**
 * The folder OpenTinker works in. In a multi-root workspace that is the first
 * Laravel app, else the first Composer project, else the first folder.
 */
function projectFolder(
    folders: readonly vscode.WorkspaceFolder[],
): vscode.WorkspaceFolder | undefined {
    const local = folders.filter((folder) => folder.uri.scheme === 'file');
    const has = (folder: vscode.WorkspaceFolder, file: string): boolean =>
        existsSync(path.join(folder.uri.fsPath, file));
    return (
        local.find((folder) => has(folder, 'artisan')) ??
        local.find((folder) => has(folder, 'composer.json')) ??
        folders[0]
    );
}

function reveal(editor: vscode.TextEditor, line: number): void {
    const index = Math.min(Math.max(0, line - 1), editor.document.lineCount - 1);
    editor.selection = new vscode.Selection(index, 0, index, 0);
    editor.revealRange(editor.selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function sameRuntime(a: Target, b: Target): boolean {
    if (a.kind !== b.kind) return false;
    if (a.kind === 'compose' && b.kind === 'compose') return a.service === b.service;
    if (a.kind === 'docker' && b.kind === 'docker') return a.container === b.container;
    if (a.kind === 'ssh' && b.kind === 'ssh')
        return a.host === b.host && a.user === b.user && a.port === b.port;
    return a.kind === 'local';
}
