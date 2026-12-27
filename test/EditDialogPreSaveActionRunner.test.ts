import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { EditDialogPreSaveActionRunner } from '../src/editor/edit-dialog';

/** A tray whose Done button behaves like Node-RED's: its own click handler saves unless the button has the `disabled` class. */
function fakeTray() {
    const state = { text: 'Done', title: undefined as string | undefined, saves: 0 };
    const form = { valid: true, reportValidity: () => form.valid };
    const classes = new Set<string>();
    const buttonElement = { contains: (target: unknown) => target === buttonElement };
    let clickHandler: (() => void) | undefined;
    let captureListener: ((event: unknown) => void) | undefined;
    const click = () => {
        captureListener?.({ target: buttonElement });
        if (!classes.has('disabled')) state.saves++;
        clickHandler?.();
    };
    const button: any = {
        0: buttonElement,
        text(value?: string) { if (value === undefined) return state.text; state.text = value; return button; },
        attr(_name: string, value: string) { state.title = value; return button; },
        removeAttr() { state.title = undefined; return button; },
        hasClass: (name: string) => classes.has(name),
        addClass: (name: string) => classes.add(name),
        removeClass: (name: string) => classes.delete(name),
        on: (_event: string, handler: () => void) => { clickHandler = handler; },
        off: () => { clickHandler = undefined; },
        trigger: click,
    };
    const element = { addEventListener: (_event: string, listener: any) => { captureListener = listener; }, removeEventListener: () => { captureListener = undefined; } };
    return { state, click, form, tray: { 0: element, find: (selector: string) => selector === '#dialog-form' ? [form] : button } };
}

const settle = () => new Promise(resolve => setImmediate(resolve));

describe('EditDialogPreSaveActionRunner', () => {
    const originalWarn = console.warn;
    beforeEach(() => {
        (globalThis as any).window = { addEventListener() {}, removeEventListener() {} };
        console.warn = () => {};
    });
    afterEach(() => {
        delete (globalThis as any).window;
        console.warn = originalWarn;
    });

    /** A runner whose only action fails on the first click and has no work on the next. */
    async function runnerAfterFailedAction() {
        const { state, click, tray } = fakeTray();
        const work = [Promise.reject(new Error('Type check error: compiler stopped'))];
        const runner = new EditDialogPreSaveActionRunner(tray, [{ doneButtonTextOverride: 'Completing…', startWorkBeforeSave: () => work.shift() }]);
        click();
        assert.equal(state.text, 'Completing…');
        await settle();
        return { state, click, runner };
    }

    it('offers a forced save on the Done button when an action fails', async () => {
        const { state, click } = await runnerAfterFailedAction();
        assert.deepEqual(state, { text: 'Done (force)', title: 'Type check error: compiler stopped', saves: 0 });
        click();
        await settle();
        assert.deepEqual(state, { text: 'Done', title: undefined, saves: 1 });
    });

    it('saves only once the inputs of the form are valid', async () => {
        const { state, click, form, tray } = fakeTray();
        new EditDialogPreSaveActionRunner(tray, []);
        form.valid = false;
        click();
        await settle();
        assert.equal(state.saves, 0);
        form.valid = true;
        click();
        await settle();
        assert.equal(state.saves, 1);
    });

    it('shows Done as usual once the forced save is withdrawn', async () => {
        const { state, runner } = await runnerAfterFailedAction();
        runner.withdrawForceSave();
        assert.deepEqual(state, { text: 'Done', title: undefined, saves: 0 });
    });

    it('keeps the progress text when a forced save is withdrawn while actions run', () => {
        const { state, click, tray } = fakeTray();
        const runner = new EditDialogPreSaveActionRunner(tray, [{ doneButtonTextOverride: 'Completing…', startWorkBeforeSave: () => new Promise(() => {}) }]);
        click();
        runner.withdrawForceSave();
        assert.equal(state.text, 'Completing…');
    });
});
