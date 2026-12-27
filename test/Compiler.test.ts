import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { transpileNodeCode } from '../src/runtime/code-runner';
import { Compiler } from '../src/runtime/compiler-interface';
import { resolveCompilerOptions } from '../src/runtime/compiler-options';
import { DeployTypeChecker } from '../src/runtime/deploy-type-checker';
import { TypeCheckFixture } from './support/TypeCheckFixture';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('Compiler', () => {
    const packages = new TypeCheckFixture();
    const compilers: Compiler[] = [];
    const newService = () => {
        const log: string[] = [];
        const client = new Compiler(packages.userDir, { info: m => { log.push(m); }, warn: m => { log.push(m); } });
        compilers.push(client);
        const resolve = (tsconfig: string | undefined) => client.useWithRestart(c => resolveCompilerOptions(c, tsconfig, packages.userDir));
        const typeChecker = new DeployTypeChecker(packages.userDir);
        const service = {
            resolveCompilerOptions: resolve,
            transpile: async (code: string, tsconfig: string | undefined) => {
                const { emitOptions } = await resolve(tsconfig);
                return client.useWithRestart(c => transpileNodeCode(c, code, emitOptions, packages.userDir));
            },
            typeCheck: async (rev: string, targets: { instanceId: string; definition: any; tsconfig: string | undefined }[], progress: any) => {
                const resolved = await Promise.all(targets.map(async ({ tsconfig, ...target }) => ({ ...target, compilerOptions: await resolve(tsconfig) })));
                return client.useWithRestart(c => typeChecker.check(c, rev, resolved, progress));
            },
        };
        return { client, log, service };
    };
    const count = (log: string[], text: string) => log.filter(line => line.includes(text)).length;
    after(async () => {
        for (const client of compilers) await client.shutdown();
        await packages.dispose();
    });

    it('transpiles a module to CommonJS and lists its run-time imports', async () => {
        const { service, log } = newService();
        const transpiled = await service.transpile([
            'import type { Opts } from "esmlib";',
            'import Client from "esmlib";',
            'import * as path from "node:path";',
            'export type { Cfg } from "nodef";',
            '// a comment',
            'export async function onMessage(msg: any) { const a: number = 1; enum E { A } return a + E.A + path.sep.length; }',
        ].join('\n'), '{ "compilerOptions": { "removeComments": true } }');
        assert.deepEqual(transpiled.imports, ['esmlib', 'node:path']);
        assert.deepEqual(transpiled.diagnostics, []);
        assert.doesNotMatch(transpiled.output, /number|a comment|use strict/);
        const exports: any = {};
        const required: string[] = [];
        const require = (specifier: string) => { required.push(specifier); return { __esModule: true, sep: '/' }; };
        new Function('exports', 'module', 'require', transpiled.output)(exports, { exports }, require);
        assert.deepEqual(required, ['node:path'], 'an import whose binding is unused is dropped');
        assert.equal(await exports.onMessage({}), 2);
        assert.match((await service.transpile('const b: string = ;', undefined)).diagnostics.join('\n'), /^Line 1:19: Expression expected\.$/);
        assert.equal(count(log, 'TypeScript compiler started in'), 1);
    });

    it('answers a transpile while a type check is running', async () => {
        const { service } = newService();
        const order: string[] = [];
        const definition = { id: 'n', flowId: 'flow1', code: 'export function onMessage(msg: NodeMessage) { return msg; }\n' };
        let transpile!: Promise<unknown>;
        const check = service.typeCheck('rev1', [{ instanceId: 'n', definition, tsconfig: undefined }], { info: () => {
            transpile ??= service.transpile('const x: number = 2;', undefined).then(() => order.push('transpile'));
        }, nodeLog() {}, nodeWarn() {}, nodeReport() {} }).then(() => order.push('check'));
        await check;
        await transpile;
        assert.deepEqual(order, ['transpile', 'check']);
    });

    it('stops the idle compiler after the configured time and starts a new one on demand', async () => {
        const { client, service, log } = newService();
        client.registerSettings('config', { keepAlive: false, idleTimeoutSeconds: 0.05 });
        await service.transpile('1', undefined);
        await wait(300);
        assert.equal(count(log, 'stopped after 0.05s idle'), 1);
        await service.transpile('2', undefined);
        assert.equal(count(log, 'TypeScript compiler started in'), 2);
    });

    it('keeps the compiler when a config asks for it', async () => {
        const { client, service, log } = newService();
        client.registerSettings('a', { keepAlive: false, idleTimeoutSeconds: 0.05 });
        client.registerSettings('b', { keepAlive: true, idleTimeoutSeconds: 0.05 });
        await service.transpile('1', undefined);
        await wait(300);
        assert.equal(count(log, 'stopped after'), 0);
    });

    it('parses tsconfigs and type-checks again after the compiler process was killed', async () => {
        const { client, service, log } = newService();
        client.registerSettings('config', { keepAlive: true, idleTimeoutSeconds: 30 });
        await service.resolveCompilerOptions('');
        await client.useFailingFast(async compiler => { process.kill((compiler.api as any).client.process.pid, 'SIGKILL'); });
        await wait(200);
        const resolved = await service.resolveCompilerOptions('{ "compilerOptions": { "strict": true } }');
        assert.equal(resolved.options.strict, true);
        const definition = { id: 'n', flowId: 'flow1', code: 'export function onMessage(msg: NodeMessage) { return msg; }\n' };
        await service.typeCheck('rev1', [{ instanceId: 'n', definition, tsconfig: undefined }], { info() {}, nodeLog() {}, nodeWarn() {}, nodeReport() {} });
        assert.equal(count(log, 'TypeScript compiler process stopped unexpectedly'), 1);
        assert.equal(count(log, 'TypeScript compiler started in'), 2);
    });

    for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
        // On SIGTERM the compiler stays up for a while but fails every request.
        it(`still transpiles after the compiler process got ${signal}`, async () => {
            const { client, service, log } = newService();
            const { emitOptions } = await service.resolveCompilerOptions(undefined);
            const kill = () => client.useFailingFast(async compiler => { process.kill((compiler.api as any).client.process.pid, signal); });
            await kill();
            await wait(200);
            const transpiled = await client.useWithRestart(c => transpileNodeCode(c, 'const y: number = 3;', emitOptions, packages.userDir));
            assert.match(transpiled.output, /const y = 3;/);
            assert.equal(count(log, 'TypeScript compiler started in'), 2);
            await kill();
            await wait(200);
            assert.equal((await service.resolveCompilerOptions('{ "compilerOptions": { "strict": true } }')).options.strict, true);
            assert.equal(count(log, 'TypeScript compiler started in'), 3);
        });
    }
});
