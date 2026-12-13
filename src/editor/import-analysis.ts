import type { NodeCodeImports } from '../module-types';
import type { EditDialogFooterStatusSource, EditDialogFooterStatusView, EditDialogPreSaveAction } from './edit-dialog';
import { NOTHING_TO_ABORT, SUPERSEDED_ABORT_STATUS, requestFailureReason } from './admin-requests';

export const IMPORT_ANALYSIS_DELAY_MS = 1500;

/**
 * The imports of one edit dialog's code, as the runtime reports them.
 * A new request aborts the one it supersedes, so a slow earlier answer never replaces a later one.
 */
export class CodeImportAnalysisTracker {
    private latestAnswer: { code: string; imports: NodeCodeImports } | undefined;
    private pending: { code: string; request: JQuery.jqXHR<NodeCodeImports>; answer: Promise<NodeCodeImports> } | undefined;
    private latestRequest: JQuery.jqXHR<NodeCodeImports> = NOTHING_TO_ABORT;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private previousImportSetKey: string | undefined;

    constructor(
        /** Aborts `supersededRequest` with `SUPERSEDED_ABORT_STATUS`, as `requestCodeImports` does. */
        private readonly request: (code: string, supersededRequest: JQuery.jqXHR) => JQuery.jqXHR<NodeCodeImports>,
        /** Called when the set of imported specifiers differs from the previous answer's. */
        private readonly onImportsChanged: (imports: NodeCodeImports, code: string) => void,
        private readonly delayMs = IMPORT_ANALYSIS_DELAY_MS,
    ) {}

    schedule(code: string) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
            this.analyse(code).catch(error => {
                if (error?.statusText !== SUPERSEDED_ABORT_STATUS) console.warn("[TS] Reading the node's imports failed:", error);
            });
        }, this.delayMs);
    }

    /** Asks now, unless the answer for this text is known or already on its way; rejects with `SUPERSEDED_ABORT_STATUS` when a later request replaces it. */
    analyse(code: string): Promise<NodeCodeImports> {
        clearTimeout(this.timer);
        const known = this.importsOf(code);
        if (known) return Promise.resolve(known);
        if (this.pending?.code === code) return this.pending.answer;
        this.latestRequest = this.request(code, this.latestRequest);
        const answer = this.acceptAnswer(code, this.latestRequest);
        this.pending = { code, request: this.latestRequest, answer };
        return answer;
    }

    private async acceptAnswer(code: string, request: JQuery.jqXHR<NodeCodeImports>): Promise<NodeCodeImports> {
        try {
            const imports = await request;
            if (this.latestRequest === request) this.accept(code, imports);
            return imports;
        } finally {
            if (this.pending?.request === request) this.pending = undefined;
        }
    }

    importsOf(code: string): NodeCodeImports | undefined {
        return this.latestAnswer?.code === code ? this.latestAnswer.imports : undefined;
    }

    /** The next answer reports its imports as changed, e.g. after a deploy may have installed packages. */
    forgetImportSet() {
        this.previousImportSetKey = undefined;
    }

    dispose() {
        clearTimeout(this.timer);
        this.latestRequest.abort(SUPERSEDED_ABORT_STATUS);
        this.latestRequest = NOTHING_TO_ABORT;
    }

    private accept(code: string, imports: NodeCodeImports) {
        this.latestAnswer = { code, imports };
        const importSetKey = JSON.stringify([...imports.all].sort());
        if (importSetKey === this.previousImportSetKey) return;
        this.previousImportSetKey = importSetKey;
        this.onImportsChanged(imports, code);
    }
}

const IMPORT_ANALYSIS_FOOTER_STATUS = 'import-analysis' as EditDialogFooterStatusSource;

/** Saving waits until the imports of the code are known, so the node's `libs` match the saved code. */
export class ImportAnalysisPreSaveAction implements EditDialogPreSaveAction {
    readonly doneButtonTextOverride = 'Completing type check…';
    private codeSavedWithoutImports: string | undefined;

    constructor(
        private readonly tracker: CodeImportAnalysisTracker,
        /** `undefined` while the dialog saves without reading imports. */
        private readonly codeToSave: () => string | undefined,
        private readonly footerStatus: EditDialogFooterStatusView,
    ) {}

    startWorkBeforeSave(): Promise<void> | undefined {
        const code = this.codeToSave();
        if (code === undefined || code === this.codeSavedWithoutImports || this.tracker.importsOf(code)) return undefined;
        return this.tracker.analyse(code).then(() => this.footerStatus.clear(IMPORT_ANALYSIS_FOOTER_STATUS), error => {
            // A newer analysis replaced this one; the runner asks again and gets that one.
            if (error?.statusText === SUPERSEDED_ABORT_STATUS) return;
            this.codeSavedWithoutImports = code;
            this.footerStatus.show(IMPORT_ANALYSIS_FOOTER_STATUS, `Click Done again to save anyway: the type check could not complete (${requestFailureReason(error)}).`);
            throw error;
        });
    }

    /** The user chose to save although the imports of this text could not be read. */
    savesWithoutImports(code: string): boolean {
        return this.codeSavedWithoutImports === code;
    }

    /** An edit makes an earlier failure irrelevant. */
    codeChanged() {
        this.footerStatus.clear(IMPORT_ANALYSIS_FOOTER_STATUS);
    }
}
