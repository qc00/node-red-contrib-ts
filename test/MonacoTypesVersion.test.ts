import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { it } from 'node:test';

it('uses the types of the Monaco version that Node-RED ships', () => {
    const nodeRed = createRequire(join(__dirname, '../package.json')).resolve('node-red');
    const editorApi = createRequire(nodeRed).resolve('@node-red/editor-api');
    const editorClient = dirname(createRequire(editorApi).resolve('@node-red/editor-client'));
    const bundle = readFileSync(join(editorClient, 'public/vendor/monaco/dist/editor.js'), 'utf8');
    const bundledVersion = /"version",\{get:function\(\)\{return"([^"]+)"\}\}/.exec(bundle)?.[1];
    const { devDependencies } = JSON.parse(readFileSync(join(__dirname, '../package.json'), 'utf8'));
    assert.equal(devDependencies['@qc00/monaco-editor-types'], bundledVersion);
});
