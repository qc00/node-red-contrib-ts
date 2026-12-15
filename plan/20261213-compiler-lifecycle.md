# One owner for the compiler processes' lifecycle

Legend: 👤 = verbatim from user, 🤖 = from AI.
Numbering: `§` sections, `¶` items, gaps left for insertion; continues the numbering of `plan/` (last used §640).

## §700 Context

- ¶10 🤖 The other AI's review: `Compiler` and `CompilerRuntime` overlap, most operations are forwarded through both, and the lifecycle (`starting`, `activeUses`, `retired`, `closing`, `forceStop`, `current`, `idleTimer`, `stopped`, the set of retired compilers) has no explicit representation of its valid transitions.
  It also reports that every `Compiler.use` attaches a continuation to the process's exit promise that stays until the process exits, and that `CompilerRuntime.transpile` restarts the compiler on any exception.
- ¶20 👤 "I am well aware of this issue. The compiler evolved through multiple less-than-successful attempts to control RAM usage (e.g. using workers) before switching to tsc7 in this branch and settling on the current two class API."
- ¶30 🤖 The other AI proposed `compiler/process.ts` (native API and process adaptation), `compiler/lifecycle.ts` (acquisition, retirement, idle shutdown) and `compiler/service.ts` (user-facing compiler operations), with a lifecycle manager that does not know what transpilation, legacy conversion or context inference are.
- ¶40 👤 "I agree that the other AI over-designed `service.ts`. Two files in `src/` should be sufficient."
- ¶50 👤 (a failed transpile force-stopping a type check running on the same process) "I feel this is unlikely because the deploy button is greyed out until it's done, so will require multiple users deploying at the same time, which is rare for this application. So I don't think it's worth addressing."
- ¶60 👤 (keep §265 ¶20's recovery as it is, or move it into every operation and narrow it to errors that show a broken process) "\"Restart on any transpile error\". I guess we can agree trying to continue to use a process that has been sent `SIGTERM` is crazy. I also don't want to couple to compiler error messages unless they're explicitly designed for mechanical processing."
- ¶70 👤 (the lifecycle owner's name) "Just `Compiler`"
- ¶80 👤 "So the AI that did the restart change didn't expand it to other uses. I fell like I don't care if readImports or collectCodeTypes fails after just one try. The other uses should retry after a restart. The `Compiler` method should accept a callback and automatically calls it after restart instead of requiring the caller to handle the exception."
- ¶90 👤 "You have to remember my box is memory constrained. You cannot keep starting tsc processes while waiting for the old one to be killed. If `current` has also failed while waiting for the retired one to die, then should immediately reject further calls."
- ¶100 👤 (whether a failure of readImports or collectCodeTypes still retires the process) "Every failure retires (Recommended)"; (the API for retrying and one-try uses) "`useWithRestart`, `useFailingFast`"
- ¶110 👤 "§710 ¶20: call this file `compiler-interface` but the class should still be `Compiler`"
- ¶120 👤 "§720 ¶20: the wording of `Generation` should be removed. `CompilerProcess` is clear enough."
- ¶130 👤 "¶30 & §760: Instead of having fields like current, retired. I think the code will be more uniform with a `CompilerProcess[]` acting as a bounded queue."
- ¶140 👤 "§740  I don't see much value in this indirection."; (where the operations and their state live) "Call sites use directly"
- ¶150 👤 "§750 ¶10 \"Any failure of an operation\" is too vague. State exactly how you plan to detect a failure"
- ¶160 👤 "No, I am not doubting the value of caching. Why is this cache held in the compiler part of the logic instead of the caller handing a cached config to the compiler?"
- ¶170 👤 "Discounting extreme cases like the machine running out of RAM, the most likely cause of a compiler failure during config parse is invalid config, so it should just fail the tsconfig node, which should hopefully mark all dependent nodes as having error"
- ¶180 👤 (should an invalid tsconfig fail the config node instead of warning) "Yes. That should be the behaviour from the beginning. How would it make sense to trying to compile with config that won't parse?"
- ¶190 👤 (a config node's failure reaching the nodes that use it) "I am fairly certain there is some kind of dependency / error propagation system."
- ¶200 👤 (a failed startup leaving a process running) "I guess we can try to `close` if anything in it throws."
- ¶210 👤 (a hung request never being detected) "TS is Turing-complete, so unless you know how to solve the halting problem?"
- ¶220 👤 (`transpileNodeCode` staying next to the feature-agnostic `Compiler`) "No need to be super dogmatic."
- ¶230 👤 (a failed startup removing its process from the queue so the next use starts again) "I don't like the immediate attempt to start another instance. It will almost guaranteed to fail again. Is it possible to have `startTypeScriptCompiler` return a instance that's already retiring but still hows a slot in the queue for some time."
- ¶240 👤 (retiring a process closing it at once) "What happened to the 2s delay?"
- ¶250 👤 (how long a failed startup holds its slot) "30s is too long. Use 3s for now."
- ¶260 👤 (the next request after a failed startup still starting one process) "This is fine. Start-up failure should be relatively instant and doesn't use much resource yet. It's easier to do it this way than having a special handling."
- ¶270 👤 (compiler conversion errors fail the config node, ignored keys stay warnings) "OK"
- ¶280 👤 "§725 ¶10: due to JS API, the `current` should be `[0]`. Otherwise will have to check length each time to get to last. Given the small size, `unshift` is perfectly fine."

## §710 Files

- ¶10 🤖 `src/compiler-process.ts`: the `TypeScriptCompiler` interface and `startTypeScriptCompiler`, moved from `src/compiler.ts` with §730 ¶10 and §735 ¶10.
- ¶20 🤖 `src/compiler-interface.ts` (replacing `src/compiler.ts`): the `Compiler` class (§720), and `transpileNodeCode` with its options (§700 ¶220).
  `transpileNodeCode` also reads the code's run-time imports, which `Compiler.transpile` used to add.

## §720 Compiler

- ¶10 🤖 `Compiler` replaces both the current `Compiler` and `CompilerRuntime`, and knows nothing of the compiler's features.
  Its public members are `useWithRestart(operation)` and `useFailingFast(operation)` (§750), `registerSettings`, `unregisterSettings`, `shutdown`, and `userDir`, which call sites pass to the feature functions.
- ¶20 🤖 Each process is a private `CompilerProcess` record holding its startup promise, its count of active uses, whether it is retiring, whether its startup failed, its force-close timer and its close promise.
  It has no callbacks: `Compiler` makes every transition itself (§725).
- ¶40 🤖 A `CompilerProcess` stays in the queue (§760) until its exit is observed (§730 ¶10), not merely until it is asked to close, because it holds its memory until then.
- ¶60 🤖 Idle stop, keep-alive settings and their log lines behave as today.

## §725 Transitions

- ¶10 🤖 A use goes to the newest process in the queue if it is not retiring; otherwise a new process is started and put in front, as §760 allows.
- ¶20 🤖 A use ending on the newest process with no other active use schedules the idle stop.
- ¶30 🤖 Retiring a process stops it from taking new uses.
  It is closed when its last active use ends, or `CLOSE_TIMEOUT_MS` (2s) after it retired, whichever comes first (§700 ¶240); uses still running then are rejected by its exit (§730 ¶20).
- ¶40 🤖 A failed startup leaves its process in the queue as retiring (§735 ¶20).
- ¶50 🤖 A process exiting without having retired logs the unexpected stop.
- ¶60 🤖 `shutdown` refuses later uses, closes every process in the queue at once and waits until the queue is empty.

## §730 Waiting for a process to exit

- ¶10 🤖 `TypeScriptCompiler.exited: Promise<void>` becomes `exitSignal: AbortSignal`, aborted when the process has exited.
  `TypeScriptCompiler.close()` settles only once the process has exited, so `shutdown` waits for the exits.
- ¶20 🤖 Each use adds an `abort` listener that rejects that use, and removes it when the use ends, so nothing outlives the use.
  A shared promise would not do: `Promise.race` attaches a reaction to it on every call, and those stay until it settles.
- ¶30 🤖 `Compiler` adds one listener per process, which removes it from the queue and logs an unexpected stop (§725 ¶50).
- ¶40 🤖 A request is never timed out: a long type check cannot be told apart from a hung one (§700 ¶210).

## §735 Failed startup

- ¶10 🤖 `startTypeScriptCompiler` closes whatever it has started when any of its steps throws, then rethrows (§700 ¶200).
- ¶20 🤖 The `CompilerProcess` of a failed startup is not removed: it stays in the queue as retiring, holding its slot for `FAILED_STARTUP_SLOT_HOLD_MS` (3s, §700 ¶250) after the failure (§700 ¶230).
  The record lives in `Compiler`, not in what `startTypeScriptCompiler` returns: a `TypeScriptCompiler` that never started would have no `api`, `fs` or `ast` to offer.
- ¶30 🤖 Every use waiting on that startup is rejected with its error, and `useWithRestart` does not call again after a startup failure (§750 ¶40).
- ¶40 🤖 One slot is left, so the next request after the failure can still start one process (§700 ¶260); if that one fails too, both slots are held and uses are rejected until a hold ends (§760 ¶20).

## §740 Call sites

- ¶10 🤖 Each caller passes the feature module's function to `Compiler` itself; there is no class of operations between them.
- ¶20 🤖 `useWithRestart`: the node's transpile with its import reading (`compileTypeScript` in `src/typescript.ts`), the legacy conversion of a node and of the `/convert` route, the tsconfig resolution of the config node, of nodes without one and of the `/compiler-options` route, and the deploy type check.
- ¶30 🤖 `useFailingFast`: the `/module-imports` and `/module-types` routes (§700 ¶80).
- ¶40 🤖 `src/typescript.ts` creates the `Compiler` and the `DeployTypeChecker`, and passes the `Compiler` to `registerTypeScriptAdminRoutes`.

## §745 Resolved compiler options

- ¶10 🤖 The text-keyed cache in the compiler, `MAX_CACHED_TSCONFIGS` with it, goes.
  The config node resolves its tsconfig once when it starts and keeps the promise; redeploying it creates a new node, and so a new resolution.
- ¶20 🤖 A typescript node takes the promise from its config node, or resolves the default (empty) tsconfig itself when it has none, and hands the resolved options to its transpile and to the deploy type check.
- ¶30 🤖 `TypeCheckNodeRegistration.tsconfig` becomes the promise of resolved options; a node whose resolution failed is left out of the check, as a node whose legacy conversion failed already is.
  `TypeCheckRequestTarget` goes: the coordinator hands the type checker its own `TypeCheckTarget`.

## §748 Invalid tsconfig

- ¶10 🤖 Errors: text that is not JSON, a value that is not an object, and every error the compiler reports when converting `compilerOptions` (an unknown option, a value of the wrong type).
- ¶20 🤖 Warnings, as today: keys this node ignores (top-level keys other than `compilerOptions` and `$schema`, and the emit-shaping options).
- ¶30 🤖 `ResolvedCompilerOptions` gains `errors: string[]`; `resolveCompilerOptions` still returns rather than throws, so the config dialog can list errors next to warnings in `#node-config-tsconfig-warnings`.
- ¶40 🤖 A config node whose resolution has errors, or whose resolution failed, reports them with `this.error(…)` (`tsconfig has errors: …` or `tsconfig could not be checked: …`) and keeps a rejected promise of its options (§700 ¶170, ¶180).
- ¶50 🤖 Node-RED 4.1.11 passes an error reported by a global config node on to the flows of every node using it, where Catch nodes receive it (`Flow.handleError`, `@node-red/runtime/lib/flows/Flow.js:615`); the user nodes get no status of their own from it.
- ¶60 🤖 Each node using that config node fails its compilation with the rejection, reported as `Compilation error: …` like any other, and is left out of the type check (§745 ¶30).

## §750 Failures

- ¶10 🤖 A use fails exactly when the promise `Compiler` awaits for it rejects, which happens in one of three ways (¶12 to ¶16).
- ¶12 🤖 The process's startup (`startTypeScriptCompiler`) rejects: the process could not be spawned, or its first request failed.
- ¶14 🤖 The promise returned by the operation rejects, or the operation throws: a request to the process was answered with an error or its connection failed, or the feature code itself threw.
- ¶16 🤖 The process exits while the use is running (§730 ¶20).
- ¶20 🤖 The error itself is never inspected (§700 ¶60); results that carry diagnostics, warnings or tsconfig errors (§748 ¶30) are successes.
- ¶30 🤖 A failure retires the process the use ran on, unless it is already retiring; overlapping failures on one process therefore share one replacement.
- ¶40 🤖 After a failure of ¶14 or ¶16, `useWithRestart` calls the operation once more, on the next process (§760); after ¶12 it does not (§735 ¶30); `useFailingFast` never does.
  The failure of that second call is not retried again; it retires its own process like any other failure.

## §760 Bounded queue of processes

- ¶10 🤖 `Compiler` holds its processes in one `CompilerProcess[]`, newest first, which replaces `current`, the retired set and the retired flags (§700 ¶130).
  Only `[0]` can take new uses, and only while it is not retiring; a new process is added with `unshift` (§700 ¶280).
- ¶20 🤖 The queue holds at most two processes: a new one is appended only when fewer than two are in it.
  When the last process cannot take new uses and the queue is full, the use is rejected at once with an error saying the compiler is restarting, and no process is started.
- ¶30 🤖 So a replacement starts at once while its failed predecessor is being closed, but if the replacement fails too before the predecessor has exited, uses are rejected until one of the two has left the queue.
- ¶40 🤖 A rejected use is not queued; the caller's next request starts a process as usual once the queue has room.

## §770 Tests

- ¶10 🤖 `test/CompilerLifecycle.test.ts` tests `Compiler` with fake processes, adding: a long-lived process keeps no exit listener per finished use; `useFailingFast` retires without calling again; a third process is refused while two are in the queue, and allowed once one has left; a failed startup holds its slot and is not retried; a retired process still running other work is closed after `CLOSE_TIMEOUT_MS`.
- ¶20 🤖 `test/TypeScriptCompilerClient.test.ts` keeps testing against the real compiler, through `Compiler` and the feature functions; its file and `describe` names still say "TypeScriptCompilerClient", a name no type has any more, so they become `Compiler`.
  Its SIGTERM test is extended to a retrying use other than the transpile.
- ¶30 🤖 `test/TsconfigCompilerOptionsResolver.test.ts` and `test/ConfigWarnings.test.ts` cover the errors of §748 ¶10.
- ¶40 🤖 New: a config node with an invalid tsconfig fails, and its nodes report a compilation error (`test/NodeRuntime.test.ts`); a node whose code or tsconfig failed is left out of the type check (`test/DeployScheduling.test.ts`).
