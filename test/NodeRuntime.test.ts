import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';
import { loadEditorBundle } from './support/EditorBundle';

const PACKAGES: Record<string, string> = {
    'node_modules/esm-default/package.json': '{"name":"esm-default","type":"module","exports":{".":{"types":"./index.d.ts","default":"./index.js"}}}',
    'node_modules/esm-default/index.js': 'export default class Client { go() { return "went"; } }\nexport const helper = () => "helped";',
    'node_modules/esm-default/index.d.ts': 'export default class Client { go(): string }\nexport declare const helper: () => string;',
    'node_modules/esm-named/package.json': '{"name":"esm-named","type":"module","exports":{".":{"types":"./index.d.ts","default":"./index.js"}}}',
    'node_modules/esm-named/index.js': 'export function make() { return 5; }',
    'node_modules/esm-named/index.d.ts': 'export declare function make(): number;',
    'node_modules/cjs/package.json': '{"name":"cjs","main":"index.js","types":"index.d.ts"}',
    'node_modules/cjs/index.js': 'module.exports = function cjs(x) { return "cjs:" + x; };\nmodule.exports.parse = s => s.length;',
    'node_modules/cjs/index.d.ts': 'declare function cjs(x: string): string;\ndeclare namespace cjs { function parse(s: string): number; }\nexport = cjs;',
    'node_modules/types-only/package.json': '{"name":"types-only","types":"index.d.ts"}',
    'node_modules/types-only/index.d.ts': 'export interface Shape { side: number }',
};

/** Enough of Node-RED's runtime API for the node module to start nodes and pass messages through them. */
function fakeRed(userDir: string) {
    const types = new Map<string, any>();
    const nodes = new Map<string, any>();
    const localRequire = createRequire(join(userDir, 'package.json'));
    const store = () => { const values = new Map<string, any>(); return { get: (k: string) => values.get(k), set: (k: string, v: any) => values.set(k, v), keys: () => [...values.keys()] }; };
    const flow = store();
    const global = store();
    let generatedIds = 0;
    const RED: any = {
        settings: { userDir },
        log: { info() {}, warn() {}, error() {}, debug() {} },
        events: { on() {} },
        auth: { needsPermission: () => (_req: any, _res: any, next: any) => next() },
        httpAdmin: { get() {}, post() {} },
        _: (key: string, params?: Record<string, string>) => [key, ...Object.values(params || {})].join(' '),
        util: { getSetting: (node: any, name: string) => name === 'NODE_ID' ? node.id : undefined, cloneMessage: structuredClone, generateId: () => `generated${++generatedIds}` },
        import: (specifier: string) => isBuiltin(specifier)
            ? import(specifier)
            : import(pathToFileURL(localRequire.resolve(specifier)).href),
        nodes: {
            registerType: (name: string, constructor: any) => types.set(name, constructor),
            getNode: (id: string) => nodes.get(id),
            createNode(node: any, def: any) {
                const events = new EventEmitter();
                Object.assign(node, {
                    id: def.id, name: def.name, z: def.z, logged: [] as string[], errors: [] as string[],
                    on: events.on.bind(events), emit: events.emit.bind(events),
                    log: (m: string) => node.logged.push(m), warn: (m: string) => node.logged.push(m),
                    error: (m: any) => node.errors.push(String(m?.message || m)), debug() {}, trace() {},
                    status() {}, sent: [] as any[], send: (outputs: any[][]) => node.sent.push(...outputs.flat()),
                    context: () => ({ ...store(), flow, global }),
                });
                nodes.set(def.id, node);
            },
        },
    };
    return { RED, types };
}

