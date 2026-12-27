import type { Compiler } from './compiler-interface';
import type { CompilerOptionValues } from './compiler-options';
import type { TypeScriptCompiler } from './compiler-process';
import { readCodeImports } from './module-types';
import { DoneFun, FunctionSandbox, Msg, NodeWrapper, Sandbox, SendFun, VmSandbox } from './sandbox';
import type { TypeScriptNode } from './typescript-node';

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

/** Shapes a loaded module so the emitted CommonJS interop reads it the way Node's own `import` would. */
function asImportedNamespace(namespace: any): any {
    const result: any = {};
    for (const key of Object.keys(namespace)) {
        Object.defineProperty(result, key, { enumerable: true, get: () => namespace[key] });
    }
    Object.defineProperty(result, '__esModule', { value: true });
    return result;
}

/**
 * Loads the code's imports up front, because the emitted `require` calls are synchronous.
 * A failure only matters if the code requires the module: imports used only as types are dropped by the compiler.
 */
async function loadImports(imports: string[], RED: any): Promise<(specifier: string) => any> {
    const loaded = new Map<string, { value?: any; error?: any }>();
    await Promise.all(imports.map(async specifier => {
        try {
            loaded.set(specifier, { value: asImportedNamespace(await RED.import(specifier)) });
        } catch (error: any) {
            loaded.set(specifier, { error });
        }
    }));
    return specifier => {
        const entry = loaded.get(specifier);
        if (!entry) return require(specifier);
        if (entry.error) throw new Error(`Failed to load module '${specifier}': ${entry.error?.message || entry.error}`);
        return entry.value;
    };
}

/** Runs one node's code, from compiling it to its `onStop`. */
export class CodeRunner {
    private sandbox: Sandbox | undefined;
    /** Rejected when the code could not be compiled or its top level failed. */
    private starting: Promise<Sandbox> | undefined;

    constructor(private readonly node: TypeScriptNode, private readonly compiler: Compiler) {}

    /** Starts the code unless it was started before; `undefined` after reporting on the node why it does not run. */
    async start(): Promise<Sandbox | undefined> {
        try {
            return await (this.starting ??= this.load());
        } catch (error: any) {
            this.node.error('Compilation error: ' + (error.stack || error.message));
            return undefined;
        }
    }

    async handleMessage(msg: Msg, send: SendFun, done: DoneFun) {
        const sandbox = await this.start();
        if (!sandbox) { done(); return; }

        let doneCalled = false;
        const safeDone = (err?: any) => {
            if (!doneCalled) { doneCalled = true; done(err); }
        };

        try {
            const messageNode = new NodeWrapper(this.node, send, safeDone, msg._msgid);
            messageNode.send(await sandbox.callHandler('onMessage', msg, messageNode), false);
            safeDone();
        } catch (error: any) {
            safeDone(error);
        }
    }

    /** Runs `onStop` once the code has started; code that failed to start has nothing to stop. */
    async stop(removed: boolean) {
        const sandbox = await this.starting?.catch(() => undefined);
        try {
            await sandbox?.callHandler('onStop', removed);
        } catch (error: any) {
            this.node.error('Error in onStop: ' + (error?.stack || error?.message || error));
        }
        this.sandbox?.clearTimers();
    }

    private async load(): Promise<Sandbox> {
        const { output, imports } = await this.compile();
        const requireModule = await loadImports(imports, this.node.RED);
        const sandbox = this.sandbox = this.node.def.useVm === true ? new VmSandbox(this.node) : new FunctionSandbox(this.node);
        await sandbox.evaluate(output, requireModule);
        try {
            await sandbox.callHandler('onStart');
        } catch (error: any) {
            this.node.error('Error in onStart: ' + (error.stack || error.message));
        }
        return sandbox;
    }

    private async compile(): Promise<TranspiledNodeCode> {
        const { node, compiler } = this;
        const { code } = node.def;
        const { emitOptions } = await node.compilerOptions;
        node.log(`Compiling TypeScript (${code.length} chars)`);
        const startedAt = Date.now();
        let result: TranspiledNodeCode;
        try {
            result = await compiler.useWithRestart(c => transpileNodeCode(c, code, emitOptions, compiler.userDir));
        } catch (error: any) {
            throw new Error(`Compilation failed: ${error?.message || error}`);
        }
        if (result.diagnostics.length) node.error(`TypeScript diagnostics:\n${result.diagnostics.join('\n')}`);
        node.log(`TypeScript compilation finished in ${Date.now() - startedAt}ms`);
        return result;
    }
}
