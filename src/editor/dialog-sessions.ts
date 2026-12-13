import type { NodeCodeImports } from '../module-types';
import { NOTHING_TO_ABORT, SUPERSEDED_ABORT_STATUS, requestFailureReason } from './admin-requests';
import { applyContextDeclarations, contextTypeStore, inferContextSetsInEditor } from './context-types';
import { EditDialogFooterStatusSource, EditDialogFooterStatusView, EditDialogPreSaveActionRunner } from './edit-dialog';
import { CodeImportAnalysisTracker, ImportAnalysisPreSaveAction } from './import-analysis';
import { moduleTypeLoader, requestCodeImports, requestLegacyConversion } from './module-types';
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

/** Everything one open edit dialog of a typescript node owns; Node-RED's dialog callbacks delegate to it. */
export class TypeScriptNodeEditDialogSession {
    /** False while the code of a node saved before its code became one module is being converted; saving then keeps the old fields. */
    private codeReady: boolean;
    private readonly importsTracker: CodeImportAnalysisTracker;
    private readonly importAnalysisPreSaveAction: ImportAnalysisPreSaveAction;
    private readonly preSaveActionRunner: EditDialogPreSaveActionRunner;
    private contextInference = new AbortController();
    private legacyConversionRequest: JQuery.jqXHR = NOTHING_TO_ABORT;
    private expandedEditorSubscriptions: { dispose(): void }[] = [];

    constructor(
        private readonly node: any,
        readonly editor: any,
        tray: JQuery,
        /** The old fields of a node saved before its code became one module, else `undefined`. */
        legacyToConvert: Record<string, unknown> | undefined,
    ) {
        this.codeReady = !legacyToConvert;
        const footerStatus = new EditDialogFooterStatusView(tray);
        this.importsTracker = new CodeImportAnalysisTracker(requestCodeImports, (_imports, code) => {
            moduleTypeLoader.load(code).then(() => footerStatus.clear(TYPINGS_FOOTER_STATUS), error => {
                console.warn("[TS] Loading the typings of the node's imports failed:", error);
                footerStatus.show(TYPINGS_FOOTER_STATUS, `Could not load the typings of the imports (${requestFailureReason(error)}).`);
            });
        });
        this.importAnalysisPreSaveAction = new ImportAnalysisPreSaveAction(
            this.importsTracker, () => this.codeReady ? this.editor.getValue() : undefined, footerStatus);
        this.preSaveActionRunner = new EditDialogPreSaveActionRunner(tray, [this.importAnalysisPreSaveAction]);

        this.configureEditor(editor);
        contextTypeStore.checkpoint();
        if (legacyToConvert) this.convertLegacyCode(legacyToConvert);
        else this.analyseInBackground(editor.getValue());

        editor.getSession().on('change', () => {
            this.scheduleContextInference();
            if (!this.codeReady) return;
            this.importAnalysisPreSaveAction.codeChanged();
            this.importsTracker.schedule(editor.getValue());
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
        this.legacyConversionRequest.abort(SUPERSEDED_ABORT_STATUS);
        this.stopWatchingExpandedEditor();
        this.importsTracker.dispose();
        this.preSaveActionRunner.dispose();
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
        this.legacyConversionRequest = requestLegacyConversion(legacy);
        this.legacyConversionRequest.then(({ code }: { code: string }) => {
            this.editor.setValue(code, -1);
            this.codeReady = true;
            this.analyseInBackground(code);
        }, (error: JQuery.jqXHR) => {
            if (error.statusText === SUPERSEDED_ABORT_STATUS) return;
            const reason = requestFailureReason(error);
            this.editor.setValue(`// Could not convert this node's code to a module: ${reason}\n// Saving keeps the old code.\n`, -1);
            RED.notify(`typescript: could not convert the node's code to a module: ${reason}`, 'error');
        });
    }

    private analyseInBackground(code: string) {
        this.importsTracker.analyse(code).catch(error => {
            if (error?.statusText !== SUPERSEDED_ABORT_STATUS) console.warn("[TS] Reading the node's imports failed:", error);
        });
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
