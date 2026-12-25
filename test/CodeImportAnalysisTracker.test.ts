import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NodeCodeImports } from '../src/module-types';
import type { EditDialogFooterStatusView } from '../src/editor/edit-dialog';
import { CodeImportAnalysisTracker, ImportAnalysisPreSaveAction } from '../src/editor/import-analysis';

const importsOfText = (code: string): NodeCodeImports => ({ runtime: code.split(',').filter(Boolean), all: code.split(',').filter(Boolean) });

type ImportsRequest = (code: string) => JQuery.jqXHR<NodeCodeImports>;

/** Like a jqXHR: aborting rejects with an object whose `statusText` is the abort's argument. */
function abortableRequest<T>(executor: (resolve: (value: T) => void, reject: (error: unknown) => void) => void) {
    let rejectRequest!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => { rejectRequest = reject; executor(resolve, reject); });
    const request = Object.assign(promise, { aborted: false, abort: (statusText?: string) => { request.aborted = true; rejectRequest({ statusText }); } });
    return request;
}

/** Requests that answer only when the test says so. */
function controlledRequests() {
    const requests: { code: string; answer: () => void; fail: (error: Error) => void; request: { aborted: boolean } }[] = [];
    const request = (code => {
        let answer!: () => void, fail!: (error: Error) => void;
        const request = abortableRequest<NodeCodeImports>((resolve, reject) => { answer = () => resolve(importsOfText(code)); fail = reject; });
        requests.push({ code, answer, fail, request });
        return request;
    }) as ImportsRequest;
    return { requests, request };
}

const answeredAt = (answer: (code: string) => NodeCodeImports) =>
    (code => abortableRequest(resolve => resolve(answer(code)))) as ImportsRequest;

function trackerWith(request: ImportsRequest, delayMs = 0, onImportsChanged = async (_code: string) => {}) {
    const changes: string[] = [];
    const tracker = new CodeImportAnalysisTracker(request, code => { changes.push(code); return onImportsChanged(code); }, delayMs);
    return { tracker, changes };
}

/** Whether `promise` has settled once the pending callbacks have run. */
async function hasSettled(promise: Promise<unknown>) {
    let settled = false;
    promise.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    return settled;
}

describe('CodeImportAnalysisTracker', () => {
    it('keeps the answer for exactly the analysed text', async () => {
        const { tracker } = trackerWith(answeredAt(importsOfText));
        await tracker.analyse('a,b');
        assert.deepEqual(tracker.importsOf('a,b'), importsOfText('a,b'));
        assert.equal(tracker.importsOf('a,b '), undefined);
    });

    it('aborts an earlier request when a later one starts, and never settles its answer', async () => {
        const { requests, request } = controlledRequests();
        const { tracker } = trackerWith(request);
        const first = tracker.analyse('a');
        const second = tracker.analyse('b');
        assert.equal(requests[0].request.aborted, true);
        assert.equal(await hasSettled(first), false);
        requests[1].answer();
        await second;
        assert.equal(tracker.importsOf('a'), undefined);
        assert.deepEqual(tracker.importsOf('b'), importsOfText('b'));
    });

    it('shares a request for the same text and asks nothing when the answer is known', async () => {
        let asked = 0;
        const { tracker } = trackerWith(answeredAt(code => { asked++; return importsOfText(code); }));
        await Promise.all([tracker.analyse('a'), tracker.analyse('a')]);
        await tracker.analyse('a');
        assert.equal(asked, 1);
    });

    it('reports imports as changed only when the set of specifiers changes', async () => {
        const { tracker, changes } = trackerWith(answeredAt(code => ({ runtime: [], all: code.split(',').filter(spec => !spec.startsWith(' ')) })));
        await tracker.analyse('a,b');
        await tracker.analyse('b,a, body edit');
        await tracker.analyse('a,c');
        assert.deepEqual(changes, ['a,b', 'a,c']);
    });

    it('reports the same imports again after handling them failed, until handling succeeds', async () => {
        let failures = 1;
        const { tracker, changes } = trackerWith(answeredAt(importsOfText), 0, async () => { if (failures-- > 0) throw new Error('typings not loaded'); });
        await tracker.analyse('a,b');
        await new Promise(resolve => setImmediate(resolve));
        await tracker.analyse('b,a');
        await tracker.analyse('a,b,');
        assert.deepEqual(changes, ['a,b', 'b,a']);
    });

    it('rejects when the request fails and keeps no answer', async () => {
        const { tracker } = trackerWith((() => abortableRequest((_resolve, reject) => reject(new Error('compiler stopped')))) as ImportsRequest);
        await assert.rejects(tracker.analyse('a'), /compiler stopped/);
        assert.equal(tracker.importsOf('a'), undefined);
    });

    it('debounces scheduled analyses to the last text', async () => {
        const asked: string[] = [];
        const { tracker } = trackerWith(answeredAt(code => { asked.push(code); return importsOfText(code); }), 20);
        tracker.schedule('a');
        tracker.schedule('a,b');
        await new Promise(resolve => setTimeout(resolve, 60));
        assert.deepEqual(asked, ['a,b']);
    });

    it('aborts the pending request and keeps nothing once disposed', async () => {
        const { requests, request } = controlledRequests();
        const { tracker, changes } = trackerWith(request, 10);
        const pending = tracker.analyse('a');
        tracker.schedule('b');
        tracker.dispose();
        assert.equal(await hasSettled(pending), false);
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(tracker.importsOf('a'), undefined);
        assert.deepEqual(changes, []);
        assert.equal(requests.length, 1);
    });
});

