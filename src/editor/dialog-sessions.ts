import { LatestAdminRequestSender, requestFailureReason } from './admin-requests';
import { applyContextDeclarations, contextTypeStore, inferContextSetsInEditor } from './context-var-typing';
import { EditDialogFooterStatusView, EditDialogPreSaveActionRunner } from './edit-dialog';
import { CodeImportAnalysisTracker, ImportAnalysisPreSaveAction } from './import-analysis';
import { moduleTypeLoader, requestCodeImports, requestModuleTypes } from './module-types';
import { configMonaco } from './monaco';

// Each call site costs a round trip to the TypeScript worker and a changed declaration
// re-validates every open model, so inference waits for a pause in typing.
const CONTEXT_INFERENCE_DELAY_MS = 800;
/** Where Node-RED's `RED.editor.editJavaScript` puts the expanded editor. */
const EXPANDED_EDITOR_CONTAINER_SELECTOR = '#node-input-js';

/** What the session uses of the typescript node whose dialog is open. */
export interface TypeScriptNodeEditDialogNode {
    id: string;
    z?: string;
    libs?: string[];
    noerr?: number;
    dialogSession?: TypeScriptNodeEditDialogSession;
}

/** What the session uses of the code editor `RED.editor.createEditor` returns. */
export interface NodeRedCodeEditor {
    readonly type?: string;
    getValue(): string;
    setValue(value: string, cursorPosition?: number): void;
    getSession(): { on(event: 'change', listener: () => void): void; getAnnotations(): { type: string }[] };
    focus(): void;
    resize(): void;
    destroy(): void;
}

type PossibleEditorTypes = NodeRedCodeEditor | Monaco.editor.ICodeEditor;

/** Node-RED adds its own members, `type` included, to the Monaco editors it creates. */
function isMonacoEditor(editor: PossibleEditorTypes): editor is Monaco.editor.ICodeEditor {
    return !('type' in editor) || editor.type === undefined || editor.type === 'monaco';
}

/** Everything one open edit dialog of a typescript node owns; Node-RED's dialog callbacks delegate to it. */
export class TypeScriptNodeEditDialogSession {
    private readonly footerStatus: EditDialogFooterStatusView;
    private readonly importsTracker: CodeImportAnalysisTracker;
    private readonly importAnalysisPreSaveAction: ImportAnalysisPreSaveAction;
    private preSaveActionRunner: EditDialogPreSaveActionRunner | undefined;
    private contextInference = new AbortController();
    private readonly typingsRequests = new LatestAdminRequestSender();
    private expandedEditorSubscriptions: { dispose(): void }[] = [];

    constructor(
        private readonly node: TypeScriptNodeEditDialogNode,
        readonly editor: NodeRedCodeEditor,
        private readonly tray: JQuery,
    ) {
        this.footerStatus = new EditDialogFooterStatusView(tray);
        this.importsTracker = new CodeImportAnalysisTracker(requestCodeImports, code => this.loadTypings(code));
        this.importAnalysisPreSaveAction = new ImportAnalysisPreSaveAction(this.importsTracker, () => this.editor.getValue());
    }

    /** Registers the typings of the packages `code` imports; rejects when they could not be loaded, so the tracker reports these imports again. */
    private loadTypings(code: string) {
        return this.typingsRequests.send(() => requestModuleTypes(code)).then(
            typings => {
                moduleTypeLoader.register(typings);
                this.footerStatus.clear();
            }, error => {
                console.warn("[TS] Loading the typings of the node's imports failed:", error);
                this.footerStatus.show(`Could not load the typings of the imports (${requestFailureReason(error)}).`);
                throw error;
            });
    }

    /**
     * Starts the dialog's work: waiting for it on Done, the editor's TypeScript configuration, import analysis and context inference.
     * Set `node.dialogSession` first, so that saving or cancelling still closes a session whose `open()` threw.
     */
    open() {
        this.preSaveActionRunner = new EditDialogPreSaveActionRunner(this.tray, [this.importAnalysisPreSaveAction]);
        this.configureEditor(this.editor);
        contextTypeStore.checkpoint();
        this.importsTracker.analyse(this.editor.getValue()).catch(error => console.warn("[TS] Reading the node's imports failed:", error));

        this.editor.getSession().on('change', () => {
            this.scheduleContextInference();
            this.importAnalysisPreSaveAction.codeChanged();
            this.preSaveActionRunner?.withdrawForceSave();
            this.importsTracker.schedule(this.editor.getValue());
        });
        this.scheduleContextInference();
    }