describe('the node runtime', () => {
    const userDir = realpathSync(mkdtempSync(join(tmpdir(), 'nr-ts-runtime-')));
    for (const [relativePath, content] of Object.entries(PACKAGES)) {
        mkdirSync(dirname(join(userDir, relativePath)), { recursive: true });
        writeFileSync(join(userDir, relativePath), content);
    }
    writeFileSync(join(userDir, 'package.json'), '{"name":"user-dir","private":true}');
    const { RED, types } = fakeRed(userDir);
    require(join(__dirname, '..', 'dist', 'main.js'))(RED);
    const Config = types.get('typescript-config');
    const TypeScript = types.get('typescript-m');
    new Config({ id: 'cfg', tsconfig: '', idleTimeoutSeconds: '0.2' });
    const started: any[] = [];
    after(async () => {
        for (const node of started) node.emit('close', false, () => {});
        rmSync(userDir, { recursive: true, force: true });
    });

    const start = (def: Record<string, unknown>) => {
        const node = new TypeScript({ id: `n${started.length}`, z: 'flow1', outputs: 1, tsconfig: 'cfg', ...def });
        started.push(node);
        return node;
    };
    const send = (node: any, msg: any) => new Promise<any[]>((resolve, reject) => {
        const sent: any[] = [];
        node.emit('input', { _msgid: 'm1', ...msg }, (outputs: any[][]) => sent.push(...outputs.flat()), (error?: any) => error ? reject(error) : resolve(sent));
    });

    it('runs a module with ES module, CommonJS and type-only imports', async () => {
        const node = start({
            code: [
                'import Client, { helper } from "esm-default";',
                'import * as named from "esm-named";',
                'import cjs from "cjs";',
                'import type { Shape } from "types-only";',
                'import * as path from "node:path";',
                'let starts = 0;',
                'export async function onStart() { starts++; }',
                'export async function onMessage(msg: NodeMessage, node: NodeRedFunctionNode) {',
                '    const shape: Shape = { side: 1 };',
                '    return { payload: [new Client().go(), helper(), named.make(), cjs("x"), cjs.parse("abc"), path.posix.join("a", "b"), shape.side, starts] };',
                '}',
            ].join('\n'),
        });
        const [out] = await send(node, { payload: 0 });
        assert.deepEqual(out.payload, ['went', 'helped', 5, 'cjs:x', 3, 'a/b', 1, 1]);
        assert.deepEqual(node.errors, []);
    });

    it('passes messages on in a new node that was never opened', async () => {
        const node = start({ code: loadEditorBundle().nodes.get('typescript-m').defaults.code.value });
        assert.equal((await send(node, { payload: 'same' }))[0].payload, 'same');
    });

    it('passes nothing on when there is no onMessage, and sends with the per-message node', async () => {
        const silent = start({ code: 'export function onStart() {}\n' });
        assert.deepEqual(await send(silent, {}), []);
        const sender = start({ code: 'export function onMessage(msg: NodeMessage, node: NodeRedFunctionNode) { node.send({ payload: 1 }); node.send({ payload: 2 }); }\n' });
        assert.deepEqual((await send(sender, {})).map(out => out.payload), [1, 2]);
    });

    it('offers the documented members of node, and not the real node or RED', async () => {
        const node = start({ code: 'export function onMessage(msg: NodeMessage, node: NodeRedFunctionNode) { return { json: JSON.stringify(node), own: Reflect.ownKeys(node), red: "RED" in node }; }\n' });
        const [out] = await send(node, {});
        assert.deepEqual([JSON.parse(out.json), out.own, out.red], [{ id: node.id, outputCount: 1 }, [], false]);
    });

    it('calls close listeners with the node the code sees, and with done when they declare it', async () => {
        const node = start({ code: [
            'node.on("close", function (this: unknown) { global.set("closed", [this === node]); });',
            'node.on("close", function (this: unknown, done: () => void) { global.set("closedAsync", [this === node]); done(); } as () => void);',
            'export function onMessage(msg: NodeMessage) { return msg; }',
        ].join('\n') });
        const listeners: any[] = [];
        node.on = (event: string, listener: any) => { listeners.push([event, listener]); };
        await send(node, {});
        assert.deepEqual(listeners.map(([event, listener]) => [event, listener.length]), [['close', 0], ['close', 1]]);
        let done = 0;
        for (const [, listener] of listeners) listener.call(node, () => { done++; });
        assert.deepEqual([node.context().global.get('closed'), node.context().global.get('closedAsync'), done], [[true], [true], 1]);
    });

    it('offers only the utilities of RED, with the settings of the node itself', async () => {
        const node = start({ code: 'export function onMessage(msg: NodeMessage) { return { members: Object.keys(RED), setting: RED.util.getSetting({ id: "other" }, "NODE_ID"), env: env.get("NODE_ID") }; }\n' });
        const [out] = await send(node, {});
        assert.deepEqual([out.members, out.setting, out.env], [['util'], node.id, node.id]);
    });

    for (const useVm of [false, true]) {
        it(`sends like the function node ${useVm ? 'in vm mode' : 'in function mode'}`, async () => {
            const node = start({
                useVm,
                code: [
                    'const kept = { payload: "first" };',
                    'export function onStart() { node.send([{ payload: "a" }, { payload: "b" }]); node.send({ payload: "c", _msgid: "old" }); }',
                    'export function onMessage(msg: NodeMessage, node: NodeRedFunctionNode) {',
                    '    if (msg.returnText) return "text" as any;',
                    '    node.send([kept, [{ payload: "second" }, 5 as any, Buffer.from("x") as any]]);',
                    '    node.send(kept, false);',
                    '    kept.payload = "changed";',
                    '    return kept;',
                    '}',
                ].join('\n'),
            });
            const sent = await send(node, {});
            assert.deepEqual(sent.map(msg => msg.payload), ['first', 'second', 'changed', 'changed']);
            assert.ok(sent.every(msg => msg._msgid === 'm1'));
            assert.equal(sent[2], sent[3]);

            const [a, b, c] = node.sent.map((msg: any) => msg._msgid);
            assert.match(a, /^generated/);
            assert.equal(a, b);
            assert.match(c, /^generated/);
            assert.notEqual(a, c);

            assert.deepEqual(await send(node, { returnText: true }), []);
            const nonMessage = 'node-red:function.error.non-message-returned';
            assert.deepEqual(node.errors, [`${nonMessage} number`, `${nonMessage} Buffer`, `${nonMessage} string`]);
        });
    }

    it('runs the same code in vm mode and applies its timeout', async () => {
        const node = start({ useVm: true, timeout: 1, code: 'import cjs from "cjs";\nexport function onMessage(msg: NodeMessage) { if (msg.loop) while (true) {} return { payload: cjs("vm") }; }\n' });
        const [out] = await send(node, {});
        assert.equal(out.payload, 'cjs:vm');
        await assert.rejects(send(node, { loop: true }), /timed out/);
    });

    it('runs onStop of a node closed while it was still compiling, without reporting an error', async () => {
        const node = start({ code: 'export function onStart() { flow.set("phase", "started"); }\nexport function onStop() { flow.set("phase", "stopped"); }\n' });
        node.emit('close', false, () => {});
        for (let i = 0; i < 100 && node.context().flow.get('phase') !== 'stopped'; i++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(node.context().flow.get('phase'), 'stopped');
        assert.deepEqual(node.errors, []);
    });

    for (const useVm of [false, true]) {
        it(`finishes closing after onStop, which knows whether the node was removed, ${useVm ? 'in vm mode' : 'in function mode'}`, async () => {
            const code = 'export async function onStop(removed: boolean) { await new Promise(resolve => setTimeout(resolve, 20)); flow.set("stopped", removed); if (removed) throw new Error("late"); }\n';
            for (const removed of [false, true]) {
                const node = start({ useVm, code });
                await new Promise<void>(done => node.emit('close', removed, done));
                assert.equal(node.context().flow.get('stopped'), removed);
                assert.equal(node.errors.length, removed ? 1 : 0);
            }
        });
    }

    it('fails the config node with an invalid tsconfig, and every node using it', async () => {
        const config = new Config({ id: 'invalid', tsconfig: '{ "compilerOptions": { "strictt": true } }', idleTimeoutSeconds: '0.2' });
        const node = start({ tsconfig: 'invalid', code: 'export function onMessage(msg: NodeMessage) { return msg; }\n' });
        assert.deepEqual(await send(node, {}), []);
        assert.match(config.errors.join('\n'), /tsconfig has errors: .*Unknown compiler option 'strictt'/);
        assert.match(node.errors.join('\n'), /Compilation error: .*tsconfig has errors/);
    });

        it('fails only when the code uses a module that cannot be loaded', async () => {
        const typeOnly = start({ code: 'import type { Missing } from "not-installed";\nexport function onMessage(msg: NodeMessage) { const m: Missing | undefined = undefined; return msg; }\n' });
        assert.equal((await send(typeOnly, { payload: 'ok' }))[0].payload, 'ok');
        const used = start({ code: 'import missing from "not-installed";\nexport function onMessage(msg: NodeMessage) { return missing; }\n' });
        await send(used, {});
        assert.match(used.errors.join('\n'), /Failed to load module 'not-installed'/);
    });
});
