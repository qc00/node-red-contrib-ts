import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { readCodeImports } from '../src/runtime/module-types';
import { TypeCheckFixture } from './support/TypeCheckFixture';

describe('readCodeImports', () => {
    const packages = new TypeCheckFixture();
    const readImports = (code: string) => packages.compiler.useFailingFast(c => readCodeImports(c, code, packages.userDir));
    after(async () => { await packages.dispose(); });

    it('lists the imports, telling run-time imports from type-only ones', async () => {
        const imports = await readImports([
            'import type { Opts } from "esmlib";',
            'import Client from "esmlib";',
            'import { type Cfg } from "nodef";',
            'export type { Result } from "cjslib";',
            'export * from "@scope/srclib/metrics.mjs";',
            'const notAnImport = "import x from \'fake\'";',
        ].join('\n'));
        assert.deepEqual(imports, {
            runtime: ['esmlib', 'nodef', '@scope/srclib/metrics.mjs'],
            all: ['esmlib', 'nodef', 'cjslib', '@scope/srclib/metrics.mjs'],
        });
    });

    it('lists packages that are not installed', async () => {
        const imports = await readImports('import missing from "does-not-exist";\nimport * as fs from "node:fs";\n');
        assert.deepEqual(imports, { runtime: ['does-not-exist', 'node:fs'], all: ['does-not-exist', 'node:fs'] });
    });
});
