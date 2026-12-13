import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NodeCodeImports } from '../src/module-types';
import { SUPERSEDED_ABORT_STATUS } from '../src/editor/admin-requests';
import { CodeImportAnalysisTracker } from '../src/editor/import-analysis';

const importsOfText = (code: string): NodeCodeImports => ({ runtime: code.split(',').filter(Boolean), all: code.split(',').filter(Boolean) });

type ImportsRequest = (code: string, supersededRequest: JQuery.jqXHR) => JQuery.jqXHR<NodeCodeImports>;

/**
 * Like `requestCodeImports`: aborts the superseded request first.
 * Like a jqXHR: aborting rejects with an object whose `statusText` is the abort's argument.
 */
function abortableRequest<T>(supersededRequest: JQuery.jqXHR, executor: (resolve: (value: T) => void, reject: (error: unknown) => void) => void) {
    supersededRequest.abort(SUPERSEDED_ABORT_STATUS);
    let rejectRequest!: (error: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => { rejectRequest = reject; executor(resolve, reject); });
    const request = Object.assign(promise, { aborted: false, abort: (statusText?: string) => { request.aborted = true; rejectRequest({ statusText }); } });
    return request;
}

/** Requests that answer only when the test says so. */
function controlledRequests() {
    const requests: { code: string; answer: () => void; fail: (error: Error) => void; request: { aborted: boolean } }[] = [];
    const request = ((code, supersededRequest) => {
        let answer!: () => void, fail!: (error: Error) => void;
        const request = abortableRequest<NodeCodeImports>(supersededRequest, (resolve, reject) => { answer = () => resolve(importsOfText(code)); fail = reject; });
        requests.push({ code, answer, fail, request });
        return request;
    }) as ImportsRequest;
    return { requests, request };
}

const answeredAt = (answer: (code: string) => NodeCodeImports) =>
    ((code, supersededRequest) => abortableRequest(supersededRequest, resolve => resolve(answer(code)))) as ImportsRequest;

function trackerWith(request: ImportsRequest, delayMs = 0) {
    const changes: string[] = [];
    const tracker = new CodeImportAnalysisTracker(request, (_imports, code) => { changes.push(code); }, delayMs);
    return { tracker, changes };
}

describe('CodeImportAnalysisTracker', () => {
    it('keeps the answer for exactly the analysed text', async () => {
        const { tracker } = trackerWith(answeredAt(importsOfText));
        await tracker.analyse('a,b');
        assert.deepEqual(tracker.importsOf('a,b'), importsOfText('a,b'));
        assert.equal(tracker.importsOf('a,b '), undefined);
    });

    it('aborts an earlier request when a later one starts', async () => {
        const { requests, request } = controlledRequests();
        const { tracker } = trackerWith(request);
        const first = tracker.analyse('a');
        const second = tracker.analyse('b');
        assert.equal(requests[0].request.aborted, true);
        await assert.rejects(first, { statusText: 'superseded' });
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
        tracker.forgetImportSet();
        await tracker.analyse('a,c, other edit');
        assert.deepEqual(changes, ['a,b', 'a,c', 'a,c, other edit']);
    });

    it('rejects when the request fails and keeps no answer', async () => {
        const { tracker } = trackerWith(((_code, supersededRequest) => abortableRequest(supersededRequest, (_resolve, reject) => reject(new Error('compiler stopped')))) as ImportsRequest);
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
        await assert.rejects(pending, { statusText: 'superseded' });
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(tracker.importsOf('a'), undefined);
        assert.deepEqual(changes, []);
        assert.equal(requests.length, 1);
    });
});
