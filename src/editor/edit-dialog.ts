declare const $: any;
declare const editDialogFooterStatusSourceBrand: unique symbol;

/** Identifies who showed a footer status; each user of the view defines its own constant. */
export type EditDialogFooterStatusSource = string & { readonly [editDialogFooterStatusSourceBrand]: true };

/** A one-line warning in the free space of an edit dialog's footer; it goes with the dialog's tray. */
export class EditDialogFooterStatusView {
    private readonly element: any;
    private source: EditDialogFooterStatusSource | undefined;

    constructor(tray: any) {
        this.element = $('<span class="ts-dialog-footer-status"></span>').hide().appendTo(tray.find('.red-ui-tray-footer'));
    }

    show(source: EditDialogFooterStatusSource, message: string) {
        this.source = source;
        this.element.empty().append($('<i class="fa fa-warning"></i>'), document.createTextNode(` ${message}`))
            .attr('title', message).show();
    }

    /** Clears the status only if `source` put it there. */
    clear(source: EditDialogFooterStatusSource) {
        if (this.source !== source) return;
        this.source = undefined;
        this.element.hide().empty().removeAttr('title');
    }
}

/** Work an edit dialog finishes before Node-RED saves it. */
export interface EditDialogPreSaveAction {
    /** Done's text while the save waits for this action, e.g. "Completing type check…". */
    readonly doneButtonTextOverride: string;
    /** Called on each Done click: the work the save must wait for, or `undefined` when there is none. Rejecting keeps the dialog open. */
    startWorkBeforeSave(): Promise<void> | undefined;
}

/**
 * Makes an edit dialog's Done wait for its pre-save actions.
 * Node-RED runs a tray button's click handler only while the button lacks the `disabled` class:
 * capture-phase listeners add it before Node-RED sees a click or the confirm shortcut, and the save is completed by clicking Done again.
 */
export class EditDialogPreSaveActionRunner {
    private readonly doneButton: any;
    private readonly trayElement: HTMLElement;
    private addedDisabledClass = false;
    private runningActions = false;
    private completingSave = false;
    private disposed = false;

    constructor(tray: any, private readonly actions: EditDialogPreSaveAction[]) {
        this.doneButton = tray.find('#node-dialog-ok');
        this.trayElement = tray[0];
        this.trayElement.addEventListener('click', this.onTrayClickCapture, true);
        window.addEventListener('keydown', this.onKeyDownCapture, true);
        this.doneButton.on('click', this.onDoneClick);
    }

    dispose() {
        this.disposed = true;
        this.trayElement.removeEventListener('click', this.onTrayClickCapture, true);
        window.removeEventListener('keydown', this.onKeyDownCapture, true);
        this.doneButton.off('click', this.onDoneClick);
    }

    private readonly onTrayClickCapture = (event: MouseEvent) => {
        if (!this.completingSave && this.doneButton[0].contains(event.target as Node)) this.addDisabledClass();
    };

    /** The confirm shortcut clicks Done from Node-RED's keydown handler, which runs after this one. */
    private readonly onKeyDownCapture = () => {
        this.addDisabledClass();
        requestAnimationFrame(() => { if (!this.runningActions) this.removeDisabledClass(); });
    };

    private readonly onDoneClick = () => {
        if (this.completingSave || this.runningActions || !this.addedDisabledClass) return;
        void this.runActionsThenSave();
    };

    private async runActionsThenSave() {
        this.runningActions = true;
        const doneButtonText = this.doneButton.text();
        try {
            for (let work = this.nextWork(); work; work = this.nextWork()) {
                this.doneButton.text(work.action.doneButtonTextOverride);
                await work.promise;
                if (this.disposed) return;
            }
        } catch (error) {
            if (this.disposed) return;
            console.warn('[TS] A pre-save action failed:', error);
            this.stopRunningActions(doneButtonText);
            return;
        }
        this.stopRunningActions(doneButtonText);
        this.completeSave();
    }

    private nextWork(): { action: EditDialogPreSaveAction; promise: Promise<void> } | undefined {
        for (const action of this.actions) {
            const promise = action.startWorkBeforeSave();
            if (promise) return { action, promise };
        }
        return undefined;
    }

    private stopRunningActions(doneButtonText: string) {
        this.runningActions = false;
        this.doneButton.text(doneButtonText);
        this.removeDisabledClass();
    }

    private completeSave() {
        this.completingSave = true;
        try { this.doneButton.trigger('click'); }
        finally { this.completingSave = false; }
    }

    private addDisabledClass() {
        if (this.doneButton.hasClass('disabled')) return;
        this.doneButton.addClass('disabled');
        this.addedDisabledClass = true;
    }

    private removeDisabledClass() {
        if (!this.addedDisabledClass) return;
        this.doneButton.removeClass('disabled');
        this.addedDisabledClass = false;
    }
}
