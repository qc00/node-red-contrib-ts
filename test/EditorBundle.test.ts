import assert from 'node:assert/strict';
import { it } from 'node:test';
import { loadEditorBundle } from './support/EditorBundle';

it('loads the editor bundle and registers both node types without Monaco being open', () => {
    const { html, nodes, events } = loadEditorBundle();
    assert.deepEqual([...nodes.keys()], ['typescript-config', 'typescript-m']);
    for (const name of nodes.keys()) assert.ok(html.includes(`data-template-name="${name}"`), `dialog template of ${name}`);
    assert.equal(nodes.get('typescript-config').defaults.idleTimeoutSeconds.value, 30);
    assert.ok(events.includes('deploy'));
    assert.equal(typeof nodes.get('typescript-m').oneditprepare, 'function');
});

it('adds no globals to the editor page, which other extensions could overwrite', () => {
    assert.deepEqual(loadEditorBundle().addedGlobals, []);
});

it('closes the edit dialog state when the node is deleted from its dialog', () => {
    const definition = loadEditorBundle().nodes.get('typescript-m');
    let cancelled = 0;
    definition.oneditdelete.call({ _def: definition, dialogSession: { cancel: () => { cancelled++; } } });
    assert.equal(cancelled, 1);
    definition.oneditdelete.call({ _def: definition });
});
