import type { NodeCodeImports } from '../module-types';
import type { EditDialogFooterStatusSource, EditDialogFooterStatusView, EditDialogPreSaveAction } from './edit-dialog';
import { LatestAdminRequestSender, requestFailureReason } from './admin-requests';

export const IMPORT_ANALYSIS_DELAY_MS = 1500;

/**
 * The imports of one edit dialog's code, as the runtime reports them.
 * A new request aborts the one it supersedes, so a slow earlier answer never replaces a later one.
 */
export class CodeImportAnalysisTracker {
    private latestAnswer: { code: string; imports: NodeCodeImports } | undefined;
    private readonly requests = new LatestAdminRequestSender();
    private pending: { code: string; answer: Promise<NodeCodeImports> } | undefined;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private previousImportSetKey: string | undefined;

    constructor(
        private readonly request: (code: string) => JQuery.jqXHR<NodeCodeImports>,
        /** Called when the set of imported specifiers differs from the previous answer's; when the returned Promise rejects, the next answer reports the set again. */
        private readonly onImportsChanged: (code: string) => Promise<void>,
        private readonly delayMs = IMPORT_ANALYSIS_DELAY_MS,
    ) {}

    schedule(code: string) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.analyse(code).catch(error => console.warn("[TS] Reading the node's imports failed:", error));
        }, this.delayMs);
    }

    /** Asks now, unless the answer for this text is known or already on its way; never settles when a later request replaces it. */
    analyse(code: string): Promise<NodeCodeImports> {
        clearTimeout(this.timer);
        const known = this.importsOf(code);
        if (known) return Promise.resolve(known);
        if (this.pending?.code === code) return this.pending.answer;
        const answer = this.requests.send(() => this.request(code))
            .then(imports => {
                this.accept(code, imports);
                return imports;
            }).finally(() => { this.pending = undefined; });
        this.pending = { code, answer };
        return answer;
    }

    importsOf(code: string): NodeCodeImports | undefined {
        return this.latestAnswer?.code === code ? this.latestAnswer.imports : undefined;
    }

    dispose() {
        clearTimeout(this.timer);
        this.requests.abort();
        this.pending = undefined;
    }

    private accept(code: string, imports: NodeCodeImports) {
        this.latestAnswer = { code, imports };
        const importSetKey = JSON.stringify([...imports.all].sort());
        if (importSetKey === this.previousImportSetKey) return;
        this.previousImportSetKey = importSetKey;
        this.onImportsChanged(code).catch(() => {
            if (this.previousImportSetKey === importSetKey) this.previousImportSetKey = undefined;
        });
    }
}

const IMPORT_ANALYSIS_FOOTER_STATUS = 'import-analysis' as EditDialogFooterStatusSource;

/** Saving waits until the imports of the code are known, so the node's `libs` match the saved code. */
export class ImportAnalysisPreSaveAction implements EditDialogPreSaveAction {
    readonly doneButtonTextOverride = 'Completing type check…';
    private codeSavedWithoutImports: string | undefined;
    private endWaitForAnalysis: (() => void) | undefined;

    constructor(
        private readonly tracker: CodeImportAnalysisTracker,
        /** `undefined` while the dialog saves without reading imports. */
        private readonly codeToSave: () => string | undefined,
        private readonly footerStatus: EditDialogFooterStatusView,
    ) {}

    startWorkBeforeSave(): Promise<void> | undefined {
        const code = this.codeToSave();
        if (code === undefined || code === this.codeSavedWithoutImports || this.tracker.importsOf(code)) return undefined;
        const analysed = this.tracker.analyse(code).then(() => {
            this.footerStatus.clear(IMPORT_ANALYSIS_FOOTER_STATUS);
        }, error => {
            if (this.codeToSave() !== code) return;
            this.codeSavedWithoutImports = code;
            this.footerStatus.show(IMPORT_ANALYSIS_FOOTER_STATUS, 'Type check error. Click Done to force save', requestFailureReason(error));
            throw error;
        });
        // An edit ends the wait, so the runner asks again for the new text.
        const edited = new Promise<void>(resolve => { this.endWaitForAnalysis = resolve; });
        return Promise.race([analysed, edited]);
    }

    /** The user chose to save although the imports of this text could not be read. */
    savesWithoutImports(code: string): boolean {
        return this.codeSavedWithoutImports === code;
    }

    /** An edit makes an earlier failure irrelevant. */
    codeChanged() {
        this.codeSavedWithoutImports = undefined;
        this.footerStatus.clear(IMPORT_ANALYSIS_FOOTER_STATUS);
        this.endWaitForAnalysis?.();
    }
}
