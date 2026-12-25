import assert from 'node:assert/strict';
import { afterEach, beforeEach, it } from 'node:test';
import { TypeScriptNodeEditDialogSession } from '../src/editor/dialog-sessions';
import { contextTypeStore } from '../src/editor/context-types';

/** Admin requests by URL; like a jqXHR, aborting rejects with the abort's status text. */
let requests: { url: string; body: any; answer: (value: unknown) => void; aborted: boolean }[];
let formFields: Record<string, unknown>;
let notifications: string[];
let quickInfoAnswers: ((value: unknown) => void)[];
let editorCreationListener: ((editor: any) => void) | undefined;
let extraLibs: Record<string, { content: string }>;

/** Every jQuery method returns the same object, except `val`, which records what the session writes into the form. */
function fakeJQuery(selector: string): any {
    const element = { addEventListener() {}, removeEventListener() {}, contains: () => false };
    const wrapper: any = new Proxy({}, {
        get: (_target, property) => {
            if (property === '0') return element;
            if (property === 'then') return undefined;
            if (property === 'val') return (value?: unknown) => { if (value !== undefined) formFields[selector] = value; return wrapper; };
            return () => wrapper;
        },
    });
    return wrapper;
}

const nodeCodeModel = (text: () => string) => ({
    uri: { path: '/ts-1.mts', toString: () => 'file:///ts-1.mts' }, getLanguageId: () => 'typescript', getValue: text,
});

function fakeCodeEditor(initialText: string) {
    let text = initialText;
    const changeListeners: (() => void)[] = [];
    const editor = {
        type: 'monaco', destroyed: false,
        getValue: () => text,
        setValue(value: string) { text = value; for (const listener of changeListeners) listener(); },
        getModel: () => nodeCodeModel(() => text),
        getSession: () => ({ on: (_event: string, listener: () => void) => changeListeners.push(listener), getAnnotations: () => [] }),
        focus() {}, resize() {},
        destroy() { editor.destroyed = true; },
    };
    return editor;
}

beforeEach(() => {
    requests = [];
    formFields = {};
    notifications = [];
    quickInfoAnswers = [];
    editorCreationListener = undefined;
    extraLibs = {};
    (globalThis as any).$ = Object.assign((selector: string) => fakeJQuery(String(selector)), {
        ajax: (options: any) => {
            const entry = { url: options.url, body: JSON.parse(options.data), answer: (_: unknown) => {}, aborted: false };
            let reject!: (error: unknown) => void;
            const request = Object.assign(new Promise((resolve, rejectRequest) => { entry.answer = resolve; reject = rejectRequest; }), {
                abort: (statusText?: string) => { entry.aborted = true; reject({ statusText }); },
            });
            requests.push(entry);
            return request;
        },
        getJSON: () => ({ done() { return this; }, abort() {} }),
    });
    (globalThis as any).RED = { notify: (message: string) => notifications.push(message), nodes: { version: () => 'rev' } };
    (globalThis as any).window = {
        addEventListener() {}, removeEventListener() {},
        monaco: {
            typescript: {
                typescriptDefaults: { getExtraLibs: () => extraLibs, addExtraLib: (content: string, path: string) => { extraLibs[path] = { content }; }, setDiagnosticsOptions() {} },
                javascriptDefaults: { getExtraLibs: () => ({}), onDidExtraLibsChange() {} },
                getTypeScriptWorker: async () => async () => ({
                    getQuickInfoAtPosition: () => new Promise(resolve => quickInfoAnswers.push(resolve)),
                }),
            },
            languages: { registerCompletionItemProvider() {}, CompletionItemKind: {}, CompletionItemInsertTextRule: {} },
            Range: class {},
            Uri: { parse: (uri: string) => ({ path: new URL(uri).pathname, toString: () => uri }) },
            editor: {
                getModel: () => undefined,
                createModel: (_text: string, _language: string, uri: any) => ({ uri }),
                onDidCreateEditor: (listener: (editor: any) => void) => {
                    editorCreationListener = listener;
                    return { dispose: () => { if (editorCreationListener === listener) editorCreationListener = undefined; } };
                },
            },
        },
    };
});

afterEach(() => {
    delete (globalThis as any).$;
    delete (globalThis as any).RED;
    delete (globalThis as any).window;
});

const settle = () => new Promise(resolve => setImmediate(resolve));
const requestsTo = (route: string) => requests.filter(request => request.url === `typescript-node/${route}`);

function openSession(code: string, legacyToConvert?: Record<string, unknown>) {
    const node: any = { id: 'n1', z: 'f1' };
    const editor = fakeCodeEditor(code);
    const session = new TypeScriptNodeEditDialogSession(node, editor, fakeJQuery('tray'));
    node.dialogSession = session;
    session.open(legacyToConvert);
    return { node, editor, session };
}

