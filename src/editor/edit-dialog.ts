/** A one-line warning in the free space of an edit dialog's footer; it goes with the dialog's tray. */
export class EditDialogFooterStatusView {
    private readonly element: JQuery;

    constructor(tray: JQuery) {
        this.element = $('<span class="ts-dialog-footer-status"></span>').hide().appendTo(tray.find('.red-ui-tray-footer'));
    }

    show(message: string) {
        this.element.empty().append($('<i class="fa fa-warning"></i>'), document.createTextNode(` ${message}`))
            .attr('title', message).show();
    }

    clear() {
        this.element.hide().empty().removeAttr('title');
    }
}

const FORCE_SAVE_BUTTON_TEXT = 'Done (force)';

/** Work an edit dialog finishes before Node-RED saves it. */
export interface EditDialogPreSaveAction {
    /** Done's text while the save waits for this action, e.g. "Completing type check…". */
    readonly doneButtonTextOverride: string;
    /**
     * Called on each Done click: the work the save must wait for, or `undefined` when there is none.
     * Rejecting keeps the dialog open and offers a forced save, with the error's message as Done's tooltip; the action must then let the next click through.
     */
    startWorkBeforeSave(): Promise<unknown> | undefined;
}

/**
 * Makes an edit dialog's Done refuse a form with invalid inputs, and wait for the pre-save actions.
 * Node-RED runs a tray button's click handler only while the button lacks the `disabled` class:
 * capture-phase listeners add it before Node-RED sees a click or the confirm shortcut, and the save is completed by clicking Done again.
 */
export class EditDialogPreSaveActionRunner {
    private readonly doneButton: JQuery;
    private readonly doneButtonText: string;
    private readonly trayElement: HTMLElement;
    private readonly form: HTMLFormElement;
    private addedDisabledClass = false;
    private runningActions = false;
    private completingSave = false;
    private disposed = false;

    constructor(tray: JQuery, private readonly actions: EditDialogPreSaveAction[]) {
        this.doneButton = tray.find('#node-dialog-ok');
        this.doneButtonText = this.doneButton.text();
        this.trayElement = tray[0];
        this.form = tray.find('#dialog-form')[0] as HTMLFormElement;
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

    /** Shows Done as usual again, once what made an action fail no longer applies. */
    withdrawForceSave() {
        if (!this.runningActions) this.restoreDoneButton();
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
        if (!this.form.reportValidity()) {
            this.removeDisabledClass();
            return;
        }
        void this.runActionsThenSave();
    };

    private async runActionsThenSave() {
        this.runningActions = true;
        this.restoreDoneButton();
        try {
            for (let work = this.nextWork(); work; work = this.nextWork()) {
                this.doneButton.text(work.action.doneButtonTextOverride);
                await work.promise;
                if (this.disposed) return;
            }
        } catch (error) {
            if (this.disposed) return;
            console.warn('[TS] A pre-save action failed:', error);
            this.stopRunningActions();
            this.doneButton.text(FORCE_SAVE_BUTTON_TEXT).attr('title', error instanceof Error ? error.message : String(error));
            return;
        }
        this.stopRunningActions();
        this.completeSave();
    }

    private nextWork(): { action: EditDialogPreSaveAction; promise: Promise<unknown> } | undefined {
        for (const action of this.actions) {
            const promise = action.startWorkBeforeSave();
            if (promise) return { action, promise };
        }
        return undefined;
    }

    private stopRunningActions() {
        this.runningActions = false;
        this.restoreDoneButton();
        this.removeDisabledClass();
    }

    private restoreDoneButton() {
        this.doneButton.text(this.doneButtonText).removeAttr('title');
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
