import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { TypeCheckFixture } from './support/TypeCheckFixture';

describe('CompilerRuntime.readImports', () => {
    const packages = new TypeCheckFixture();
    after(async () => { await packages.dispose(); });

    it('lists the imports, telling run-time imports from type-only ones', async () => {
        const imports = await packages.compiler.readImports([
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
        const imports = await packages.compiler.readImports('import missing from "does-not-exist";\nimport * as fs from "node:fs";\n');
        assert.deepEqual(imports, { runtime: ['does-not-exist', 'node:fs'], all: ['does-not-exist', 'node:fs'] });
    });
});
