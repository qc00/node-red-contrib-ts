import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectCodeTypeFiles } from '../src/runtime/module-types';
import { TypeCheckFixture } from './support/TypeCheckFixture';

describe('collectCodeTypeFiles', () => {
    const packages = new TypeCheckFixture();
    after(async () => { await packages.dispose(); });
    const collect = (code: string) => packages.compiler.useFailingFast(c => collectCodeTypeFiles(c, code, packages.userDir));
    const paths = async (moduleName: string) => (await collect(`import ${JSON.stringify(moduleName)};\n`)).files.map(file => file.path).sort();

    it('lists the imports, telling run-time imports from type-only ones', async () => {
        const result = await collect([
            'import type { Opts } from "esmlib";',
            'import Client from "esmlib";',
            'import { type Cfg } from "nodef";',
            'export type { Result } from "cjslib";',
            'export * from "@scope/srclib/metrics.mjs";',
            'const notAnImport = "import x from \'fake\'";',
        ].join('\n'));
        assert.deepEqual(result.imports, {
            runtime: ['esmlib', 'nodef', '@scope/srclib/metrics.mjs'],
            all: ['esmlib', 'nodef', 'cjslib', '@scope/srclib/metrics.mjs'],
        });
        assert.deepEqual(result.untyped, []);
    });

    it('reports missing packages as untyped and reads no files for built-ins', async () => {
        const result = await collect('import * as fs from "node:fs/promises";\nimport missing from "does-not-exist";\n');
        assert.deepEqual(result.untyped, ['does-not-exist']);
        assert.deepEqual(result.files, []);
        assert.ok(result.builtinModules.includes('fs/promises') && result.builtinModules.includes('stream'));
    });

    it('returns a package\'s own typings with its package.json', async () => {
        assert.deepEqual(await paths('esmlib'), ['node_modules/esmlib/index.d.mts', 'node_modules/esmlib/package.json']);
        assert.deepEqual(await paths('cjslib'), ['node_modules/cjslib/index.d.ts', 'node_modules/cjslib/package.json']);
    });

    it('falls back to @types and follows relative imports', async () => {
        assert.deepEqual(await paths('typedonly'), [
            'node_modules/@types/typedonly/extra.d.ts',
            'node_modules/@types/typedonly/index.d.ts',
            'node_modules/@types/typedonly/package.json',
        ]);
    });

    it('returns TypeScript sources of a package that ships them next to its JavaScript', async () => {
        assert.deepEqual(await paths('@scope/srclib/metrics.mjs'), [
            'node_modules/@scope/srclib/metrics.mts',
            'node_modules/@scope/srclib/package.json',
            'node_modules/@scope/srclib/shared.mts',
        ]);
    });

    it('serves a symlinked package under its node_modules path, including subpath exports', async () => {
        const target = join(packages.userDir, 'linked-source');
        mkdirSync(target);
        writeFileSync(join(target, 'package.json'), '{"name":"linked","types":"index.d.ts"}');
        writeFileSync(join(target, 'index.d.ts'), 'export declare const linked: number;');
        symlinkSync(target, join(packages.userDir, 'node_modules', 'linked'), 'dir');
        assert.deepEqual(await paths('linked'), ['node_modules/linked/index.d.ts', 'node_modules/linked/package.json']);
        assert.deepEqual(await paths('@local/rxnr/Metric.js'), ['node_modules/@local/rxnr/dist/Metric.d.ts', 'node_modules/@local/rxnr/package.json']);
    });

    it('returns nothing for paths outside node_modules', async () => {
        assert.deepEqual(await paths('../../etc/passwd'), []);
        assert.deepEqual(await paths('./node_modules/../../x'), []);
    });
});
