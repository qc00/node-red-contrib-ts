# A module-only node type (`typescript-m`) in a new package (`@qc00/node-red-ts`)

Legend: 👤 = verbatim from user, 🤖 = from AI.
Numbering: `§` sections, `¶` items, gaps left for insertion; continues the numbering of `plan/` (last used §880).

## §900 Context

- ¶10 👤 "I am very annoyed by the legacy node support, which has spread like cancer. Let's change TYPESCRIPT_NODE_TYPE to typescript-m (m for module) and the package name to `@qc00/node-red-ts`."
- ¶20 👤 "The existing typescript node type will not be implemented. If the original `node-red-contrib-ts` is not also installed, show a dialogue box to confirm if the old nodes should be converted on extension install."
- ¶30 👤 (rename `typescript-config` too?) "Keep typescript-config"
- ¶60 👤 (version) "0.1.0"
- ¶64 👤 (the package list of `typescript-m`) "Keep `libs` as it is"; then, on 🤖 "Should I put `libs` as plain strings, without `var`, into the plan?": "Yes."
- ¶70 🤖 Outcome: every `typescript-m` node has exactly one module in `code`.
  Nothing in the code knows the old nodes.

## §920 Conversion of old nodes: built, then removed

- ¶10 👤 "Wow, logistics for the conversion logistics are getting very complicated. I don't think it's worth the cost maintaining."
- ¶20 🤖 The tag `legacy-node-conversion` holds the finished version with its tests, and this file with the full design (§910 and §920 there).
- ¶30 🤖 Parts: `src/legacy-conversion.ts` turned the old fields into a module on the server (§360 in `20261125-single-code-editor.md`), `POST /typescript-node/convert` served it, and `src/editor/legacy-nodes.ts` showed the dialog and replaced the nodes in the editor.
- ¶40 🤖 The cost was in the replacement.
  Node-RED cannot replace single flow nodes, so the editor had to be cleared and the whole configuration imported again.
  That loses the changed and moved marks, the locks, the revision and the flows Node-RED compares with when merging (`RED.nodes.originalFlow`); all had to be put back, after undo and redo too.
- ¶50 🤖 Without the conversion, old nodes need a package that provides `typescript`; otherwise Node-RED shows them as unknown and starts no flows.
- ¶60 🤖 To convert a project once: install a build of the tag, convert, review, deploy, then install the current version.

## §925 The package list

- ¶45 🤖 `libs` stays, as the list of packages Node-RED should install: `typescript-m` names it in the `dynamicModuleList` option of its `registerType` call, as `typescript` does today.
  Node-RED then installs the missing ones before starting flows, e.g. after cloning the project to another machine.
- ¶47 🤖 `libs` becomes a list of plain strings, `["axios"]`, which Node-RED accepts as well as objects.

## §930 What is removed

- ¶10 🤖 Runtime (`src/typescript.ts`, `src/deploy-scheduler.ts`): converting at start.
  `TsNode.code` goes, and a type-check registration takes a plain definition instead of a promise.
- ¶20 🤖 The node's definition (`TypeScriptNodeDef` in `src/typescript.ts`): the old fields; `code` is no longer optional.
- ¶30 🤖 Dialog (`src/editor/dialog-sessions.ts`, `src/typescript.html.ts`, `src/typescript.html`): the hidden old fields, the "Converting…" text, `codeReady`, the conversion request and the `open()` argument.
  `ImportAnalysisPreSaveAction` always has code to save.
- ¶35 🤖 The `{ var, module }` shape of `libs`: saving writes strings (`libsOf`), and the `libs` validator reads them.
- ¶40 🤖 The starter code becomes the default value of `code`.
  Today a node that is dropped and deployed without being opened passes messages on only because its old `func` default is converted at start.

## §940 Names

- ¶10 🤖 New `src/node-definitions.ts`, used by server and editor: `TYPESCRIPT_NODE_TYPE = 'typescript-m'`, `TYPESCRIPT_CONFIG_NODE_TYPE = 'typescript-config'` and the two definition types; the palette label, the fallback label and the dialog template follow it.
- ¶40 🤖 Because `typescript-config` keeps its name, an earlier build of this fork must be uninstalled first.
  Otherwise Node-RED refuses the new package with "typescript-config already registered".
  The original package has no such type, so both can be installed together.
- ¶50 🤖 `@qc00/nr_shared` gets the rule `"typescript-m": { "code": "ts" }`; the `typescript` rule stays for the nodes of the original package.
