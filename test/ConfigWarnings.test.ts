import assert from 'node:assert/strict';
import { it } from 'node:test';
import { registerTypeScriptConfigNode } from '../src/editor/compiler-options';

it('ignores obsolete config warnings and cancels work when the dialog closes', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const responses: ((value: any) => void)[] = [];
    let definition: any;
    let change!: () => void;
    let renders = 0;
    const list = { empty() { renders++; return this; }, toggle() {} };
    const aborted = new Set<number>();
    /** Like a jqXHR: awaitable, and aborting rejects it with the abort's status text. */
    const $ = Object.assign(() => list, {
        ajax: () => {
            let reject!: (error: unknown) => void;
            const index = responses.length;
            const request = Object.assign(new Promise((resolve, rejectRequest) => { responses.push(resolve); reject = rejectRequest; }), {
                abort: (statusText?: string) => { aborted.add(index); reject({ statusText }); },
            });
            return request;
        },
    });
    const settle = () => new Promise(resolve => setImmediate(resolve));
    const editor = { getValue: () => '{}', getSession: () => ({ on: (_: string, callback: any) => { change = callback; } }), destroy() {} };
    (globalThis as any).$ = $;
    (globalThis as any).window = {};
    (globalThis as any).RED = {
        nodes: { registerType: (_: string, value: any) => { definition = value; } },
        editor: { createEditor: () => editor },
    };
    const node: any = {};
    try {
        registerTypeScriptConfigNode();
        definition.oneditprepare.call(node);
        change();
        t.mock.timers.tick(500);
        assert.equal(responses.length, 2);
        assert.ok(aborted.has(0), 'the first request is aborted when the second starts');
        responses[1]({ errors: [], warnings: [] });
        await settle();
        responses[0]({ errors: [], warnings: [] });
        await settle();
        assert.equal(renders, 1);
        change();
        t.mock.timers.tick(500);
        change(); // This pending timer must be cancelled on close.
        definition.oneditcancel.call(node);
        assert.ok(aborted.has(2), 'closing aborts the request in flight');
        responses[2]({ errors: [], warnings: [] });
        await settle();
        t.mock.timers.tick(500);
        assert.equal(renders, 1);
        assert.equal(responses.length, 3);
    } finally {
        node.stopWarnings?.();
        delete (globalThis as any).$;
        delete (globalThis as any).window;
        delete (globalThis as any).RED;
        t.mock.timers.reset();
    }
});
