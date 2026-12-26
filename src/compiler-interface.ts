import { CLOSE_TIMEOUT_MS, startTypeScriptCompiler, TypeScriptCompiler } from './compiler-process';
import { readCodeImports } from './module-types';
import type { CompilerOptionValues } from './compiler-options';

// #region virtual path helpers (to avoid circular references in type-checker.ts)
import * as path from 'path';

/** Where the in-memory files given to the compiler appear to live: inside the user directory, so their imports resolve against its node_modules. */
function virtualDirectory(userDir: string): string {
    return `${path.resolve(userDir).replace(/\\/g, '/')}/__node-red-ts__`;
}

export function virtualPath(userDir: string, fileName: string): string {
    return `${virtualDirectory(userDir)}/${fileName}`;
}
// #endregion

export interface CompilerSettings {
    keepAlive: boolean;
    idleTimeoutSeconds: number;
}

export interface CompilerLogger {
    info(message: string): void;
    warn(message: string): void;
}

export const DEFAULT_IDLE_TIMEOUT_SECONDS = 30;
/** A retiring process keeps its memory until it has exited, so it still counts. */
const MAX_PROCESSES = 2;
/** Keeps a request that follows a failed startup from starting another process straight away. */
const FAILED_STARTUP_SLOT_HOLD_MS = 3000;

class CompilerProcess {
    activeUses = 0;
    retiring = false;
    startupFailed = false;
    forceCloseTimer: NodeJS.Timeout | undefined;
    closing: Promise<void> | undefined;

    constructor(readonly starting: Promise<TypeScriptCompiler>) {}
}

/** The TypeScript compiler, started on demand, stopped when idle and restarted after a failure. */
export class Compiler {
    /** Newest first: only `[0]` takes new uses, and only while it is not retiring. */
    private readonly processes: CompilerProcess[] = [];
    private idleTimer: NodeJS.Timeout | undefined;
    private shutDown = false;
    private readonly settings = new Map<string, CompilerSettings>();

    constructor(
        readonly userDir: string,
        private readonly log: CompilerLogger,
        private readonly start = startTypeScriptCompiler,
    ) {}

    /** Runs the operation once more on a new process if it fails on a process that started. */
    async useWithRestart<T>(operation: (compiler: TypeScriptCompiler) => Promise<T>): Promise<T> {
        const compilerProcess = this.acquire();
        try {
            return await this.useProcess(compilerProcess, operation);
        } catch (error) {
            if (compilerProcess.startupFailed) throw error;
            return this.useProcess(this.acquire(), operation);
        }
    }

    async useFailingFast<T>(operation: (compiler: TypeScriptCompiler) => Promise<T>): Promise<T> {
        return this.useProcess(this.acquire(), operation);
    }

    registerSettings(id: string, value: CompilerSettings) {
        this.settings.set(id, value);
        this.scheduleIdleStop();
    }

    unregisterSettings(id: string) {
        this.settings.delete(id);
        this.scheduleIdleStop();
    }

    async shutdown() {
        this.shutDown = true;
        clearTimeout(this.idleTimer);
        for (const compilerProcess of this.processes) compilerProcess.retiring = true;
        await Promise.all(this.processes.map(compilerProcess => this.close(compilerProcess)));
        this.processes.length = 0;
    }

    private acquire(): CompilerProcess {
        if (this.shutDown) throw new Error('The TypeScript compiler has shut down');
        clearTimeout(this.idleTimer);
        const newest = this.processes[0];
        if (newest && !newest.retiring) return newest;
        if (this.processes.length >= MAX_PROCESSES) throw new Error('The TypeScript compiler is restarting');
        const compilerProcess = this.startProcess();
        this.processes.unshift(compilerProcess);
        return compilerProcess;
    }

    private startProcess(): CompilerProcess {
        const startedAt = Date.now();
        const compilerProcess = new CompilerProcess(this.start(this.userDir));
        compilerProcess.starting.then(
            compiler => {
                this.log.info(`TypeScript compiler started in ${Date.now() - startedAt}ms`);
                if (compiler.exitSignal.aborted) this.exited(compilerProcess);
                else compiler.exitSignal.addEventListener('abort', () => this.exited(compilerProcess), { once: true });
            },
            () => {
                compilerProcess.startupFailed = true;
                compilerProcess.retiring = true;
                setTimeout(() => this.remove(compilerProcess), FAILED_STARTUP_SLOT_HOLD_MS).unref();
            },
        );
        return compilerProcess;
    }

