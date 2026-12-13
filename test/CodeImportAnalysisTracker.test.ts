import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { NodeCodeImports } from '../src/module-types';
import { CodeImportAnalysisTracker } from '../src/editor/import-analysis';

const importsOfText = (code: string): NodeCodeImports => ({ runtime: code.split(',').filter(Boolean), all: code.split(',').filter(Boolean) });

/** Requests that answer only when the test says so. */
function controlledRequests() {
    const requests: { code: string; answer: (imports?: NodeCodeImports) => void; fail: (error: Error) => void }[] = [];
    const request = (code: string) => new Promise<NodeCodeImports>((resolve, reject) => {
        requests.push({ code, answer: imports => resolve(imports ?? importsOfText(code)), fail: reject });
    });
    return { requests, request };
}

function trackerWith(request: (code: string) => Promise<NodeCodeImports>, delayMs = 0) {
    const changes: string[] = [];
    const tracker = new CodeImportAnalysisTracker(request, (_imports, code) => { changes.push(code); }, delayMs);
    return { tracker, changes };
}

describe('CodeImportAnalysisTracker', () => {
    it('keeps the answer for exactly the analysed text', async () => {
        const { tracker } = trackerWith(async code => importsOfText(code));
        await tracker.analyse('a,b');
        assert.deepEqual(tracker.importsOf('a,b'), importsOfText('a,b'));
        assert.equal(tracker.importsOf('a,b '), undefined);
    });

    it('drops an earlier answer that arrives after a later request', async () => {
        const { requests, request } = controlledRequests();
        const { tracker } = trackerWith(request);
        const first = tracker.analyse('a');
        const second = tracker.analyse('b');
        requests[1].answer();
        await second;
        requests[0].answer();
        assert.deepEqual(await first, importsOfText('a'));
        assert.equal(tracker.importsOf('a'), undefined);
        assert.deepEqual(tracker.importsOf('b'), importsOfText('b'));
    });

    it('shares a request for the same text and asks nothing when the answer is known', async () => {
        let asked = 0;
        const { tracker } = trackerWith(async code => { asked++; return importsOfText(code); });
        await Promise.all([tracker.analyse('a'), tracker.analyse('a')]);
        await tracker.analyse('a');
        assert.equal(asked, 1);
    });

    it('reports imports as changed only when the set of specifiers changes', async () => {
        const { tracker, changes } = trackerWith(async code => ({ runtime: [], all: code.split(',').filter(spec => !spec.startsWith(' ')) }));
        await tracker.analyse('a,b');
        await tracker.analyse('b,a, body edit');
        await tracker.analyse('a,c');
        assert.deepEqual(changes, ['a,b', 'a,c']);
        tracker.forgetImportSet();
        await tracker.analyse('a,c, other edit');
        assert.deepEqual(changes, ['a,b', 'a,c', 'a,c, other edit']);
    });

    it('rejects when the request fails and keeps no answer', async () => {
        const { tracker } = trackerWith(async () => { throw new Error('compiler stopped'); });
        await assert.rejects(tracker.analyse('a'), /compiler stopped/);
        assert.equal(tracker.importsOf('a'), undefined);
    });

    it('debounces scheduled analyses to the last text', async () => {
        const asked: string[] = [];
        const { tracker } = trackerWith(async code => { asked.push(code); return importsOfText(code); }, 20);
        tracker.schedule('a');
        tracker.schedule('a,b');
        await new Promise(resolve => setTimeout(resolve, 60));
        assert.deepEqual(asked, ['a,b']);
    });

    it('keeps nothing and reports nothing once disposed', async () => {
        const { requests, request } = controlledRequests();
        const { tracker, changes } = trackerWith(request, 10);
        const pending = tracker.analyse('a');
        tracker.schedule('b');
        tracker.dispose();
        requests[0].answer();
        await pending;
        await new Promise(resolve => setTimeout(resolve, 30));
        assert.equal(tracker.importsOf('a'), undefined);
        assert.deepEqual(changes, []);
        assert.equal(requests.length, 1);
    });
});
