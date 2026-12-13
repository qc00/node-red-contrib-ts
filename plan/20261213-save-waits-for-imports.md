# Saving waits for the code's imports; typings load separately

Legend: 👤 = verbatim from user, 🤖 = from AI.
Numbering: `§` sections, `¶` items, gaps left for insertion; continues the numbering of `plan/` (last used §390).

## §400 Context

- ¶10 🤖 A review of the `tsc7` branch reported that one request does both dependency discovery (`libs`) and typings loading, and that `libs` is updated after the edit dialog has closed.
- ¶20 👤 "I agree with A. Async will just cause more confusion."
- ¶30 🤖 Option A as offered: Done waits until a cheap imports-only analysis of the current code has answered; typings load fire-and-forget and never touch `libs`.
- ¶40 👤 (how Done waits) "A, but maybe show "Completing type check...""
- ¶50 👤 (label) "The "Completing type check…" label is mainly intended to hide the actual complexity (e.g. typing depending on libs) from the user."
- ¶60 👤 (analysis fails) "Offer save anyway"
- ¶70 👤 (analysis while typing) "Keep debounced prefetch (Recommended)"
- ¶80 👤 (when typings load) "I think "After imports change" is good."
- ¶90 👤 (typings failure, §440 ¶10) "If it's not too difficult to do, use the empty space in the `#red-ui-tray-footer` element of the NR dialogue box to display this warning."
- ¶100 👤 "§460 ¶10 can use the same mechanism"
- ¶110 👤 "Please remember not to create new files that just contain one trivial feature, like `dialog-footer-status.ts`. You should find an existing suitable file for it."
- ¶120 👤 (moving the tracker into `src/editor/module-types.ts`) "This is a very poor choice because the point of having it as a separate class is for reuse, so it should not be in the module of a specific feature."
- ¶130 👤 "I tolerated the "hold" terminology in the plan, but it should not appear any where in the source. It's very ambiguous/unnecessarily terse"
- ¶150 👤 (what replaces "hold") "I would create a concept of "pre save actions" and make this one instance of it"
- ¶160 👤 "I don't like `label`. You seems to have a habit of creating unnecessarily terse names, which makes it unnecessarily difficult for me to follow the code. For example, if you named this `doneButtonTextOverride`, no explanation would be necessary."
- ¶170 👤 "I feel `isPending()` and `run()` is just reinventing `Promise` isn't it?"
- ¶180 👤 "`DialogFooterStatusSource` is badly coupled / violates open-closed principle. If you want the `source` value to be strongly typed, create a string subtype that's not assignable from string in TS but erase to string as run-time type."
- ¶190 👤 "Why is `ImportAnalysisPreSaveAction` in `html.ts`???"
- ¶200 👤 (where `ImportAnalysisPreSaveAction` lives) "src/editor/import-analysis.ts"
- ¶210 👤 (where `EditDialogFooterStatusView` lives) "Rename to edit-dialog.ts (Recommended)"

## §410 Causes (confirmed by reading the code)

- ¶10 🤖 `oneditsave` (`src/typescript.html.ts:404`) uses the dialog's imports only if they were fetched for exactly the saved text; otherwise it requests them and sets `node.libs` and `RED.nodes.dirty(true)` when the answer arrives, after the dialog has closed.
- ¶20 🤖 That request is `EditorModuleTypeLoader.load` (`src/editor/module-types.ts:27`): the server builds a program and collects declaration files, then the editor registers them with Monaco; a failure in any step resolves `undefined` and `libs` is left as it was.
- ¶30 🤖 `oneditsave` deletes `node.importsState` without superseding its pending request, so the answer for an earlier save can overwrite `libs` set by a later one.
- ¶40 🤖 Stale `libs` breaks the deployed node: Node-RED installs only the modules in `libs` (`dynamicModuleList: "libs"`, `src/typescript.ts:449`), and `loadImports` (`src/typescript.ts:156`) then fails to load the missing one.

## §420 Runtime: imports and typings as separate routes

- ¶10 🤖 `POST typescript-node/module-imports` answers only `NodeCodeImports`, from `readCodeImports` (one source file, no program), through `CompilerRuntime.readImports(code)`.
- ¶20 🤖 `POST typescript-node/module-types` answers `CodeModuleTypeFiles`, from `collectCodeTypes`.
- ¶30 🤖 `CodeModuleTypeFiles.imports` stays: the editor uses `imports.all` to find the Node built-ins whose declarations it loads.

