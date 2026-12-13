import { resolve as resolvePath } from 'node:path';
import type { API } from 'typescript/async';
import type { ContextTypeRegistrySnapshot } from './context-types';
import type { TypeCheckRequestTarget } from './deploy-scheduler';
import { DeployTypeChecker, TypeCheckProgressSink } from './type-checker';
import { collectCodeTypeFiles, CodeModuleTypeFiles, NodeCodeImports, readCodeImports } from './module-types';
import { convertLegacyNode, LegacyNodeSections } from './legacy-conversion';
import { CompilerOptionValues, ResolvedCompilerOptions, resolveCompilerOptions } from './compiler-options';

/** A running native TypeScript compiler process and the modules of the `typescript` package that talk to it. */
export interface TypeScriptCompiler {
    readonly api: API;
    readonly typeFormatFlags: Pick<typeof import('typescript/async'), 'TypeFormatFlags'>;
    readonly fs: typeof import('typescript/fs');
    readonly ast: typeof import('typescript/ast');
    /** Settles when the compiler process has ended, for whatever reason. */
    readonly exited: Promise<void>;
    /** Parses tsconfig text with TypeScript's native JSONC parser. */
    readConfigText(text: string): Promise<unknown>;
    /** Resident memory of the compiler process in bytes, where the platform makes it readable. */
    residentMemory(): Promise<number | undefined>;
    close(): Promise<void>;
}

const CLOSE_TIMEOUT_MS = 2000;

interface CompilerChildProcess {
    pid?: number;
    once(event: 'exit', listener: () => void): void;
    kill(signal: 'SIGKILL'): boolean;
}

/** The `typescript` package is ESM-only and this bundle is CommonJS, hence the dynamic imports. */
export async function startTypeScriptCompiler(currentDirectory: string): Promise<TypeScriptCompiler> {
    const [apiModule, fs, ast] = await Promise.all([
        import('typescript/async'),
        import('typescript/fs'),
        import('typescript/ast'),
    ]);
    const configTexts = new Map<string, string>();
    let nextConfig = 0;
    const os: typeof fs.serverFS.useOS = fs.serverFS.useOS;
    const api = new apiModule.API({ cwd: currentDirectory, fs: {
        directoryExists: os, fileExists: os, getAccessibleEntries: os,
        realpath: os, stat: os, writeFile: os, removeFile: os,
        readFile: file => configTexts.get(file.replace(/\\/g, '/')) ?? os,
    } });
    // Forces the process to start now, so a failure to start surfaces here.
    await api.parseJsonConfigFileContent({ files: [] }, { configDirectory: currentDirectory });
    const child: CompilerChildProcess | undefined = (api as any).client?.process;
    const exited = new Promise<void>(resolve => child?.once('exit', resolve));

    return {
        api,
        typeFormatFlags: apiModule,
        fs,
        ast,
        exited,
        readConfigText: async text => {
            const file = resolvePath(currentDirectory, `.__node_red_ts_config_${++nextConfig}.json`).replace(/\\/g, '/');
            configTexts.set(file, text);
            try {
                const result = await api.readConfigFile(file);
                if (result.error) throw new Error(result.error.text);
                return result.config;
            } finally { configTexts.delete(file); }
        },
        residentMemory: async () => {
            const pid = child?.pid;
            if (!pid || process.platform !== 'linux') return undefined;
            try {
                const { readFile } = await import('fs/promises');
                const status = await readFile(`/proc/${pid}/status`, 'utf8');
                const kilobytes = /^VmHWM:\s+(\d+) kB/m.exec(status)?.[1];
                return kilobytes ? Number(kilobytes) * 1024 : undefined;
            } catch {
                return undefined;
            }
        },
        close: async () => {
            // A process that is shutting down on its own stops answering, including the request to close.
            await Promise.race([api.close().catch(() => {}), new Promise(resolve => setTimeout(resolve, CLOSE_TIMEOUT_MS).unref())]);
            child?.kill('SIGKILL');
        },
    };
}

export interface CompilerSettings {
    keepAlive: boolean;
    idleTimeoutSeconds: number;
}

export interface CompilerLogger {
    info(message: string): void;
    warn(message: string): void;
}

export const DEFAULT_IDLE_TIMEOUT_SECONDS = 30;
const MAX_CACHED_TSCONFIGS = 16;

export interface CompilerOptionsSummary {
    options: CompilerOptionValues;
    json: Record<string, unknown>;
    warnings: string[];
}

