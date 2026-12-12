# One code editor per node (module with exported handlers), typed `get(keys[])`, editor timers, program diagnostics

Legend: 👤 = verbatim from user, 🤖 = from AI.
Numbering: `§` sections, `¶` items, gaps left for insertion; continues the numbering of `plan/` (last used §280).

## §290 Context

- ¶10 👤 "Type-only import `import type { Metric } from "@qc00/rxnr/Metric.js";` doesn't work"
- ¶20 👤 "Even if I migrate the node setting these metrics, the `flow.get(keys: string[])` overload will return `any[]` ?"
- ¶30 👤 "JS global `clearTimeout` etc not found"
- ¶40 👤 (where the import is) "Type Declarations tab"
- ¶50 👤 (where timers are missing) "Editor squiggle"
- ¶60 👤 (@types/node on the device) "Yes"
- ¶70 👤 (typed `get(keys[])`) "Per-key tuple (Recommended)"
- ¶80 👤 "Please also include fix for §300 ¶60."
- ¶90 👤 "I don't like any kind of custom parsing code. Evaluate if it's possible to use tsc for this."
- ¶100 👤 "Also, I wonder the utility of having separate sections for type declaration, module imports, "On *" and then combining them for compilation. Wouldn't it be simpler if the entire Typescript node just have one code editor that defines an `default export class` that implements three `onX` methods? Create a section to evaluate this solution"
- ¶110 👤 (direction) "Redesign now"
- ¶120 👤 (module shape) "Exported functions"
- ¶130 👤 (existing nodes) "Convert on open"
- ¶140 🤖 Source of the report: `/Users/bc/Coding/node-red-proj/Ecoflow/Until MPPT Out Off.func.ts`.

## §300 Causes

- ¶10 🤖 Import (confirmed from the code): the editor registers the Type Declarations text as the global extra lib `file:///custom-declare.d.ts` (`src/editor/setup.ts:70`); a top-level `import` turns it into a module, so its names are no longer visible to the code tabs.
  The editor also only loads typings for Modules-tab entries, and the `module-types` route only answers modules listed in a deployed node's `libs` (`src/routes.ts:24`).
- ¶20 🤖 `get(keys[])` (confirmed, `src/declarations.ts:17`): `get<T = any>(keys: string[]): (T | undefined)[]` ignores the tracked key types.
- ¶30 🤖 Timers, hypothesis to confirm first (§380 ¶10): Node-RED adds its Node typings (`globals`, `timers`, `console`, `buffer`, ...) to `javascriptDefaults` asynchronously on the first `createEditor` of a page; `copyNodeRedTypeLibs` (`src/editor/setup.ts:20`) copies them into `typescriptDefaults` only when `configMonaco` runs, which can be before they exist.
- ¶40 🤖 Program-wide errors (confirmed, `src/type-checker.ts:165`): only diagnostics located inside a node's own text are reported, so e.g. "Cannot find type definition file for 'node'" is never shown.

## §310 Evaluation of one code editor (kept for the record)

- ¶10 🤖 Simplifies: imports, type-only imports and local types become plain TypeScript; no Modules-tab variables, no `NodeRedImportedModule<>` parameters, no generated `declare global` module files or `custom-declare.d.ts` in the editor (and their hidden TS2440); editor and server check the same text; state shared between handlers can live in module variables.
- ¶20 🤖 Costs: a module loader for the transpiled code (§340 ¶30), converting existing nodes (§360), and changes across runtime, dialog, editor setup, check and tests.
- ¶30 🤖 Using the compiler instead of own parsing (§290 ¶90): every place that needs to know a node's imports asks TypeScript 7 on the server (`api.createSourceFile` and `ast.isImportDeclaration`, or a program's resolved files); the editor gets the answers through admin routes, because its main thread has no TypeScript.

## §320 The node's code

- ¶10 🤖 One Monaco editor ("Code" tab) next to the Setup tab; the On Start, On Message, On Stop and Type Declarations tabs and the Modules list go.
  New node property `code`; `func`, `initialize`, `finalize`, `declare` remain only for conversion (§360).
- ¶20 🤖 Template for a new node:
  ```ts
  export async function onStart() {
  }

  export async function onMessage(msg: NodeMessage, node: NodeRedFunctionNode): Promise<NodeRedSendable | void> {
      return msg;
  }

  export async function onStop() {
  }
  ```
- ¶30 🤖 All three exports are optional.
  `node`, `context`, `flow`, `global`, `env`, `RED` and the timers stay sandbox globals as today; `onMessage` additionally receives the per-message `node` whose `send`/`done` belong to that message (today's behaviour of `node` in On Message).
  Top-level code runs once when the node starts, before `onStart`.
- ¶40 🤖 New declaration `NodeRedFunctionModule` in `src/declarations.ts` (`onStart?(): unknown; onMessage?(msg, node): unknown; onStop?(): unknown`).

## §330 Type check (server)

- ¶10 🤖 `src/type-checker.ts`: the generated module is the generated prefix (sandbox values, context declarations, as today) followed by the node's code as one user span; diagnostics map to `[Code l:c]`.
- ¶20 🤖 Per node, an extra generated file `import * as handlers from "./<node>.mts"; handlers satisfies NodeRedFunctionModule;` reports handler signatures that do not fit, as one warning naming the export.
- ¶30 🤖 `ContextSetCallInferrer` and the two-pass registry are unchanged apart from walking one span.
- ¶40 🤖 Program-wide diagnostics (§290 ¶80): after pass 2, `getProgramDiagnostics()` and `getGlobalDiagnostics()` of each program are added to the report of every node in it as `[tsconfig] TSnnnn: ...`, so they use the existing "only warn when changed" logic.

## §340 Running the code (runtime)

- ¶10 🤖 `TypeScriptCompilerService.transpile(code, tsconfig)` returns the CommonJS JavaScript of the whole module and the list of runtime imports: specifiers of import declarations that are not `import type`, read from TypeScript 7's AST of the same text.
- ¶20 🤖 Before running, each import is loaded with `RED.import` (as `injectModules` does today); a failure is remembered and thrown only if the code actually requires that module, because TypeScript drops imports used only as types.
- ¶30 🤖 The code runs in the existing sandbox (`new Function` or `vm`, unchanged choice) with `exports`, `module` and a `require` that returns the loaded module namespace marked `__esModule`.
  TypeScript's emitted helpers then give exactly Node's own `import` behaviour (default import of a CommonJS package is its `module.exports`), which is also what the check assumes for `.mts` files.
  `import()` inside functions and modules not imported at the top are not supported; the error names the module.
- ¶40 🤖 `comp.ini`/`fun`/`fin` call the exported `onStart`/`onMessage(msg, node)`/`onStop` when present; return values, timeouts in `vm` mode, status clearing and timers stay as today.
- ¶50 🤖 Modules still have to be in the user directory's `package.json` for `RED.import` (Node-RED's `importModule`), and Node-RED installs those listed in `libs` on deploy (`dynamicModuleList: "libs"`, `src/typescript.ts:427`); `libs` is kept in step with the imports (§350 ¶40).

