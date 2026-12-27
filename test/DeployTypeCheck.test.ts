import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { NODE_RED_HANDLER_SIGNATURES } from '../src/shared/declarations';
import { STRICT, TypeCheckFixture } from './support/TypeCheckFixture';

/** A module whose `onMessage` body starts on line 2, after `prefix` lines. */
const withOnMessage = (body: string, prefix = '') =>
    `${prefix}${NODE_RED_HANDLER_SIGNATURES.onMessage} {\n${body}\n}\n`;

describe('deploy type check', () => {
    const fixtures: TypeCheckFixture[] = [];
    const fixture = () => { const f = new TypeCheckFixture(); fixtures.push(f); return f; };
    after(async () => { await Promise.all(fixtures.map(f => f.dispose())); });

    it('types imports the way Node loads them', async () => {
        const f = fixture();
        f.addNode({
            id: 'ok',
            code: [
                'import Client, { type Opts } from "esmlib";',
                'import * as nodef from "nodef";',
                'import cjslib from "cjslib";',
                'import * as path from "path";',
                'import * as fs from "fs/promises";',
                'import type { Unit } from "@scope/srclib/shared.mjs";',
                'export async function onStart() { const c = new Client({ a: 1 }); const s: string = c.go(); }',
                withOnMessage([
                    'const o: Opts = { a: 2 };',
                    'const n: number = nodef.make({ b: "" }); const cfg: nodef.Cfg = { b: "x" };',
                    'const r: cjslib.Result = cjslib("x"); cjslib.parse("y").ok;',
                    'const pp: path.ParsedPath = path.parse(path.join("a", "b"));',
                    'const text: string = await fs.readFile("a", "utf8");',
                    'const u: Unit = { scale: 1 };',
                    'return msg;',
                ].join('\n')),
            ].join('\n'),
        }, STRICT);
        f.addNode({
            id: 'bad',
            code: 'import Client from "esmlib";\nimport * as nodef from "nodef";\n' + withOnMessage('Client.helper({ a: 1 });\nnodef.make({ b: 1 });'),
        }, STRICT);
        await f.check();
        assert.equal(f.warningsOf('ok'), '');
        assert.match(f.warningsOf('bad'), /\[Code 4:8\] TS2339: Property 'helper' does not exist/);
        assert.match(f.warningsOf('bad'), /\[Code 5:14\] TS2322/);
        assert.match(f.warningsOf('bad'), /found 2 problem/);
    });

    it('reads a type-only import from a subpath of a linked local package', async () => {
        const f = fixture();
        f.addNode({
            id: 'writer',
            code: 'import type { Metric } from "@local/rxnr/Metric.js";\ndeclare const reading: Metric<number>;\n' + withOnMessage('flow.set("pv2InputVolt", reading);\nflow.set("pv2InputWatts", reading);'),
        }, STRICT);
        f.addNode({
            id: 'reader',
            code: withOnMessage('const metrics = flow.get(["pv2InputVolt", "pv2InputWatts", "untracked"]);\nconst v: number | undefined = metrics[0]?.latestSince(0);\nconst wrong: string | undefined = metrics[1]?.val;\nmetrics[2].anything;'),
        }, STRICT);
        await f.check();
        assert.equal(f.warningsOf('writer'), '');
        const reader = f.warningsOf('reader');
        assert.match(reader, /\[Code 4:7\] TS2322: Type 'number \| undefined' is not assignable to type 'string \| undefined'/);
        assert.match(reader, /found 1 problem/);
    });

    it('keeps the explicit element type of get(keys[]) and any for a non-literal key list', async () => {
        const f = fixture();
        f.addNode({ id: 'writer', code: withOnMessage('flow.set("count", 1);') }, STRICT);
        f.addNode({
            id: 'reader',
            code: withOnMessage([
                'const explicit: (string | undefined)[] = flow.get<string>(["count"]);',
                'const keys: string[] = ["count"]; const loose = flow.get(keys); loose[0].anything;',
                'const [count] = flow.get(["count"]); count.toFixed();',
            ].join('\n')),
        }, STRICT);
        await f.check();
        const reader = f.warningsOf('reader');
        assert.match(reader, /\[Code 4:38\] TS18048: 'count' is possibly 'undefined'/);
        assert.match(reader, /found 1 problem/);
    });

    it('reports locations in the code and ignores generated code', async () => {
        const f = fixture();
        f.addNode({
            id: 'n',
            code: 'interface Shape { side: number }\nconst broken: Shape = { side: "x" };\nexport async function onStart() {\n  node.status({ fill: "purple" });\n}\n',
        }, '{ "compilerOptions": { "strict": true, "noUnusedLocals": true } }');
        await f.check();
        const warnings = f.warningsOf('n');
        assert.match(warnings, /\[Code 2:25\] TS2322/);
        assert.match(warnings, /\[Code 4:17\] TS2322/);
        assert.match(warnings, /\[Code 2:7\] TS6133: 'broken' is declared but its value is never read/);
        assert.match(warnings, /found 3 problem/);
    });

    it('reports exported handlers that do not fit', async () => {
        const f = fixture();
        f.addNode({ id: 'n', code: 'export function onMessage(msg: NodeMessage, node: number) {}\nexport const onStop = 1;\n' }, STRICT);
        f.addNode({ id: 'none', code: 'const helper = 1;\n' }, STRICT);
        await f.check();
        assert.match(f.warningsOf('n'), /\[exports\] TS\d+: [^\n]*onMessage/);
        assert.equal(f.warningsOf('none'), '');
    });

    it('lets onMessage return on some paths only under noImplicitReturns', async () => {
        const f = fixture();
        f.addNode({ id: 'n', code: withOnMessage('if (msg.payload) return msg;') }, '{ "compilerOptions": { "strict": true, "noImplicitReturns": true } }');
        await f.check();
        assert.equal(f.warningsOf('n'), '');
    });

    it('reports problems of the program itself to its nodes', async () => {
        const f = fixture();
        f.addNode({ id: 'n', code: withOnMessage('return msg;') }, '{ "compilerOptions": { "types": ["node", "not-installed"] } }');
        await f.check();
        assert.match(f.warningsOf('n'), /\[tsconfig\] TS2688: Cannot find type definition file for 'not-installed'/);
    });

    it('types get from the set calls of every node on the flow', async () => {
        const f = fixture();
        f.addNode({ id: 'writer', code: withOnMessage('flow.set("count", 1);\nglobal.set("who", { name: "x", tags: ["a"] });\ncontext.set("mine", true);\nreturn msg;') }, STRICT);
        f.addNode({
            id: 'reader',
            code: withOnMessage([
                'const c = flow.get("count");',
                'c.toFixed();',
                'flow.get("count")!.toFixed();',
                'context.flow.get("count")!.nope;',
                'const who = global.get("who"); if (who) { who.tags.map(t => t.length); who.missing; }',
                'const untracked: string = flow.get("something-else");',
                'const mine: number = context.get("mine");',
                'const overridden = flow.get<string>("count"); const fresh = flow.get<string>("fresh");',
                'return msg;',
            ].join('\n')),
        }, STRICT);
        f.addNode({ id: 'other-flow', flowId: 'flow2', code: withOnMessage('const c: string | undefined = flow.get("count");\nreturn msg;') }, STRICT);
        await f.check();
        assert.equal(f.warningsOf('writer'), '');
        const reader = f.warningsOf('reader');
        assert.match(reader, /\[Code 3:1\] TS18048: 'c' is possibly 'undefined'/);
        assert.doesNotMatch(reader, /Code 4:/);
        assert.match(reader, /\[Code 5:28\] TS2339: Property 'nope' does not exist on type 'number'/);
        assert.match(reader, /\[Code 6:\d+\] TS2339: Property 'missing'/);
        assert.match(reader, /\[Code 7:7\] TS2322: Type 'string \| undefined' is not assignable to type 'string'/);
        assert.match(reader, /\[Code 8:\d+\] TS\d+/);
        assert.doesNotMatch(reader, /Code 9:/);
        assert.match(reader, /found 5 problem/);
        assert.equal(f.warningsOf('other-flow'), '');

        assert.deepEqual(JSON.parse(JSON.stringify(f.service.registry)), {
            rev: 'rev1',
            node: { writer: { mine: { writer: 'boolean' } } },
            flow: { flow1: { count: { writer: 'number' } } },
            global: { who: { writer: '{ name: string; tags: string[]; }' } },
        });
    });

    it('reads a key set with different types as a union that needs narrowing', async () => {
        const f = fixture();
        f.addNode({ id: 'a', code: withOnMessage('flow.set("u", { kind: "a" as const, x: 1 });') }, STRICT);
        f.addNode({ id: 'b', code: withOnMessage('flow.set("u", { kind: "b" as const, y: "s" });') }, STRICT);
        f.addNode({
            id: 'reader',
            code: withOnMessage('const u = flow.get("u")!;\nu.kind;\nu.x;\nif (u.kind === "a") u.x.toFixed(); else u.y.trim();'),
        }, STRICT);
        await f.check();
        const reader = f.warningsOf('reader');
        assert.match(reader, /\[Code 4:3\] TS2339: Property 'x' does not exist/);
        assert.match(reader, /found 1 problem/);
    });

    it('downgrades a type that only its own node can name', async () => {
        const f = fixture();
        f.addNode({ id: 'writer', code: withOnMessage('const v: Local = { n: 1 };\nflow.set("loc", v);\nflow.set("ok", 1);', 'interface Local { n: number }\n') }, STRICT);
        f.addNode({ id: 'reader', code: withOnMessage('flow.get("loc")!.anything;') }, STRICT);
        await f.check();
        assert.match(f.warningsOf('writer'), /flow key "loc" cannot be named outside this node/);
        assert.equal(f.warningsOf('reader'), '');
        assert.deepEqual(f.service.registry.keyTypesFor('reader', 'flow1').flow, { loc: 'any', ok: 'number' });
    });

    it('lets other nodes read types declared in module files', async () => {
        const f = fixture();
        f.addNode({
            id: 'writer',
            code: withOnMessage([
                'const o: Opts = { a: 1 }; flow.set("opts", o);',
                'flow.set("result", cjslib("x"));',
                'const u: Unit = { scale: 2 }; flow.set("unit", u);',
            ].join('\n'), 'import type { Opts } from "esmlib";\nimport cjslib from "cjslib";\nimport type { Unit } from "@scope/srclib/shared.mjs";\n'),
        }, STRICT);
        f.addNode({
            id: 'reader',
            code: withOnMessage('const a: string = flow.get("opts")!.a;\nconst ok: string = flow.get("result")!.ok;\nconst s: string = flow.get("unit")!.scale;'),
        }, STRICT);
        await f.check();
        assert.equal(f.warningsOf('writer'), '');
        const reader = f.warningsOf('reader');
        assert.match(reader, /\[Code 2:7\] TS2322: Type 'number' is not assignable to type 'string'/);
        assert.match(reader, /\[Code 3:7\] TS2322: Type 'boolean' is not assignable to type 'string'/);
        assert.match(reader, /\[Code 4:7\] TS2322: Type 'number' is not assignable to type 'string'/);
        assert.match(reader, /found 3 problem/);
    });

    it('ignores set calls on shadowed receivers, other stores and dynamic keys', async () => {
        const f = fixture();
        f.addNode({
            id: 'n',
            code: withOnMessage('const k = "dyn"; flow.set(k, 1); flow.set("stored", 1, "file"); flow.set(["a", "b"], [1, 2]);\n{ const flow = new Map<string, number>(); flow.set("shadow", 1); }'),
        }, STRICT);
        await f.check();
        assert.equal(f.warningsOf('n'), '');
        assert.deepEqual(f.service.registry.keyTypesFor('n', 'flow1'), { node: {}, flow: {}, global: {} });
    });

    it('checks nodes with different options in separate programs', async () => {
        const f = fixture();
        f.addNode({ id: 'loose', code: withOnMessage('function f(a) { return a; }\nflow.set("k", "text");\nconst wrong: number = flow.get("k");') });
        f.addNode({ id: 'strict', code: withOnMessage('function f(a) { return a; }\nconst k: number = flow.get("k")!;') }, STRICT);
        await f.check();
        assert.match(f.warningsOf('loose'), /found 1 problem[^]*\[Code 4:\d+\]/);
        assert.match(f.warningsOf('strict'), /\[Code 2:12\] TS7006/);
        assert.match(f.warningsOf('strict'), /\[Code 3:7\] TS2322/);

        f.addNode({ id: 'loose', code: withOnMessage('flow.set("k", 5);') });
        await f.check('rev2');
        assert.doesNotMatch(f.warningsOf('strict'), /TS2322/);
        assert.match(f.warningsOf('strict'), /found 1 problem/);

        await f.check('rev3');
        assert.equal(f.warningsOf('strict'), '', 'an unchanged report is not repeated');

        f.addNode({ id: 'loose', code: withOnMessage('flow.set("k", "text again");') });
        await f.check('rev4');
        assert.match(f.warningsOf('strict'), /found 2 problem/);
        assert.equal(f.service.registry.rev, 'rev4');
        assert.match(f.log.at(-1)!, /2 node\(s\), 2 program\(s\)/);
    });
});