    private async useProcess<T>(compilerProcess: CompilerProcess, operation: (compiler: TypeScriptCompiler) => Promise<T>): Promise<T> {
        compilerProcess.activeUses++;
        try {
            const compiler = await compilerProcess.starting;
            return await untilExit(compiler.exitSignal, () => operation(compiler));
        } catch (error) {
            if (!compilerProcess.retiring) {
                this.log.warn('TypeScript compiler is being restarted');
                this.retire(compilerProcess);
            }
            throw error;
        } finally {
            compilerProcess.activeUses--;
            if (!compilerProcess.activeUses) {
                if (compilerProcess.retiring) void this.close(compilerProcess);
                else this.scheduleIdleStop();
            }
        }
    }

    private retire(compilerProcess: CompilerProcess) {
        compilerProcess.retiring = true;
        if (!compilerProcess.activeUses) void this.close(compilerProcess);
        else compilerProcess.forceCloseTimer ??= setTimeout(() => { void this.close(compilerProcess); }, CLOSE_TIMEOUT_MS).unref();
    }

    private close(compilerProcess: CompilerProcess): Promise<void> {
        clearTimeout(compilerProcess.forceCloseTimer);
        return compilerProcess.closing ??= compilerProcess.starting.then(compiler => compiler.close(), () => {});
    }

    private exited(compilerProcess: CompilerProcess) {
        if (!compilerProcess.retiring) {
            this.log.warn('TypeScript compiler process stopped unexpectedly');
            compilerProcess.retiring = true;
        }
        clearTimeout(compilerProcess.forceCloseTimer);
        this.remove(compilerProcess);
    }

    private remove(compilerProcess: CompilerProcess) {
        const index = this.processes.indexOf(compilerProcess);
        if (index >= 0) this.processes.splice(index, 1);
    }

    private scheduleIdleStop() {
        clearTimeout(this.idleTimer);
        const compilerProcess = this.processes[0];
        if (!compilerProcess || compilerProcess.retiring || compilerProcess.activeUses || this.shutDown) return;
        const all = [...this.settings.values()];
        if (all.some(s => s.keepAlive)) return;
        const seconds = all.length ? Math.max(...all.map(s => s.idleTimeoutSeconds)) : DEFAULT_IDLE_TIMEOUT_SECONDS;
        this.idleTimer = setTimeout(() => {
            if (compilerProcess.retiring || compilerProcess.activeUses) return;
            this.retire(compilerProcess);
            this.log.info(`TypeScript compiler stopped after ${seconds}s idle`);
        }, seconds * 1000).unref();
    }
}

/** Rejects when the process exits first; the listener goes with the use, so a long-lived process collects none. */
function untilExit<T>(exitSignal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const rejectOnExit = () => reject(new Error('The TypeScript compiler process stopped'));
        if (exitSignal.aborted) return rejectOnExit();
        exitSignal.addEventListener('abort', rejectOnExit, { once: true });
        Promise.resolve().then(operation).then(resolve, reject)
            .finally(() => exitSignal.removeEventListener('abort', rejectOnExit));
    });
}

export interface TranspiledNodeCode {
    /** CommonJS JavaScript of the node's module. */
    output: string;
    /** `Line l:c: message` texts. */
    diagnostics: string[];
    /** Modules to load before the output runs. */
    imports: string[];
}

/** `ScriptTarget` values of the compiler. */
function scriptTargetOfRuntime(): number {
    const major = parseInt(process.version.slice(1).split('.')[0], 10);
    if (major >= 22) return 11; // ES2024
    if (major >= 20) return 10; // ES2023
    if (major >= 18) return 9; // ES2022
    return 8; // ES2021
}

const COMMON_JS_MODULE_KIND = 1;

/** As permissive as possible: transpiling only strips types, problems are reported by the deploy-time check. */
const TRANSPILE_OPTIONS: CompilerOptionValues = {
    target: scriptTargetOfRuntime(),
    module: COMMON_JS_MODULE_KIND,
    allowJs: true,
    strict: false,
    noEmitOnError: false,
    importHelpers: false,
};

/** The compiler always emits the prologue; nodes ran in sloppy mode before their code became a module, and still do. */
const USE_STRICT_PROLOGUE_PATTERN = /^\s*(["'])use strict\1;?\s*/;

/** Turns a node's module into CommonJS JavaScript without type checking, and lists the modules it loads at run time. */
export async function transpileNodeCode(
    compiler: TypeScriptCompiler,
    code: string,
    emitOptions: CompilerOptionValues,
    userDir: string,
): Promise<TranspiledNodeCode> {
    const result = await compiler.api.transpileModule(code, { compilerOptions: { ...TRANSPILE_OPTIONS, ...emitOptions }, reportDiagnostics: true });
    const imports = await readCodeImports(compiler, code, userDir);
    return {
        output: result.outputText.replace(USE_STRICT_PROLOGUE_PATTERN, ''),
        diagnostics: (result.diagnostics || []).map(diagnostic => {
            const start = diagnostic.startPosition;
            return start ? `Line ${start.line + 1}:${start.character + 1}: ${diagnostic.text}` : diagnostic.text;
        }),
        imports: imports.runtime,
    };
}