it('saves the code with the libs of its runtime imports and closes the session', async () => {
    const { node, editor, session } = openSession('import * as os from "os";');
    requestsTo('module-imports')[0].answer({ runtime: ['os'], all: ['os'] });
    await settle();
    session.save();
    assert.deepEqual(node.libs, [{ var: '', module: 'os' }]);
    assert.equal(formFields['#node-input-code'], 'import * as os from "os";');
    assert.equal(formFields['#node-input-func'], '');
    assert.deepEqual(notifications, []);
    assert.equal(editor.destroyed, true);
    assert.equal(node.dialogSession, undefined);
});

it('aborts the import analysis and the legacy conversion when the dialog is cancelled', async () => {
    const analysing = openSession('import * as os from "os";');
    analysing.session.cancel();
    assert.equal(requestsTo('module-imports')[0].aborted, true);

    const converting = openSession('// Converting...', { func: 'return msg;' });
    converting.session.cancel();
    assert.equal(requestsTo('convert')[0].aborted, true);
    await settle();
    assert.equal(converting.editor.getValue(), '// Converting...');
    assert.deepEqual(notifications, []);
});

it('aborts the typings request when the dialog closes, and ignores typings that arrived just before', async () => {
    const typings = { files: [{ path: 'node_modules/@types/x/index.d.ts', content: 'export {};' }], builtinModules: [], imports: { runtime: ['x'], all: ['x'] }, untyped: [] };
    const closing = openSession('import "x";');
    requestsTo('module-imports')[0].answer({ runtime: ['x'], all: ['x'] });
    await settle();
    closing.session.cancel();
    assert.equal(requestsTo('module-types')[0].aborted, true);

    const answered = openSession('import "x";');
    requestsTo('module-imports')[1].answer({ runtime: ['x'], all: ['x'] });
    await settle();
    requestsTo('module-types')[1].answer(typings);
    answered.session.cancel();
    await settle();
    assert.deepEqual(Object.keys(extraLibs).filter(path => path.includes('@types/x')), []);
});

it('ignores a legacy conversion that arrived just before the dialog closed', async () => {
    const { editor, session } = openSession('// Converting...', { func: 'return msg;' });
    requestsTo('convert')[0].answer({ code: 'export function onMessage(msg) { return msg; }' });
    session.cancel();
    await settle();
    assert.equal(editor.getValue(), '// Converting...');
    assert.deepEqual(requestsTo('module-imports'), []);
});

it('does not apply context types inferred after the dialog closed', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let replacements = 0;
    const original = contextTypeStore.replaceContributor;
    contextTypeStore.replaceContributor = () => { replacements++; };
    try {
        const { session } = openSession('context.set("key", 1);');
        t.mock.timers.tick(800);
        while (!quickInfoAnswers.length) await settle();
        session.cancel();
        quickInfoAnswers[0]({ displayParts: [{ text: 'set<"key">(key: "key", value: number): void' }] });
        await settle();
        assert.equal(replacements, 0);
    } finally {
        contextTypeStore.replaceContributor = original;
        t.mock.timers.reset();
    }
});

it("configures only the expanded editor, once Node-RED has given it its model", () => {
    const { session } = openSession('');
    session.watchExpandedEditor();
    const modelsSet: string[] = [];
    const monacoEditor = (container: string | null) => {
        let model: any;
        let modelChangeListener: (() => void) | undefined;
        return {
            getContainerDomNode: () => ({ closest: (selector: string) => selector === container ? {} : null }),
            getModel: () => model,
            setModel: (value: any) => { model = value; modelsSet.push(`${container}: ${value.uri}`); },
            onDidChangeModel: (listener: () => void) => { modelChangeListener = listener; return { dispose: () => { modelChangeListener = undefined; } }; },
            giveModel(uri: string) { model = { uri: { path: new URL(uri).pathname, toString: () => uri }, getLanguageId: () => 'typescript', getValue: () => '' }; modelChangeListener?.(); },
        };
    };

    const otherExtensionsEditor = monacoEditor('#other');
    editorCreationListener!(otherExtensionsEditor);
    otherExtensionsEditor.giveModel('inmemory://model/7');
    const expanded = monacoEditor('#node-input-js');
    editorCreationListener!(expanded);
    assert.equal(editorCreationListener, undefined, 'stops watching for new editors');
    assert.deepEqual(modelsSet, []);
    expanded.giveModel('inmemory://model/8');
    assert.equal(modelsSet.length, 1);
    assert.match(modelsSet[0], /^#node-input-js: file:\/\/\/ts-.*\.mts$/);
    session.cancel();
});