/** One compiler generation. Retirement never changes the instance used by existing calls. */
export class Compiler {
    private starting: Promise<TypeScriptCompiler> | undefined;
    private activeUses = 0;
    private retired = false;
    private closing: Promise<void> | undefined;
    private forceStop: NodeJS.Timeout | undefined;
    private resolvedByText = new Map<string, Promise<ResolvedCompilerOptions>>();
    private readonly typeChecker: DeployTypeChecker;

    constructor(
        private readonly userDir: string,
        private readonly log: CompilerLogger,
        private readonly start = startTypeScriptCompiler,
        private readonly onIdle: () => void = () => {},
        private readonly onDisposed: () => void = () => {},
        private readonly onExitedUnexpectedly: () => void = () => {},
    ) {
        this.typeChecker = new DeployTypeChecker(userDir);
    }

    get busy() { return this.activeUses > 0; }

    async use<T>(operation: (compiler: TypeScriptCompiler) => Promise<T>): Promise<T> {
        if (this.retired) throw new Error('The TypeScript compiler has been retired');
        this.activeUses++;
        try {
            if (!this.starting) {
                const startedAt = Date.now();
                const starting = this.start(this.userDir);
                this.starting = starting;
                starting.then(
                    compiler => {
                        this.log.info(`TypeScript compiler started in ${Date.now() - startedAt}ms`);
                        compiler.exited.then(() => {
                            if (this.retired) return;
                            this.log.warn('TypeScript compiler process stopped unexpectedly');
                            this.onExitedUnexpectedly();
                        });
                    },
                    () => { if (this.starting === starting) this.starting = undefined; },
                );
            }
            const compiler = await this.starting;
            const stopped = compiler.exited.then(() => { throw new Error('The TypeScript compiler process stopped'); });
            stopped.catch(() => {});
            return await Promise.race([operation(compiler), stopped]);
        } finally {
            this.activeUses--;
            if (!this.busy) {
                if (this.retired) void this[Symbol.asyncDispose]();
                else this.onIdle();
            }
        }
    }

    retire() {
        if (this.retired) return;
        this.retired = true;
        if (!this.busy) void this[Symbol.asyncDispose]();
        else this.forceStop = setTimeout(() => { void this[Symbol.asyncDispose](); }, CLOSE_TIMEOUT_MS).unref();
    }

    [Symbol.asyncDispose](): Promise<void> {
        this.retired = true;
        clearTimeout(this.forceStop);
        return this.closing ??= (async () => {
            try { await (await this.starting)?.close(); } catch { /* Already gone, or startup failed. */ }
            finally { this.onDisposed(); }
        })();
    }

    transpile(code: string, tsconfig: string | undefined): Promise<TranspiledNodeCode> {
        return this.use(async compiler => {
            const transpiled = await transpileNodeCode(compiler, code, (await this.resolve(compiler, tsconfig)).emitOptions);
            const imports = await readCodeImports(compiler, code, this.userDir);
            return { ...transpiled, imports: imports.runtime };
        });
    }

    convertLegacy(legacy: LegacyNodeSections): Promise<string> {
        return this.use(compiler => convertLegacyNode(compiler, legacy, this.userDir));
    }

    resolveCompilerOptions(tsconfig: string | undefined): Promise<CompilerOptionsSummary> {
        return this.use(async compiler => {
            const { options, json, warnings } = await this.resolve(compiler, tsconfig);
            return { options, json, warnings };
        });
    }

    readImports(code: string): Promise<NodeCodeImports> {
        return this.use(compiler => readCodeImports(compiler, code, this.userDir));
    }

    collectCodeTypes(code: string): Promise<CodeModuleTypeFiles> {
        return this.use(compiler => collectCodeTypeFiles(compiler, code, this.userDir));
    }

    typeCheck(rev: string | undefined, targets: TypeCheckRequestTarget[], progress: TypeCheckProgressSink): Promise<ContextTypeRegistrySnapshot> {
        return this.use(async compiler => this.typeChecker.check(compiler, rev,
            await Promise.all(targets.map(async target => ({
                instanceId: target.instanceId,
                definition: target.definition,
                compilerOptions: await this.resolve(compiler, target.tsconfig),
            }))), progress));
    }

