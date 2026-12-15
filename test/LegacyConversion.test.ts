import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { convertLegacyNode, LegacyNodeSections } from '../src/legacy-conversion';
import { EditorProgramFixture } from './support/EditorProgramFixture';
import { STRICT, TypeCheckFixture } from './support/TypeCheckFixture';

describe('converting a four-section node', () => {
    const packages = new TypeCheckFixture();
    after(async () => { await packages.dispose(); });
    const convertLegacy = (sections: LegacyNodeSections) => packages.compiler.useWithRestart(c => convertLegacyNode(c, sections, packages.userDir));

    const legacy = {
        libs: [
            { var: 'Client', module: 'esmlib' }, { var: 'nodef', module: 'nodef' }, { var: 'cjslib', module: 'cjslib' },
            { var: 'path', module: 'path' }, { var: 'missing', module: 'not-installed' }, { var: 'bad name', module: 'nodef' },
        ],
        declare: 'interface Reading { at: number }',
        initialize: 'flow.set("start", Date.now());',
        func: '\nconst reading: Reading = { at: nodef.make({ b: "" }) };\nconst c = new Client({ a: 1 });\nif (c) {\n    node.status({ text: `${c.go()}\n  ${cjslib("x").ok}\n` + path.sep });\n}\n\nreturn msg;\n',
        finalize: '\n  \n',
    };

    it('imports each lib the way default || module resolved it and indents the sections as handler bodies', async () => {
        const code = await convertLegacy(legacy);
        assert.equal(code, [
            'import Client from "esmlib";',
            'import * as nodef from "nodef";',
            'import cjslib from "cjslib";',
            'import * as path from "path";',
            'import * as missing from "not-installed";',
            '',
            'interface Reading { at: number }',
            '',
            'export async function onStart() {',
            '    flow.set("start", Date.now());',
            '}',
            '',
            'export async function onMessage(msg: NodeMessage, node: NodeRedFunctionNode): Promise<NodeRedSendable | void> {',
            '    const reading: Reading = { at: nodef.make({ b: "" }) };',
            '    const c = new Client({ a: 1 });',
            '    if (c) {',
            '        node.status({ text: `${c.go()}',
            '  ${cjslib("x").ok}',
            '` + path.sep });',
            '    }',
            '',
            '    return msg;',
            '}',
            '',
        ].join('\n'));
    });

    it('gives no code for a node without any', async () => {
        assert.equal(await convertLegacy({ libs: [], declare: '', initialize: ' ', func: '', finalize: '\n' }), '');
    });

    it('gives code that passes the deploy-time check and the editor\'s compiler', async () => {
        const code = await convertLegacy({ ...legacy, libs: legacy.libs.slice(0, 4) });
        packages.addNode({ id: 'converted', code }, STRICT);
        await packages.check();
        assert.equal(packages.warningsOf('converted'), '');
        const editor = await EditorProgramFixture.create(packages, { userDir: packages.userDir, tsconfig: STRICT, code });
        assert.deepEqual(editor.bodyDiagnostics(), []);
    });
});
