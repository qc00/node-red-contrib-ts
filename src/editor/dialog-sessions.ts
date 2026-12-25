import type { NodeCodeImports } from '../module-types';
import { LatestAdminRequestSender, requestFailureReason } from './admin-requests';
import { applyContextDeclarations, contextTypeStore, inferContextSetsInEditor } from './context-types';
import { EditDialogFooterStatusSource, EditDialogFooterStatusView, EditDialogPreSaveActionRunner } from './edit-dialog';
import { CodeImportAnalysisTracker, ImportAnalysisPreSaveAction } from './import-analysis';
import { moduleTypeLoader, requestCodeImports, requestLegacyConversion, requestModuleTypes } from './module-types';
import { configMonaco } from './setup';

declare const RED: any;
declare const window: any;

const TYPINGS_FOOTER_STATUS = 'typings' as EditDialogFooterStatusSource;
// Each call site costs a round trip to the TypeScript worker and a changed declaration
// re-validates every open model, so inference waits for a pause in typing.
const CONTEXT_INFERENCE_DELAY_MS = 800;
/** Where Node-RED's `RED.editor.editJavaScript` puts the expanded editor. */
const EXPANDED_EDITOR_CONTAINER_SELECTOR = '#node-input-js';

/** `libs` lists what Node-RED installs on deploy, so it follows the code's runtime imports. */
function libsOf(imports: NodeCodeImports) {
    return imports.runtime.map(module => ({ var: '', module }));
}

/** What the session uses of the typescript node whose dialog is open. */
export interface TypeScriptNodeEditDialogNode {
    id: string;
    z?: string;
    libs?: { var: string; module: string }[];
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

/** Everything one open edit dialog of a typescript node owns; Node-RED's dialog callbacks delegate to it. */
export class TypeScriptNodeEditDialogSession {
    /** False until `open()`, and while the code of a node saved before its code became one module is being converted; saving then keeps the old fields. */
    private codeReady = false;
    private readonly footerStatus: EditDialogFooterStatusView;
    private readonly importsTracker: CodeImportAnalysisTracker;
    private readonly importAnalysisPreSaveAction: ImportAnalysisPreSaveAction;
    private preSaveActionRunner: EditDialogPreSaveActionRunner | undefined;
    private contextInference = new AbortController();
    private readonly legacyConversionRequests = new LatestAdminRequestSender();
    private readonly typingsRequests = new LatestAdminRequestSender();
    private expandedEditorSubscriptions: { dispose(): void }[] = [];

    constructor(
        private readonly node: TypeScriptNodeEditDialogNode,
        readonly editor: NodeRedCodeEditor,
        private readonly tray: JQuery,
    ) {
        this.footerStatus = new EditDialogFooterStatusView(tray);
        this.importsTracker = new CodeImportAnalysisTracker(requestCodeImports, code => this.loadTypings(code));
        this.importAnalysisPreSaveAction = new ImportAnalysisPreSaveAction(
            this.importsTracker, () => this.codeReady ? this.editor.getValue() : undefined, this.footerStatus);
    }

    /** Registers the typings of the packages `code` imports; rejects when they could not be loaded, so the tracker reports these imports again. */
    private loadTypings(code: string) {
        return this.typingsRequests.send(() => requestModuleTypes(code)).then(
            typings => {
                moduleTypeLoader.register(typings);
                this.footerStatus.clear(TYPINGS_FOOTER_STATUS);
            }, error => {
                console.warn("[TS] Loading the typings of the node's imports failed:", error);
                this.footerStatus.show(TYPINGS_FOOTER_STATUS, `Could not load the typings of the imports (${requestFailureReason(error)}).`);
                throw error;
            });
    }

    /**
     * Starts the dialog's work: waiting for it on Done, the editor's TypeScript configuration, import analysis and context inference.
     * Set `node.dialogSession` first, so that saving or cancelling still closes a session whose `open()` threw.
     * @param legacyToConvert The old fields of a node saved before its code became one module, else `undefined`.
     */
    open(legacyToConvert: Record<string, unknown> | undefined) {
        this.codeReady = !legacyToConvert;
        this.preSaveActionRunner = new EditDialogPreSaveActionRunner(this.tray, [this.importAnalysisPreSaveAction]);
        this.configureEditor(this.editor);
        contextTypeStore.checkpoint();
        if (legacyToConvert) this.convertLegacyCode(legacyToConvert);
        else this.analyseInBackground(this.editor.getValue());

        this.editor.getSession().on('change', () => {
            this.scheduleContextInference();
            if (!this.codeReady) return;
            this.importAnalysisPreSaveAction.codeChanged();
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
        const creation = monacoEditors.onDidCreateEditor((created: any) => {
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

        if (this.codeReady) {
            const code = this.editor.getValue();
            $('#node-input-code').val(code);
            for (const legacyField of ['func', 'initialize', 'finalize', 'declare']) $('#node-input-' + legacyField).val('');
            const imports = this.importsTracker.importsOf(code);
            if (imports) {
                this.node.libs = libsOf(imports);
            } else if (!this.importAnalysisPreSaveAction.savesWithoutImports(code)) {
                RED.notify('typescript: the node was saved before its imports were read, so its modules list was not updated.', 'warning');
            }
        }
        this.dispose();
    }

    cancel() {
        contextTypeStore.rollback();
        this.dispose();
    }

    private dispose() {
        this.contextInference.abort();
        this.legacyConversionRequests.abort();
        this.typingsRequests.abort();
        this.stopWatchingExpandedEditor();
        this.importsTracker.dispose();
        this.preSaveActionRunner?.dispose();
        this.editor.destroy();
        delete this.node.dialogSession;
    }

    private configureEditor(editor: any) {
        if (editor.type !== undefined && editor.type !== 'monaco') {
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

    private convertLegacyCode(legacy: Record<string, unknown>) {
        this.legacyConversionRequests.send(() => requestLegacyConversion(legacy)).then(
            ({ code }) => {
                this.editor.setValue(code, -1);
                this.codeReady = true;
                this.analyseInBackground(code);
            }, error => {
                const reason = requestFailureReason(error);
                this.editor.setValue(`// Could not convert this node's code to a module: ${reason}\n// Saving keeps the old code.\n`, -1);
                RED.notify(`typescript: could not convert the node's code to a module: ${reason}`, 'error');
            });
    }

    private analyseInBackground(code: string) {
        this.importsTracker.analyse(code).catch(error => console.warn("[TS] Reading the node's imports failed:", error));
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
        if (this.editor.type !== 'monaco') return;
        const sets = await inferContextSetsInEditor(this.editor, this.editor.getValue(), signal);
        if (signal.aborted) return;
        contextTypeStore.replaceContributor(this.node.id, this.node.z || '', sets);
        applyContextDeclarations(this.node);
    }
}
