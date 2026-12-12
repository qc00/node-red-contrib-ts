import { NODE_RED_ENV_DECLARATION_SOURCE, NODE_RED_SANDBOX_VALUE_DECLARATIONS } from '../declarations';
import type { NodeCodeImports } from '../module-types';
import { inferContextSetsWithQuickInfo, EditorContextTypeStore } from './context-types';
import { EditorModuleTypeLoader } from './module-types';
import { monacoTypeScriptApi } from './monaco';
import { registerHandlerSnippets } from './handler-snippets';

declare const window: any;
export const contextTypeStore = new EditorContextTypeStore();
export const moduleTypeLoader = new EditorModuleTypeLoader();
function throwRequired(name: string): never { throw new Error(name + ' is required'); }

/** Node's ES module extension, so the editor resolves imports the way the deploy-time check does. */
const NODE_CODE_MODEL_EXTENSION = '.mts';
const envDeclarePath = 'file:///node-red-ts-env.d.ts';
const contextDeclarePath = 'file:///node-red-ts-context.d.ts';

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

function setExtraLib(mts: any, content: string, filePath: string) {
    if (mts.typescriptDefaults.getExtraLibs()[filePath]?.content !== content) {
        mts.typescriptDefaults.addExtraLib(content, filePath);
    }
}

function applyContextDeclarations(mts: any) {
    const node = window.currentNodeInstance;
    if (node) setExtraLib(mts, contextTypeStore.declarationsFor(node.id, node.z || ''), contextDeclarePath);
}

export function configMonaco(editor: any) {
    const monaco = window.monaco || throwRequired("monaco");
    const mts = monacoTypeScriptApi();
    const tsEditor = editor || throwRequired("tsEditor");
    const tsConfig = mts.typescriptDefaults || throwRequired("tsConfig");

    copyNodeRedTypeLibs(mts);
    followNodeRedTypeLibs(mts);
    registerHandlerSnippets(model => model.uri.path.endsWith(NODE_CODE_MODEL_EXTENSION));
    setExtraLib(
        mts,
        `${NODE_RED_ENV_DECLARATION_SOURCE}\n${NODE_RED_SANDBOX_VALUE_DECLARATIONS}`,
        envDeclarePath,
    );
    applyContextDeclarations(mts);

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

const CONTEXT_INFERENCE_DELAY_MS = 800;
let contextInferenceTimer: any;
/** Invalidates worker results when inference is rescheduled or the dialog closes. */
let inferenceGeneration = 0;

async function quickInfoTextAt(editor: any, offset: number): Promise<string | undefined> {
    const model = editor.getModel();
    if (!model || model.getLanguageId() !== "typescript") return undefined;
    const getWorker = await monacoTypeScriptApi().getTypeScriptWorker();
    const worker = await getWorker(model.uri);
    const quickInfo = await worker.getQuickInfoAtPosition(model.uri.toString(), offset);
    return quickInfo?.displayParts?.map((part: any) => part.text).join("");
}

/** Re-derives what the open node stores in context from its code and refreshes the `get` types. */
async function inferOpenNodeContextSets(node: any, generation: number) {
    const editor = node.editor;
    if (!editor || editor.type !== "monaco") return;
    const text = editor.getValue();
    const sets = await inferContextSetsWithQuickInfo(text, offset => quickInfoTextAt(editor, offset));
    if (generation !== inferenceGeneration || window.currentNodeInstance !== node || node.editor !== editor
        || editor.getValue() !== text) return;
    contextTypeStore.replaceContributor(node.id, node.z || "", sets);
    applyContextDeclarations(monacoTypeScriptApi());
}

// Each call site costs a round trip to the TypeScript worker and a changed declaration
// re-validates every open model, so inference waits for a pause in typing.
export function scheduleContextInference(node: any) {
    clearTimeout(contextInferenceTimer);
    const generation = ++inferenceGeneration;
    contextInferenceTimer = setTimeout(() => {
        inferOpenNodeContextSets(node, generation).catch(error => console.warn("[TS] Context type inference failed:", error));
    }, CONTEXT_INFERENCE_DELAY_MS);
}

export function cancelContextInference() { inferenceGeneration++; clearTimeout(contextInferenceTimer); }

const MODULE_IMPORTS_DELAY_MS = 1500;

/** The imports of the code a dialog last asked the runtime about; a newer request replaces `pending`. */
export interface NodeCodeImportsState {
    code?: string;
    imports?: NodeCodeImports;
    pending?: Promise<NodeCodeImports | undefined>;
    timer?: any;
    supersede?: () => void;
}

/** Loads the typings of what `code` imports and remembers its imports for the node's `libs`. */
export function requestModuleImports(state: NodeCodeImportsState, code: string, delayMs = 0): Promise<NodeCodeImports | undefined> {
    clearTimeout(state.timer);
    state.supersede?.();
    const pending = new Promise<NodeCodeImports | undefined>(resolve => {
        state.supersede = () => resolve(undefined);
        state.timer = setTimeout(() => {
            state.supersede = undefined;
            moduleTypeLoader.load(code).then(imports => {
                if (state.pending === pending) {
                    state.code = code;
                    state.imports = imports;
                }
                resolve(imports);
            }, error => {
                console.warn("[TS] Loading the typings of the node's imports failed:", error);
                resolve(undefined);
            });
        }, delayMs);
    });
    state.pending = pending;
    return pending;
}

export function scheduleModuleImports(state: NodeCodeImportsState, code: string) {
    requestModuleImports(state, code, MODULE_IMPORTS_DELAY_MS);
}