## §430 Editor: one tracker per dialog for the code's imports

- ¶10 🤖 `CodeImportAnalysisTracker` (`src/editor/import-analysis.ts`), reusable, so it stays out of feature modules (§400 ¶120).
- ¶20 🤖 `schedule(code)`: debounced (1.5 s) request to `module-imports`.
- ¶30 🤖 `analyse(code): Promise<NodeCodeImports>`: request now, cancelling any timer; rejects when the request fails.
- ¶40 🤖 `importsOf(code): NodeCodeImports | undefined`: the answer for exactly this text, if known.
- ¶50 🤖 Only the answer to the latest request is kept (generation counter); earlier answers are dropped.
- ¶60 🤖 `dispose()`: drops the timer and pending answers; called from `oneditsave`, `oneditcancel` and `oneditdelete`.
- ¶70 🤖 Constructor callback `onImportsChanged(imports, code)`: called when the set of `imports.all` differs from the previous answer's.

## §440 Editor: typings after imports change

- ¶10 🤖 `EditorModuleTypeLoader.load(code)` requests `module-types`, registers the files with Monaco and returns nothing; failures log a warning and are shown in the dialog's footer (§445).
- ¶20 🤖 The dialog calls it from `onImportsChanged` (§430 ¶70), so the first answer after opening always loads typings.
- ¶30 🤖 When `forgetUntyped` runs after a deploy, the tracker of an open dialog forgets its previous import set, so the next answer loads typings again.

## §445 Dialog footer status

- ¶10 🤖 One status line placed in the free space of `#red-ui-tray-footer`, left of the buttons, created in `oneditprepare` and removed when the dialog closes.
- ¶20 🤖 Shows one message at a time with a warning style; the text is selectable and the full reason is in its tooltip.
- ¶30 🤖 Cleared when the cause goes away: the typings warning on the next successful typings load, the analysis failure (§460 ¶10) when the analysis succeeds or the text changes.
- ¶50 🤖 Node-RED 4.1.11 facts it relies on: the footer is 640 px wide in the default tray, of which the left part (help button, Enabled toggle) takes 124 px.
  While the expanded code editor is open, Node-RED detaches the dialog's tray from the DOM; the status returns with it, and is removed with the tray when the dialog closes.

## §450 Done waits for the analysis

- ¶10 🤖 When Done is clicked and `importsOf(current text)` is unknown, the save waits: Done shows "Completing type check…", further Done clicks are ignored, and `analyse(current text)` runs.
- ¶20 🤖 On the answer, the save completes by itself (Done is clicked again).
  If the text changed meanwhile, the new text is analysed first.
- ¶30 🤖 Cancel or Delete while waiting disposes the tracker, so nothing completes the save afterwards.
- ¶40 🤖 While waiting, the code editor stays editable.
- ¶50 🤖 Nodes whose legacy conversion failed (`codeReady` false) save without waiting.
- ¶70 🤖 Node-RED 4.1.11 (`RED.tray`): every tray button's click handler runs only `if (!$(this).hasClass('disabled'))`, for mouse clicks and `.trigger("click")` alike.
- ¶80 🤖 Confirmed on 4.1.11 in headless Firefox: adding `disabled` to `#node-dialog-ok` from a capture-phase listener stops Node-RED's save.
  A `click` capture listener on the tray catches a mouse click; a `keydown` capture listener on `window` catches Ctrl+Enter, because it runs before Node-RED's keyboard handler.
  A jQuery `click` handler bound by the dialog on `#node-dialog-ok` still runs and sees the class.
  Removing the class and triggering `click` afterwards completes the save.
- ¶90 🤖 The capture listeners add `disabled` on every Done click and every keydown, without asking the pre-save actions (§455 ¶20); a keydown's class is removed in a `requestAnimationFrame` callback, before the next paint, unless Done was clicked.
  The keydown listener does not match the confirm shortcut: Node-RED's matching uses internal key-code tables, and copying it would be custom parsing.