/** A pre-save action whose editor text and footer status the test reads and sets. */
function preSaveActionWith(request: ImportsRequest) {
    const editor = { text: 'a' };
    const footer = { status: undefined as string | undefined, tooltip: undefined as string | undefined };
    const footerStatus = { show: (_source: unknown, message: string, tooltip: string) => { footer.status = message; footer.tooltip = tooltip; }, clear: () => { footer.status = footer.tooltip = undefined; } } as unknown as EditDialogFooterStatusView;
    const action = new ImportAnalysisPreSaveAction(trackerWith(request).tracker, () => editor.text, footerStatus);
    const edit = (text: string) => { editor.text = text; action.codeChanged(); };
    return { action, editor, footer, edit };
}

describe('ImportAnalysisPreSaveAction', () => {
    it('lets the next Done save the text whose analysis failed', async () => {
        const { action, footer } = preSaveActionWith((() => abortableRequest((_resolve, reject) => reject(new Error('compiler stopped')))) as ImportsRequest);
        await assert.rejects(action.startWorkBeforeSave()!, /compiler stopped/);
        assert.equal(footer.status, 'Type check error. Click Done to force save');
        assert.match(footer.tooltip!, /compiler stopped/);
        assert.equal(action.startWorkBeforeSave(), undefined);
        assert.equal(action.savesWithoutImports('a'), true);
    });

    it('withdraws the permission to save without imports once the text is edited, even back to the same text', async () => {
        const { requests, request } = controlledRequests();
        const { action, footer, edit } = preSaveActionWith(request);
        const firstDone = action.startWorkBeforeSave()!;
        requests[0].fail(new Error('compiler stopped'));
        await assert.rejects(firstDone, /compiler stopped/);
        edit('a,b');
        edit('a');
        assert.equal(footer.status, undefined);
        assert.equal(action.savesWithoutImports('a'), false);
        const secondDone = action.startWorkBeforeSave();
        assert.notEqual(secondDone, undefined);
        requests[1].answer();
        await secondDone;
    });

    it('ends the wait on an edit, so the next Done analyses the new text', async () => {
        const { requests, request } = controlledRequests();
        const { action, edit } = preSaveActionWith(request);
        const firstDone = action.startWorkBeforeSave()!;
        edit('a,b');
        await firstDone;
        const secondDone = action.startWorkBeforeSave()!;
        assert.equal(requests[0].request.aborted, true);
        assert.equal(requests[1].code, 'a,b');
        requests[1].answer();
        await secondDone;
    });

    it('grants nothing when the analysis fails after the text has changed', async () => {
        const { requests, request } = controlledRequests();
        const { action, footer, edit } = preSaveActionWith(request);
        const done = action.startWorkBeforeSave()!;
        edit('a,b');
        requests[0].fail(new Error('compiler stopped'));
        await done;
        assert.equal(footer.status, undefined);
        assert.equal(action.savesWithoutImports('a'), false);
    });
});
