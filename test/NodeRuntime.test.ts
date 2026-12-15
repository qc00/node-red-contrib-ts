import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';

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
    const RED: any = {
        settings: { userDir },
        log: { info() {}, warn() {}, error() {}, debug() {} },
        events: { on() {} },
        auth: { needsPermission: () => (_req: any, _res: any, next: any) => next() },
        httpAdmin: { get() {}, post() {} },
        util: { getSetting: () => undefined },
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
                    status() {}, send() {},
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
    require(join(__dirname, '..', 'dist', 'typescript.js'))(RED);
    const Config = types.get('typescript-config');
    const TypeScript = types.get('typescript');
    new Config({ id: 'cfg', tsconfig: '', idleTimeoutSeconds: '0.2' });
    const started: any[] = [];
    after(async () => {
        for (const node of started) node.emit('close');
        rmSync(userDir, { recursive: true, force: true });
    });

    const start = (def: Record<string, unknown>) => {
        const node = new TypeScript({ id: `n${started.length}`, z: 'flow1', outputs: 1, tsconfig: 'cfg', ...def });
        started.push(node);
        return node;
    };
    const send = (node: any, msg: any) => new Promise<any[]>((resolve, reject) => {
        const sent: any[] = [];
        // Node-RED's send takes one entry per output.
        node.emit('input', { _msgid: 'm1', ...msg }, (outputs: any[]) => sent.push(outputs[0]), (error?: any) => error ? reject(error) : resolve(sent));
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

    it('converts a four-section node at start so its libs keep the values default || module gave them', async () => {
        const libs = [{ var: 'Client', module: 'esm-default' }, { var: 'named', module: 'esm-named' }, { var: 'cjs', module: 'cjs' }];
        const node = start({
            libs,
            declare: 'type Out = string;',
            initialize: 'flow.set("started", true);',
            func: 'const out: Out = [new Client().go(), named.make(), cjs("y"), flow.get("started")].join(",");\nreturn { payload: out };',
            finalize: '',
        });
        const [out] = await send(node, {});
        assert.equal(out.payload, 'went,5,cjs:y,true');
        const old = await Promise.all(libs.map(async lib => { const m: any = await RED.import(lib.module); return m.default || m; }));
        assert.equal([new old[0]().go(), old[1].make(), old[2]('y'), true].join(','), out.payload);
        assert.deepEqual(node.errors, []);
    });

    it('passes nothing on when there is no onMessage, and sends with the per-message node', async () => {
        const silent = start({ code: 'export function onStart() {}\n' });
        assert.deepEqual(await send(silent, {}), []);
        const sender = start({ code: 'export function onMessage(msg: NodeMessage, node: NodeRedFunctionNode) { node.send({ payload: 1 }); node.send({ payload: 2 }); }\n' });
        assert.deepEqual((await send(sender, {})).map(out => out.payload), [1, 2]);
    });

    it('runs the same code in vm mode and applies its timeout', async () => {
        const node = start({ useVm: true, timeout: 1, code: 'import cjs from "cjs";\nexport function onMessage(msg: NodeMessage) { if (msg.loop) while (true) {} return { payload: cjs("vm") }; }\n' });
        const [out] = await send(node, {});
        assert.equal(out.payload, 'cjs:vm');
        await assert.rejects(send(node, { loop: true }), /timed out/);
    });

    it('runs onStop of a node closed while it was still compiling, without reporting an error', async () => {
        const node = start({ code: 'export function onStart() { flow.set("phase", "started"); }\nexport function onStop() { flow.set("phase", "stopped"); }\n' });
        node.emit('close');
        for (let i = 0; i < 100 && node.context().flow.get('phase') !== 'stopped'; i++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.equal(node.context().flow.get('phase'), 'stopped');
        assert.deepEqual(node.errors, []);
    });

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