    private resolve(compiler: TypeScriptCompiler, tsconfig: string | undefined): Promise<ResolvedCompilerOptions> {
        const text = tsconfig || '';
        let resolved = this.resolvedByText.get(text);
        if (!resolved) {
            if (this.resolvedByText.size >= MAX_CACHED_TSCONFIGS) this.resolvedByText.clear();
            resolved = resolveCompilerOptions(compiler, text, this.userDir);
            resolved.catch(() => { if (this.resolvedByText.get(text) === resolved) this.resolvedByText.delete(text); });
            this.resolvedByText.set(text, resolved);
        }
        return resolved;
    }
}

// Each Node-RED runtime owns its current generation; existing calls keep their captured instance.
export class CompilerRuntime {
    private current: Compiler | undefined;
    private idleTimer: NodeJS.Timeout | undefined;
    private stopped = false;
    private readonly settings = new Map<string, CompilerSettings>();
    private readonly retired = new Set<Compiler>();

    constructor(
        private readonly userDir: string,
        private readonly log: CompilerLogger,
        private readonly start = startTypeScriptCompiler,
    ) {}

    private retire(compiler: Compiler) {
        this.retired.add(compiler);
        compiler.retire();
    }

    private scheduleIdleStop() {
        clearTimeout(this.idleTimer);
        if (!this.current || this.current.busy || this.stopped) return;
        const all = [...this.settings.values()];
        if (all.some(s => s.keepAlive)) return;
        const seconds = all.length ? Math.max(...all.map(s => s.idleTimeoutSeconds)) : DEFAULT_IDLE_TIMEOUT_SECONDS;
        const compiler = this.current;
        this.idleTimer = setTimeout(() => {
            if (this.current !== compiler || compiler.busy) return;
            this.current = undefined;
            this.retire(compiler);
            this.log.info(`TypeScript compiler stopped after ${seconds}s idle`);
        }, seconds * 1000).unref();
    }

    private newCompiler(): Compiler {
        const compiler = new Compiler(this.userDir, this.log, this.start,
            () => this.scheduleIdleStop(),
            () => this.retired.delete(compiler),
            () => {
                if (this.current !== compiler) return;
                this.current = undefined;
                this.retire(compiler);
            });
        return compiler;
    }

    private getCompiler() {
        if (this.stopped) throw new Error('The TypeScript compiler runtime has shut down');
        clearTimeout(this.idleTimer);
        return this.current ??= this.newCompiler();
    }

    async transpile(code: string, tsconfig: string | undefined) {
        const compiler = this.getCompiler();
        try { return await compiler.transpile(code, tsconfig); }
        catch {
            if (this.current === compiler) {
                this.current = this.newCompiler();
                this.retire(compiler);
                this.log.warn('TypeScript compiler is being restarted');
            }
            return this.getCompiler().transpile(code, tsconfig);
        }
    }

    resolveCompilerOptions(text: string | undefined) {
        return this.getCompiler().resolveCompilerOptions(text);
    }

    convertLegacy(legacy: LegacyNodeSections) {
        return this.getCompiler().convertLegacy(legacy);
    }

    readImports(code: string) {
        return this.getCompiler().readImports(code);
    }

    collectCodeTypes(code: string) {
        return this.getCompiler().collectCodeTypes(code);
    }

    typeCheck(rev: string | undefined, targets: TypeCheckRequestTarget[], progress: TypeCheckProgressSink) {
        return this.getCompiler().typeCheck(rev, targets, progress);
    }

    use<T>(operation: (compiler: TypeScriptCompiler) => Promise<T>) {
        return this.getCompiler().use(operation);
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
        this.stopped = true;
        clearTimeout(this.idleTimer);
        if (this.current) this.retired.add(this.current);
        this.current = undefined;
        await Promise.all([...this.retired].map(c => c[Symbol.asyncDispose]()));
        this.retired.clear();
    }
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

/** Turns a node's module into CommonJS JavaScript without type checking. */
export async function transpileNodeCode(
    compiler: TypeScriptCompiler,
    code: string,
    emitOptions: CompilerOptionValues,
): Promise<Omit<TranspiledNodeCode, 'imports'>> {
    const result = await compiler.api.transpileModule(code, { compilerOptions: { ...TRANSPILE_OPTIONS, ...emitOptions }, reportDiagnostics: true });
    return {
        output: result.outputText.replace(USE_STRICT_PROLOGUE_PATTERN, ''),
        diagnostics: (result.diagnostics || []).map(diagnostic => {
            const start = diagnostic.startPosition;
            return start ? `Line ${start.line + 1}:${start.character + 1}: ${diagnostic.text}` : diagnostic.text;
        }),
    };
}
