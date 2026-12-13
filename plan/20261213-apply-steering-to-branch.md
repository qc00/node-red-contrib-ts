# Applying the steering of §400 to the rest of the `tsc7` branch

Legend: 👤 = verbatim from user, 🤖 = from AI.
Numbering: `§` sections, `¶` items, gaps left for insertion; continues the numbering of `plan/` (last used §480).

## §500 Context

- ¶10 👤 "举一反三 on the steering I have done since I first accepted the plan on other changes in this branch"
- ¶20 🤖 The steering applied: no new file for one trivial feature, reusable classes out of feature modules and feature code out of the entry file (§400 ¶110, ¶120, ¶190); names that need no explanation (§400 ¶130, ¶160); no reinvented `Promise` (§400 ¶170); no hard-coded unions of callers' values in reusable types (§400 ¶180); plan files hold the current design, not a running log.
- ¶30 🤖 Code that predates the branch (`main`) is out of scope, e.g. `getLabel` in `src/typescript.html.ts`.
- ¶40 👤 (§510) "10-40.  ("scheduling" was as bad as "hold", but I've read the code so many times, I've remembered what it means now...)"
- ¶50 👤 (§520) "¶20,¶30"
- ¶60 👤 (§530 ¶10) "Yes, as proposed"
- ¶70 👤 (§550) "Leave both"
- ¶80 👤 (§510 ¶60, breaking the editor's import cycles) "Move singletons out of setup.ts"
- ¶90 👤 (§510 ¶30, home of the shared server helpers) "src/compiler-options.ts"
- ¶100 👤 (§530 ¶10, home of `LatestRequestGuard`) "admin-requests.ts, all three"
- ¶110 👤 "I wonder if what `LatestRequestGuard` is trying to do can be implemented with Promises as well? E.g. have a field that holds the latest promise and cancel it before setting a new one?"
- ¶120 👤 (how superseded requests are handled) "Abort the admin requests too:"
- ¶130 👤 "Given we're mostly using jQuery's built-in features, creating a concept of `PreviousRequestAborter` or have a `start` logic is over-abstracting.
  The field holding `AbortableRequest` should be initialised with a no-op object, so that the places that would call `start()` can directly call abort() and then set a new value into the field without going through an abstraction"

## §510 Placement

- ¶10 🤖 `src/editor/handler-snippets.ts` is 43 lines for one feature, used only by `configMonaco`.
  Proposal: move `registerHandlerSnippets` into `src/editor/setup.ts`.
- ¶20 🤖 `src/editor/setup.ts` is editor-wide setup, but also holds the context-inference feature (`scheduleContextInference`, `cancelContextInference`, `inferOpenNodeContextSets`, `quickInfoTextAt`).
  Proposal: move them to `src/editor/context-types.ts`, the feature's module.
- ¶30 🤖 Helpers duplicated across feature modules: `virtualPath` (`module-types.ts`, `legacy-conversion.ts`); `VIRTUAL_DIRECTORY_NAME` (`module-types.ts`, `type-checker.ts`, a literal in `legacy-conversion.ts`); `NODE_MODULE_KIND_NODE_NEXT` and `MODULE_RESOLUTION_KIND_NODE_NEXT` (`module-types.ts`, `legacy-conversion.ts`); `TextSpan` (`type-checker.ts`, `legacy-conversion.ts`).
  One copy of each in `src/compiler-options.ts` (§500 ¶90): its only import from `compiler.ts` is a type, so it adds no import cycle (`compiler.ts` imports these modules' values).
- ¶40 🤖 Editor side: `requestCompilerOptions` (`src/editor/compiler-options.ts`) wraps `$.ajax` itself instead of reusing `postJson` (`src/editor/module-types.ts`), which is private to that feature module.
  `postJson` and `requestFailureReason` move to the new `src/editor/admin-requests.ts` (§500 ¶100) and are reused.
- ¶50 🤖 `src/deploy-scheduler.ts` holds `DeployTypeCheckCoordinator`; the file name names neither its class nor its role.
  Proposal: rename to `src/deploy-type-check.ts`.
  Not applied (§500 ¶40).
- ¶60 🤖 No import cycles among the editor modules: `contextTypeStore` moves to `src/editor/context-types.ts` and `moduleTypeLoader` to `src/editor/module-types.ts` (§500 ¶80), and the shared request helpers live in `src/editor/admin-requests.ts`, which imports nothing.
  `setup.ts` then imports `context-types.ts` only for `applyContextDeclarations`, and no feature module imports `setup.ts`.
  `setExtraLib`, used by both, moves to `src/editor/monaco.ts`.

## §520 Names

- ¶10 🤖 Three classes with near-identical names: `TypeScriptCompiler` (one running compiler process), `Compiler` (one generation: starts a process on first use, retires it), `CompilerRuntime` (owns the current generation, restarts and idle stops).
  Proposal: `TypeScriptCompilerProcess`, `CompilerProcessGeneration`, `CompilerProcessManager`; `Compiler.use()` becomes `runWithProcess()`.
  Not applied (§500 ¶50).
- ¶20 🤖 Private fields that need a comment to be understood:
  `EditorContextTypeStore.edits` → `contextSetsEditedSinceRefresh`; `EditorContextTypeStore.deferred` → `snapshotReceivedDuringEdit`;
  `CodeImportAnalysisTracker.known` → `latestAnswer`; `CodeImportAnalysisTracker.importSet` → `previousImportSetKey`;
  `ImportAnalysisPreSaveAction.currentCode` → `codeToSave`.
- ¶30 🤖 Terse parameters in `src/type-checker.ts`: `sink` → `progress`; `specifiers` (a `ModuleSpecifierExtensionRestorer`) → `specifierExtensionRestorer`; `TypeScriptCompiler.flags` → `typeFormatFlags`.

## §530 Hand-made promise and request bookkeeping

- ¶10 🤖 "Only the latest request's answer counts" is written out five times with a counter: `latestRequest` and `latestWarningRequest` (`src/editor/compiler-options.ts`), `inferenceGeneration` (`src/editor/setup.ts`), `EditorContextTypeStore.latestRequest`, `CodeImportAnalysisTracker.generation`.
  Instead, starting a request aborts the one it supersedes (§500 ¶110, ¶120), with one reusable helper in `src/editor/admin-requests.ts` (§500 ¶100).
- ¶30 🤖 `postJson` returns what `$.ajax()` returns, without wrapping it: jQuery 3.7.1 (bundled by Node-RED 4.1.11) makes it a Promises/A+ thenable with `abort(statusText)`.
  It keeps `JSON.stringify` and the content type: jQuery form-encodes an object `data` with `$.param` whatever the content type.
  ```ts
  export interface Abortable {
      abort(statusText?: string): void;
  }
  /** A request that can be awaited and aborted; `$.ajax()` returns one. */
  export interface AbortableRequest<T> extends PromiseLike<T>, Abortable {}
  /** The initial value of a field holding the latest request, so it can always be aborted. */
  export const NOTHING_TO_ABORT: Abortable = { abort() {} };
  export const SUPERSEDED_ABORT_STATUS = 'superseded';
  ```
- ¶40 🤖 No helper class (§500 ¶130): each user keeps its latest request in a field initialised with `NOTHING_TO_ABORT`; before a new request it calls `abort(SUPERSEDED_ABORT_STATUS)` on the field and then stores the new request in it.
  A rejection whose `statusText` is `SUPERSEDED_ABORT_STATUS` (jQuery sets it from `abort`'s argument) means superseded; callers ignore it.
- ¶50 🤖 Context inference is not an admin request: its field holds an `Abortable` that clears the debounce timer and aborts an `AbortController`, whose signal `inferContextSetsWithQuickInfo` checks before each call to Monaco's worker, so a superseded inference stops early.
- ¶60 🤖 Users:
  `applyCompilerOptionsToMonaco` and the tsconfig warnings (`src/editor/compiler-options.ts`);
  `EditorContextTypeStore.refresh` (its `$.getJSON` result is a jqXHR too; `checkpoint`/`rollback` compare the refresh request they saw with the latest by identity);
  `CodeImportAnalysisTracker.analyse`, whose `request` parameter returns an `AbortableRequest`; `dispose()` aborts the field;
  context inference (¶50).
- ¶70 🤖 The Done wait: when the analysis it awaits is superseded (the text changed), `ImportAnalysisPreSaveAction.startWorkBeforeSave` resolves instead of rejecting, so the runner asks again and the new text is analysed (§455 ¶30 of `plan/20261213-save-waits-for-imports.md`).
- ¶80 🤖 `LatestRequestGuard` and its test are removed.
- ¶20 🤖 `DeployTypeCheckCoordinator` (`pending` flag plus `running` promise) coalesces deploys into batches; it does not reinvent `Promise`, no change.

## §540 Hard-coded unions

- ¶10 🤖 None in reusable types: `ContextScope` and `NodeRedStatusFill`/`NodeRedStatusShape` are domain values, not callers' keys.

## §550 Plan files

- ¶10 🤖 `plan/20261125-single-code-editor.md`: §300 ¶30 is a settled hypothesis, §310 is "kept for the record", and §380 has a "To verify" item.
  Proposal: state the settled facts and drop the evaluation section.
- ¶20 🤖 `plan/20261117-typescript-7-migration.md` is an evaluation report (measurements, hypotheses) rather than a design.
  Proposal: keep it as is, as the record of why TypeScript 7 was chosen; or trim it to the measured facts the design relies on.
- ¶30 🤖 Both are left as they are (§500 ¶70).

## §560 Other rule

- ¶10 🤖 `src/editor/context-types.ts` finds `set` calls with a regular expression and reads the value type by bracket-matching quick-info text (`findContextSetCallSites`, `extractSetValueType`), which conflicts with "no custom parsing".
  The editor's main thread has no TypeScript; a replacement would ask Monaco's TypeScript worker for structured answers (e.g. signature help parameters) or the runtime.
  Proposal: evaluate separately.