- ¶100 🤖 `RED.actions.invoke("core:confirm-edit-tray")` without a key event (e.g. from the action list) saves without waiting.
  Wrapping the action is not possible cleanly: `RED.actions.add` refuses to override an action and `getAction` returns only the handler, not its label.
  For this path, `oneditsave` finds the imports unknown, keeps the previous `libs` and shows a `RED.notify` warning (the dialog is gone).

## §455 Pre-save actions (§400 ¶150)

- ¶10 🤖 `src/editor/edit-dialog.ts` holds the reusable edit dialog helpers (§400 ¶210): the pre-save action contract and runner, and `EditDialogFooterStatusView` (§455 ¶50); it knows nothing of imports.
- ¶20 🤖 The contract of one action (§400 ¶160, ¶170):
  ```ts
  /** Work an edit dialog finishes before Node-RED saves it. */
  export interface EditDialogPreSaveAction {
      /** Done's text while the save waits for this action, e.g. "Completing type check…". */
      readonly doneButtonTextOverride: string;
      /** Called on each Done click: the work the save must wait for, or `undefined` when there is none. Rejecting keeps the dialog open. */
      startWorkBeforeSave(): Promise<void> | undefined;
  }
  ```
  A Promise cannot be inspected synchronously, and the decision to stop Node-RED's save is synchronous; returning `undefined` is that synchronous answer.
  The method is called only on Done clicks, never on key presses, because starting the work sends a request.
- ¶30 🤖 `EditDialogPreSaveActionRunner(tray, actions)` owns the Done interception of §450 ¶70–¶90.
  On a Done click it asks each action in turn; while one returns a Promise, Done shows that action's `doneButtonTextOverride` and the runner awaits it, then asks all actions again; when every action returns `undefined`, it clicks Done.
  Done clicks while the runner awaits are ignored.
  When a Promise rejects, Done gets its text back and the dialog stays open; the action itself shows why (§455 ¶40).
  `dispose()` removes the listeners, and a Promise settling after it no longer clicks Done.
- ¶40 🤖 `ImportAnalysisPreSaveAction` (in `src/editor/import-analysis.ts`, §400 ¶200) is the one instance.
  `startWorkBeforeSave()` returns `undefined` when the code is not ready, its imports are known, or the user has chosen to save this text anyway (§460); otherwise `analyse(current text)`.
  On failure it remembers the text as saved anyway, shows the footer status (§460 ¶10) and rejects.
  `savesWithoutImports(code)` is on it for `oneditsave`, and `codeChanged()` clears its footer status (§445 ¶30).
- ¶50 🤖 `EditDialogFooterStatusView` identifies who showed a status by `EditDialogFooterStatusSource`, a branded string (§400 ¶180); each user defines its own constant (`IMPORT_ANALYSIS_FOOTER_STATUS` in `import-analysis.ts`, `TYPINGS_FOOTER_STATUS` in `typescript.html.ts`).
- ¶60 🤖 Node fields: `preSaveActionRunner`, `importAnalysisPreSaveAction`, `importsTracker`.

## §460 Done when the analysis fails

- ¶10 🤖 Done gets its text back and the footer status (§445) says that clicking Done again saves anyway, with the reason.
- ¶20 🤖 The next Done click for the same text saves without waiting; `libs` keeps its previous value.
  Editing the text cancels that permission.

## §470 `oneditsave`

- ¶15 🤖 Confirmed on 4.1.11 (source of `handleEditSave` and in the browser): `libs` set synchronously in `oneditsave` is recorded in the edit's history entry, and undo restores the previous `libs`.
  A value thrown from `oneditsave` is caught and logged, and the save continues, so throwing cannot stop a save.
- ¶20 🤖 `oneditsave` sets `node.libs` synchronously from `importsOf(code)` when known; it never requests anything, sets `libs` later, or calls `RED.nodes.dirty`.

## §480 Tests

- ¶10 🤖 `CompilerRuntime.readImports` and the `module-imports` route answer runtime and type-only specifiers without building a program.
- ¶20 🤖 `CodeImportAnalysisTracker`: latest answer wins, `importsOf` only for exact text, `onImportsChanged` only on a changed set, `dispose` drops pending answers.
- ¶30 🤖 Dialog: a Done click with stale imports waits, then saves with the new `libs`; a failed analysis lets the second click save with the old `libs`; Cancel while waiting saves nothing.
