import { NODE_RED_ENV_DECLARATION_SOURCE, NODE_RED_HANDLER_SIGNATURES, NODE_RED_SANDBOX_VALUE_DECLARATIONS } from '../declarations';
import { applyContextDeclarations } from './context-types';
import { monacoTypeScriptApi, setExtraLib } from './monaco';

declare const window: any;
function throwRequired(name: string): never { throw new Error(name + ' is required'); }

/** Node's ES module extension, so the editor resolves imports the way the deploy-time check does. */
const NODE_CODE_MODEL_EXTENSION = '.mts';
const envDeclarePath = 'file:///node-red-ts-env.d.ts';

// Node-RED's own sandbox declarations are looser than ours and would clash with them.
const replacedNodeRedLibPattern = /types\/(node-red\/(func|util)|extraModuleLibs|other)\//;
const nodeGlobalsLibPattern = /types\/node\/globals\/index\.d\.ts$/;
const nodeGlobalDeclaration = 'declare var global: typeof globalThis;';

function copyNodeRedTypeLibs(mts: any) {
    // Libs loaded by the extraLibs option of RED.editor.createEditor
    // (node-red/packages/node_modules/@node-red/editor-client/src/js/ui/editors/code-editors/monaco.js)
    const jsLibs: Record<string, { content: string }> = mts.javascriptDefaults.getExtraLibs();
    const tsLibs: Record<string, { content: string }> = mts.typescriptDefaults.getExtraLibs();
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
function followNodeRedTypeLibs(mts: any) {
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
function registerHandlerSnippets(isNodeCodeModel: (model: any) => boolean) {
    if (handlerSnippetsRegistered) return;
    handlerSnippetsRegistered = true;
    const monaco = window.monaco;
    monaco.languages.registerCompletionItemProvider('typescript', {
        provideCompletionItems(model: any, position: any) {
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

export function configMonaco(editor: any) {
    const monaco = window.monaco || throwRequired("monaco");
    const mts = monacoTypeScriptApi();
    const tsEditor = editor || throwRequired("tsEditor");
    const tsConfig = mts.typescriptDefaults || throwRequired("tsConfig");

    copyNodeRedTypeLibs(mts);
    followNodeRedTypeLibs(mts);
    registerHandlerSnippets(model => model.uri.path.endsWith(NODE_CODE_MODEL_EXTENSION));
    setExtraLib(`${NODE_RED_ENV_DECLARATION_SOURCE}\n${NODE_RED_SANDBOX_VALUE_DECLARATIONS}`, envDeclarePath);
    applyContextDeclarations();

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