    /** Monaco's TypeScript configuration is global; it is applied again when the code tab is shown. */
    configureCodeEditor() {
        this.configureEditor(this.editor);
    }

    /** Configures the editor `RED.editor.editJavaScript` is about to open, once Node-RED has given it its model. */
    watchExpandedEditor() {
        this.stopWatchingExpandedEditor();
        const monacoEditors = window.monaco?.editor;
        if (!monacoEditors?.onDidCreateEditor) return;
        const creation = monacoEditors.onDidCreateEditor(created => {
            if (!created.getContainerDomNode().closest(EXPANDED_EDITOR_CONTAINER_SELECTOR)) return;
            this.stopWatchingExpandedEditor();
            if (created.getModel()) {
                this.configureEditor(created);
                return;
            }
            const modelChange = created.onDidChangeModel(() => {
                this.stopWatchingExpandedEditor();
                this.configureEditor(created);
            });
            this.expandedEditorSubscriptions = [modelChange];
        });
        this.expandedEditorSubscriptions = [creation];
    }

    stopWatchingExpandedEditor() {
        for (const subscription of this.expandedEditorSubscriptions) subscription.dispose();
        this.expandedEditorSubscriptions = [];
    }

    save() {
        contextTypeStore.commit();

        // Update timestamp to invalidate compilation cache
        $('#node-input-updated').val(Date.now());

        let noerr = 0;
        for (const annotation of this.editor.getSession().getAnnotations()) {
            if (annotation.type === 'error') noerr++;
        }
        $('#node-input-noerr').val(noerr);
        this.node.noerr = noerr;

        const code = this.editor.getValue();
        $('#node-input-code').val(code);
        const imports = this.importsTracker.importsOf(code);
        if (imports) {
            this.node.libs = imports.runtime;
        } else if (!this.importAnalysisPreSaveAction.savesWithoutImports(code)) {
            RED.notify('typescript: the node was saved before its imports were read, so its modules list was not updated.', 'warning');
        }
        this.dispose();
    }

    cancel() {
        contextTypeStore.rollback();
        this.dispose();
    }

    private dispose() {
        this.contextInference.abort();
        this.typingsRequests.abort();
        this.stopWatchingExpandedEditor();
        this.importsTracker.dispose();
        this.preSaveActionRunner?.dispose();
        this.editor.destroy();
        delete this.node.dialogSession;
    }

    private configureEditor(editor: PossibleEditorTypes) {
        if (!isMonacoEditor(editor)) {
            console.warn('[TS] The code editor is not Monaco, so it has no type checking:', editor.type);
            return;
        }
        try {
            configMonaco(editor);
            applyContextDeclarations(this.node);
        } catch (error) {
            console.error('[TS] Monaco configuration error:', error);
        }
    }

    private scheduleContextInference() {
        this.contextInference.abort();
        this.contextInference = new AbortController();
        const { signal } = this.contextInference;
        const timer = setTimeout(() => {
            this.inferContextSets(signal).catch(error => console.warn('[TS] Context type inference failed:', error));
        }, CONTEXT_INFERENCE_DELAY_MS);
        signal.addEventListener('abort', () => clearTimeout(timer));
    }

    /** Re-derives what the node stores in context from its code and refreshes the `get` types; a new edit or closing the dialog aborts it. */
    private async inferContextSets(signal: AbortSignal) {
        if (!isMonacoEditor(this.editor)) return;
        const sets = await inferContextSetsInEditor(this.editor, this.editor.getValue(), signal);
        if (signal.aborted) return;
        contextTypeStore.replaceContributor(this.node.id, this.node.z || '', sets);
        applyContextDeclarations(this.node);
    }
}
