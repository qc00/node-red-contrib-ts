# Splitting the project into modules with one purpose each

Legend: 👤 = verbatim from user, 🤖 = from AI.
Numbering: `§` sections, `¶` items, gaps left for insertion; continues the numbering of `plan/` (last used §965).

## §1000 Context

- ¶10 👤 "Since we have used a new node type, we should cease the opportunity to refactor the project into more sensible modules before continuing complex work like cross node import."
- ¶20 👤 (`typescript.ts`) "The name no longer matches the node type and was confusing anyway. I guess a better name is `main`."
- ¶30 👤 (`typescript.ts`) "It's really unclear what should belong in this file, but it should not be a random collection of business logic. I believe only a high-level `export =` glue logic should be in it. Business logic should be moved to more appropriate files."
- ¶32 👤 (folders) "Three folders (§1010): ok"
- ¶34 👤 "I really hate your naming style where the module name is slightly different from the type it contains. What's the value add?"
- ¶36 👤 "`compiler-interface.ts` name stays. `transpileNodeCode` is too small for a whole new file. Find another suitable place for it."
- ¶38 👤 "I am starting to miss the point of having a separate `DeployTypeCheckCoordinator`. It's very tightly coupled with the run-time logic."; then: "Due to the extensiveness of this change, let's not remove `DeployTypeCheckCoordinator` initially, so to avoid significantly rewriting tests."
- ¶39 👤 (file names with "context") "context store is worse. Try something along the lines of \"context var typing\""
- ¶40 🤖 Behaviour stays the same, except for §1020 ¶40, §1030 ¶50 and §1030 ¶70-75.
- ¶50 🤖 A file built around one type has exactly that type's name.

## §1010 Folders

- ¶10 🤖 `src/runtime/` runs in Node-RED's process, `src/editor/` in the browser, `src/shared/` in both.
- ¶20 🤖 Only the entry points stay in `src/`: `main.ts`, `main.html` and `icons/`.
- ¶30 🤖 `shared/`: `node-definitions.ts`, `declarations.ts`, and `context-var-typing.ts` (§1040 ¶30).
- ¶40 🤖 `runtime/`, moved without other changes: `compiler-interface.ts` (except §1030 ¶34), `compiler-options.ts`, `compiler-process.ts`, `module-types.ts`, `routes.ts`.
  The editor imports only types from this folder (the JSON that the admin routes answer with).

## §1020 `main`

- ¶10 🤖 `main.ts` contains only the `export =` function.
  It creates `Compiler`, `DeployTypeChecker` and `DeployTypeCheckCoordinator`, subscribes to `flows:started`, and calls `registerTypeScriptAdminRoutes`, `registerTypeScriptConfigNode` and `registerTypeScriptNode`.
- ¶20 🤖 Node-RED takes the editor part from the file next to the runtime's, with the same name and `.html`, so the output becomes `dist/main.js` and `dist/main.html`.
- ¶30 🤖 The key under `node-red.nodes` in `package.json` becomes `"typescript-m"`.
  Node-RED puts the package name in front of the key, so it cannot clash with the original extension's `"typescript"`.
- ¶40 🤖 The editor bundle is built as `iife`, so that none of its variables are global.
  Otherwise its minified names and those of the original extension, which is built with the same settings, replace each other in the editor page.

## §1030 What `typescript.ts` contains today, and where it goes

- ¶10 🤖 `runtime/typescript-config-node.ts`
  - `TypeScriptConfigNode`: the interface.
  - `registerTypeScriptConfigNode`: the constructor function and its `registerType` call.
  - `compilerOptionsOf`: the options of the config node with a given id, or the default ones; from `resolveTsconfig` and the lookup in the `typescript-m` constructor.
- ¶20 🤖 `runtime/typescript-node.ts`
  - `TypeScriptNode`: today's `TsNode`, without `comp`, `timeouts`, `intervals` and `compiler`.
  - `registerTypeScriptNode`: the constructor function with its `input` and `close` listeners, and the `registerType` call.
- ¶30 🤖 `runtime/code-runner.ts`
  - `CodeRunner`: one node's code from compiling to `onStop`, with the methods `start`, `handleMessage` and `stop`; from `Compilation`, `compileTypeScript`, `newCompilation`, `getCompilation` and `finalizeCompilation`.
  - `asImportedNamespace`, `loadImports`: unchanged.
