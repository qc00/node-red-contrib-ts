import assert from 'node:assert/strict';
import { it } from 'node:test';

/** The parts of Monaco's TypeScript defaults that `configMonaco` uses. */
function fakeLanguageDefaults() {
    const libs: Record<string, { content: string }> = {};
    const listeners: (() => void)[] = [];
    return {
        getExtraLibs: () => ({ ...libs }),
        addExtraLib(content: string, uri: string) {
            libs[uri] = { content };
            for (const listener of listeners) listener();
        },
        onDidExtraLibsChange: (listener: () => void) => { listeners.push(listener); },
        setDiagnosticsOptions() {},
    };
}

it('copies Node-RED\'s Node typings to TypeScript when they arrive after the editor is configured', async () => {
    const javascriptDefaults = fakeLanguageDefaults();
    const typescriptDefaults = fakeLanguageDefaults();
    const model = { uri: { path: '/ts-1.mts' }, getLanguageId: () => 'typescript' };
    (globalThis as any).window = {
        monaco: {
            languages: { typescript: { javascriptDefaults, typescriptDefaults }, registerCompletionItemProvider() {} },
        },
    };
    const { configMonaco } = await import('../src/editor/monaco');
    configMonaco({ getModel: () => model });

    const timers = 'file://types/node/timers/index.d.ts';
    javascriptDefaults.addExtraLib('declare function clearTimeout(id: any): void;', timers);
    javascriptDefaults.addExtraLib('declare const old: any;', 'file://types/node-red/func/index.d.ts');
    assert.equal(typescriptDefaults.getExtraLibs()[timers]?.content, 'declare function clearTimeout(id: any): void;');
    assert.equal(typescriptDefaults.getExtraLibs()['file://types/node-red/func/index.d.ts'], undefined);
});
