import { NODE_RED_ENV_DECLARATION_SOURCE, NODE_RED_HANDLER_SIGNATURES, NODE_RED_SANDBOX_VALUE_DECLARATIONS } from '../shared/declarations';
import type { WithMissing } from '../shared/node-definitions';

export type MonacoTypeScriptApi = typeof Monaco.languages.typescript;

type MonacoLanguages = typeof Monaco.languages;

/** Monaco moved some APIs from `monaco.languages.<prop>` to `monaco.<prop>` */
export function monacoVersionCompatProp<K extends Exclude<keyof MonacoLanguages, keyof typeof Monaco>>(prop: K): MonacoLanguages[K] | undefined {
    const newPlace = window.monaco as Partial<MonacoLanguages> | undefined;
    return newPlace?.[prop] || window.monaco?.languages?.[prop];
}

export function monacoTypeScriptApi(): MonacoTypeScriptApi {
    const api = monacoVersionCompatProp('typescript');
    if (!api) throw new Error(`Monaco TypeScript support is required (${describeMissingMonacoTypeScriptApi()})`);
    return api;
}

export function describeMissingMonacoTypeScriptApi(): string {
    const monaco = window.monaco as WithMissing<typeof window.monaco, 'version'>;
    const configuredEditor = (RED.editor as WithMissing<typeof RED.editor, 'codeEditor'>).codeEditor?.settings?.lib;
    return monaco
        ? `Monaco ${monaco.version || 'of unknown version'} is loaded without its TypeScript language service`
        : `Monaco is not loaded in this page; Node-RED's code editor setting is '${configuredEditor}'`;
}

/** Adds or replaces an extra lib, unless it already has this content: a changed lib re-validates every open model. */
export function setExtraLib(content: string, filePath: string) {
    const tsDefaults = monacoTypeScriptApi().typescriptDefaults;
    if (tsDefaults.getExtraLibs()[filePath]?.content !== content) tsDefaults.addExtraLib(content, filePath);
}

/** Removes extra libs by path; Monaco only offers replacing the whole set. */
export function removeExtraLibsWhere(shouldRemove: (filePath: string) => boolean) {
    const tsDefaults = monacoTypeScriptApi().typescriptDefaults;
    const current = tsDefaults.getExtraLibs();
    const paths = Object.keys(current);
    const kept = paths.filter(filePath => !shouldRemove(filePath));
    if (kept.length === paths.length) return;
    tsDefaults.setExtraLibs(kept.map(filePath => ({ filePath, content: current[filePath].content })));
}

function throwRequired(name: string): never { throw new Error(name + ' is required'); }

/** Node's ES module extension, so the editor resolves imports the way the deploy-time check does. */
const NODE_CODE_MODEL_EXTENSION = '.mts';
const envDeclarePath = 'file:///node-red-ts-env.d.ts';

// Node-RED's own sandbox declarations are looser than ours and would clash with them.
const replacedNodeRedLibPattern = /types\/(node-red\/(func|util)|extraModuleLibs|other)\//;
const nodeGlobalsLibPattern = /types\/node\/globals\/index\.d\.ts$/;
const nodeGlobalDeclaration = 'declare var global: typeof globalThis;';

function copyNodeRedTypeLibs(mts: MonacoTypeScriptApi) {
    // Libs loaded by the extraLibs option of RED.editor.createEditor
    // (node-red/packages/node_modules/@node-red/editor-client/src/js/ui/editors/code-editors/monaco.js)
    const jsLibs = mts.javascriptDefaults.getExtraLibs();
    const tsLibs = mts.typescriptDefaults.getExtraLibs();
    for (const uri of Object.keys(jsLibs)) {
        if (replacedNodeRedLibPattern.test(uri) || !jsLibs[uri]?.content) continue;
        const content = nodeGlobalsLibPattern.test(uri)
            ? jsLibs[uri].content.replace(nodeGlobalDeclaration, '')
            : jsLibs[uri].content;
        if (tsLibs[uri]?.content !== content) mts.typescriptDefaults.addExtraLib(content, uri);
    }
}

let followingNodeRedTypeLibs = false;