- ¶34 🤖 Also in `code-runner.ts`, from `compiler-interface.ts`: `transpileNodeCode`, `TranspiledNodeCode`, `scriptTargetOfRuntime`, `COMMON_JS_MODULE_KIND`, `TRANSPILE_OPTIONS`, `USE_STRICT_PROLOGUE_PATTERN`.
  `CodeRunner` is the only caller of `transpileNodeCode`, and `compiler-interface.ts` and `module-types.ts` then no longer import each other.
- ¶50 🤖 The comparison of `updated` goes, together with stopping a previous compilation of the same node.
  Node-RED creates a new node object whenever a definition changes, so a node object only ever has one compilation.
  The editor keeps writing the `updated` field.
- ¶60 🤖 `runtime/sandbox.ts`
  - `Sandbox`: abstract; builds the values the code can see (`scope` and `withError` in `newCompilation`), owns the timers (`timeouts`, `intervals`) and clears them when the node closes.
    Its two abstract methods evaluate a module and call one of its handlers.
  - `FunctionSandbox`, `VmSandbox`: the two branches of `if (!useVm)` in `newCompilation`.
  - `NodeWrapper`: the `node` that the code sees, with `sendResults` as its `send` method (¶70).
  - `Msg`, `SendFun`, `DoneFun`: unchanged.
- ¶70 👤 "I was wondering what the point of offering a sandbox feature when the node also exposes powerful objects like `RED`. Fix as you proposed and also remove `packageVersion` and `buildDate`."
  🤖 `NodeWrapper` has no `RED`, `packageVersion` or `buildDate`.
  Its `send` follows the function node: it clones the first message unless told not to, reports anything that is not a message, and generates a `_msgid` for messages that do not answer an incoming one.
  What `onMessage` returns is not cloned.
- ¶75 👤 (limit `RED` to `RED.util` like the `function` node, and reword "secure" for VM mode?) "Yes."
  🤖 The variable `RED` has only `util`, whose `getSetting` always reads the settings of the node itself.
  Neither mode is a security boundary: the code can import any Node module and has `__global`.
- ¶77 👤 "I can see no useful reason to allow code access to `node` itself, so `close` need to not pass it as `this`."
  🤖 Listeners added with `NodeWrapper.on` get the `NodeWrapper` as `this`, so `TypeScriptNode` can keep its `RED`.
- ¶80 🤖 This is also what cross-node imports need: they evaluate several modules in one node's sandbox.

## §1040 Other runtime files

- ¶20 🤖 `deploy-scheduler.ts` becomes `deploy-type-check-coordinator.ts`, after its class `DeployTypeCheckCoordinator`; its members stay.
- ¶28 🤖 `type-checker.ts` becomes `deploy-type-checker.ts`, after its class `DeployTypeChecker`; its members stay, except for ¶40.
- ¶30 🤖 In file names, "context" becomes "context var": a value that nodes store in Node-RED's `context`, `flow` or `global`.
  `context-types.ts` becomes `shared/context-var-typing.ts`, and `editor/context-types.ts` becomes `editor/context-var-typing.ts`; their members stay.
- ¶40 🤖 `runtime/context-var-type-inference.ts`, from `type-checker.ts`: `inferContextSets`, `ContextSetCall`, `ModuleSpecifierExtensionRestorer`, `RUNTIME_EXTENSION_OF`, `IMPORT_TYPE_SPECIFIER_PATTERN`, `TextSpan`.
  `inferContextSets` takes the span of the generated declarations instead of the whole `NodeVirtualSource`, so it does not import from the checker.

## §1050 Editor

- ¶10 🤖 `editor/main.ts`, from `typescript.html.ts`: the listeners for `flows:loaded`, `deploy` and `runtime-state`, the first `contextTypeStore.refresh()`, and the calls of `registerTypeScriptConfigNode` and `registerTypeScriptNode`.
- ¶20 🤖 `editor/typescript-node.ts`, from `typescript.html.ts`: `registerTypeScriptNode` (the `registerType` call), `NEW_NODE_CODE`, `getLabel`, `configTsEditor`, `nodeRedTranslation`, and the allow and deny lists that the check of `libs` uses.
- ¶30 👤 "I think splitting `compiler-options.ts` harmed readability instead of improving it."
  🤖 `editor/compiler-options.ts` keeps its members, the registration of the config node included.
- ¶40 👤 "Any reason not to merge `monaco-setup.ts` with `monaco.ts`?"
  🤖 None: `editor/monaco.ts` also takes the members of `editor/setup.ts`.
- ¶50 👤 "remove the strange min/max value handling and use browser `input` validation"
  🤖 The limits are attributes of the inputs in `main.html`, and `EditDialogPreSaveActionRunner` keeps the dialog open while the browser reports an invalid input.