## §350 Editor

- ¶10 🤖 New route `POST /typescript-node/module-imports` with `{ code }`: TypeScript 7 builds a program from the code (the existing `collectModuleTypeFiles` with the code as importer) and returns `{ imports, files }`: the runtime import specifiers and the typings files under `<userDir>/node_modules`.
  It replaces `GET /typescript-node/module-types`, and its allow-list changes from "modules of deployed nodes" to "anything this code imports" (§390 ¶10).
- ¶20 🤖 Called when the dialog opens and, debounced, while the code changes (same pause-in-typing approach as the context inference); `EditorModuleTypeLoader` registers the returned files; built-ins keep coming from Node-RED's bundled typings.
- ¶30 🤖 `configMonaco` keeps the API declarations, the open node's context declarations and Node-RED's copied libs; the module declaration files and `custom-declare.d.ts` go.
- ¶40 🤖 On save, `libs` is set from the latest `imports` answer (`{ var: "", module }` per package); if an answer is still pending, the node's `libs` is updated and the workspace marked dirty when it arrives.
- ¶50 🤖 The context inference watches the one code editor.
- ¶60 🤖 Timers (§300 ¶30), if §380 ¶10 confirms it: subscribe once to `javascriptDefaults.onDidExtraLibsChange` and re-run `copyNodeRedTypeLibs`.
  To verify: that Node-RED 4.1.11's Monaco has `onDidExtraLibsChange`.
- ¶70 🤖 Typed `get(keys[])`: new overload in `NodeRedContext<M>` before the untyped one:
  `get<const K extends readonly string[]>(keys: K): { -readonly [I in keyof K]: (K[I] extends keyof M ? M[K[I]] : any) | undefined };`
  An explicit type argument (`flow.get<Metric<number>>([...])`) fails its constraint and keeps today's `(T | undefined)[]`; a non-literal `string[]` keeps `any[]`; the callback form is unchanged.
- ¶80 🤖 Handler snippets: typing `onStart`, `onMessage` or `onStop` completes the whole `export async function` with its signature; a new node's code starts with a comment saying so, and `onMessage` returning `msg`.
  The signatures are defined once (`NODE_RED_HANDLER_SIGNATURES`) for the snippets and the conversion.
- ¶90 🤖 Monaco's worker reads `.mts` and `.d.mts` as JavaScript when `allowJs` is set (its `getScriptKind` only knows `.ts`/`.tsx`/`.js`/`.jsx`), giving TS8006/TS8010; the editor forces `allowJs: false`.

## §360 Converting existing nodes

- ¶10 🤖 New route `POST /typescript-node/convert` with the old fields; the edit dialog calls it when it opens a node that has no `code`, shows the result in the Code tab, and the node keeps its old fields until saved (cancel leaves it untouched).
- ¶20 🤖 Result, built on the server:
  - one import per `libs` entry, chosen with TypeScript 7's checker so the value is what `default || module` gives today: `import x from "m"` when the module has a `default` export (this includes every CommonJS package), otherwise `import * as x from "m"`;
  - the Type Declarations text;
  - `On Start`, `On Message`, `On Stop` as the bodies of `onStart`, `onMessage(msg: NodeMessage, node: NodeRedFunctionNode)` and `onStop`, indented except for lines inside string and template literals (found with TypeScript 7's AST); empty sections give no handler.
- ¶30 🤖 A converted node behaves as before at run time; what can need a manual touch is type-only use of a lib's namespace (`x.SomeType`) when `x` became a default import.
- ¶40 🤖 Deployed nodes that have never been opened since the upgrade: see §390 ¶20.

## §370 Removed

- ¶10 🤖 `generateServerModuleImports`, `generateEditorModuleDeclaration`, `NodeRedImportedModule`, `usableModuleLibs` (once conversion no longer needs them), the Modules list UI, `customDeclarePath` handling, `NodeSourceSectionName` values other than `Code`, the four-section transpile.

## §390 Decisions taken

- ¶10 👤 (typings for imports of undeployed code, §350 ¶10) "Any imported package (Recommended)"
- ¶15 🤖 Access still requires the `typescript.read` permission and stays inside `<userDir>/node_modules`.
- ¶20 👤 (deployed four-tab nodes not yet opened, §360 ¶40) "Convert at start (Recommended)"
- ¶25 🤖 The runtime converts a node without `code` through the same server-side conversion before transpiling; the four-section execution path is removed.