/** Node-RED fetches its Node typings on the first editor of a page and adds them once they arrive, which can be after `configMonaco`. */
function followNodeRedTypeLibs(mts: MonacoTypeScriptApi) {
    if (followingNodeRedTypeLibs) return;
    followingNodeRedTypeLibs = true;
    mts.javascriptDefaults.onDidExtraLibsChange(() => copyNodeRedTypeLibs(mts));
}

const HANDLER_SNIPPETS = [
    { name: 'onStart', signature: NODE_RED_HANDLER_SIGNATURES.onStart, description: 'Runs once when the node starts' },
    { name: 'onMessage', signature: NODE_RED_HANDLER_SIGNATURES.onMessage, description: 'Runs for each message; the returned message(s) are sent' },
    { name: 'onStop', signature: NODE_RED_HANDLER_SIGNATURES.onStop, description: 'Runs when the node stops or is redeployed' },
];

let handlerSnippetsRegistered = false;

/** Offers each handler with its signature as a completion in the nodes' code models. */
function registerHandlerSnippets(monaco: typeof Monaco, isNodeCodeModel: (model: Monaco.editor.ITextModel) => boolean) {
    if (handlerSnippetsRegistered) return;
    handlerSnippetsRegistered = true;
    monaco.languages.registerCompletionItemProvider('typescript', {
        provideCompletionItems(model, position) {
            if (!isNodeCodeModel(model)) return { suggestions: [] };
            const word = model.getWordUntilPosition(position);
            const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
            return {
                suggestions: HANDLER_SNIPPETS.map(({ name, signature, description }) => ({
                    label: name,
                    kind: monaco.languages.CompletionItemKind.Snippet,
                    detail: signature,
                    documentation: description,
                    insertText: `${signature} {\n\t$0\n}\n`,
                    insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                    range,
                })),
            };
        },
    });
}

export function configMonaco(editor: Monaco.editor.ICodeEditor) {
    const monaco = window.monaco || throwRequired("monaco");
    const mts = monacoTypeScriptApi();
    const tsEditor = editor || throwRequired("tsEditor");
    const tsConfig = mts.typescriptDefaults || throwRequired("tsConfig");

    copyNodeRedTypeLibs(mts);
    followNodeRedTypeLibs(mts);
    registerHandlerSnippets(monaco, model => model.uri.path.endsWith(NODE_CODE_MODEL_EXTENSION));
    setExtraLib(`${NODE_RED_ENV_DECLARATION_SOURCE}\n${NODE_RED_SANDBOX_VALUE_DECLARATIONS}`, envDeclarePath);

    tsConfig.setDiagnosticsOptions({
        noSemanticValidation: false,
        noSyntaxValidation: false,
        noSuggestionDiagnostics: false,
        diagnosticCodesToIgnore: [
            1378, // Top-level 'await' expressions are only allowed when the 'module' option is set to 'es2022'
            1432, // Top-level 'for await' loops are only allowed when the 'module' option is set to 'es2022'
        ],
    });

    // Configure individual editor model
    const tsModel = tsEditor.getModel();
    if (tsModel) {
        if (
            !tsModel.uri.path.endsWith(NODE_CODE_MODEL_EXTENSION) ||
            tsModel.getLanguageId() !== "typescript"
        ) {
            // Generate unique URI for this editor
            const uniqueId = tsEditor.getId
                ? tsEditor.getId()
                : Math.random().toString(36).substr(2, 9);
            const tsUri = monaco.Uri.parse(`file:///ts-${uniqueId}${NODE_CODE_MODEL_EXTENSION}`);

            // Check if model already exists with this URI
            let existingModel = monaco.editor.getModel(tsUri);
            if (existingModel) {
                tsEditor.setModel(existingModel);
            } else {
                const newModel = monaco.editor.createModel(
                    tsModel.getValue(),
                    "typescript",
                    tsUri,
                );
                tsEditor.setModel(newModel);
            }
        } else {
            // Force language to typescript if not already set
            if (tsModel.getLanguageId() !== "typescript") {
                monaco.editor.setModelLanguage(tsModel, "typescript");
            }
        }
    } else {
        console.warn("[TS] configMonaco no model found on editor");
    }
}
