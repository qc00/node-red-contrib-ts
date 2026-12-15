import { NodeAPI, Node, NodeDef } from 'node-red';
import * as vm from 'vm';
import { registerTypeScriptAdminRoutes } from './routes';
import { DeployTypeCheckCoordinator } from './deploy-scheduler';
import { Compiler, DEFAULT_IDLE_TIMEOUT_SECONDS, TranspiledNodeCode, transpileNodeCode } from './compiler-interface';
import { ResolvedCompilerOptions, resolveCompilerOptions } from './compiler-options';
import { convertLegacyNode } from './legacy-conversion';
import { DeployTypeChecker, NodeSourceDefinition } from './type-checker';

interface TypeScriptNodeDef extends NodeDef {
    name: string;
    /** The node's module; empty for a node saved before the code became one module. */
    code?: string;
    func?: string;
    initialize?: string;
    finalize?: string;
    outputs: number;
    timeout?: number;
    useVm: boolean;
    updated?: number;
    libs?: Array<{var: string, module: string}>;
    declare?: string;
    tsconfig?: string;
    _alias?: string;
    _flow?: { subflowDef?: { id: string } };
}

interface TypeScriptConfigNodeDef extends NodeDef {
    tsconfig?: string;
    persistentService?: boolean;
    idleTimeoutSeconds?: number | string;
}

interface TypeScriptConfigNode extends Node {
    /** Rejected when the tsconfig has errors: a node using it does not compile. */
    compilerOptions: Promise<ResolvedCompilerOptions>;
    persistentService: boolean;
}

type Msg = {
    [name: string]: any
}

type SendFun = (msg: Msg|Msg[]) => void;
type DoneFun = (err?: any) => void;

interface Compilation {
    updated: number;
    ready: Promise<void>;
    fun: (msg: Msg, send: SendFun, done: DoneFun) => Promise<any>;
    ini: () => Promise<void>;
    fin: () => Promise<void>;
}

interface NodeHandlers {
    onStart?(): unknown;
    onMessage?(msg: Msg, node: NodeWrapper): unknown;
    onStop?(): unknown;
}

declare const __PKG_VERSION__: string;
declare const __BUILD_DATE__: string;

class NodeWrapper {
    constructor(
        private _node: TsNode,
        private _send: SendFun,
        private _done: DoneFun,
        private _msgid: string,
    ) {}

    get RED() { return this._node.RED; }
    get id() { return this._node.id; }
    get name() { return this._node.name; }
    get path() { return this._node._path; }
    get outputCount() { return this._node.def.outputs; }
    get packageVersion() { return __PKG_VERSION__; }
    get buildDate() { return __BUILD_DATE__; }

    log(...args: any[]) { return this._node.log(...args); }
    warn(...args: any[]) { return this._node.warn(...args); }
    error(...args: any[]) { return this._node.error(...args); }
    debug(...args: any[]) { return this._node.debug(...args); }
    trace(...args: any[]) { return this._node.trace(...args); }
    status(...args: any[]) {
        this._node.clearStatus = true;
        return this._node.status(...args);
    }

    on(...args: any[]) {
        if (args[0] === "input") {
            const RED = this._node.RED;
            throw new Error(RED._("function.error.inputListener"));
        }
        return (this._node as any).on(...args);
    }

    send(msg: Msg | Msg[]) {
        sendResults(this._send, this._msgid, msg);
    }

    done(err?: any) {
        this._done(err);
    }

    toJSON() {
        return {
            id: this.id,
            name: this.name,
            path: this.path,
            outputCount: this.outputCount,
            packageVersion: this.packageVersion,
            buildDate: this.buildDate,
        }
    }
}

const sendResults = (send: SendFun, msgid: string, msgs: any) => {
    if (msgs == null) return;
    if (!Array.isArray(msgs)) msgs = [msgs];
    for (const output of msgs) {
        if (!output) continue;
        const arr = Array.isArray(output) ? output : [output];
        for (const m of arr) {
            if (m && typeof m === 'object' && !Buffer.isBuffer(m)) m._msgid = msgid;
        }
    }
    send(msgs);
}

async function compileTypeScript(node: TsNode, code: string): Promise<TranspiledNodeCode> {
    const { emitOptions } = await node.compilerOptions;
    node.log(`Compiling TypeScript (${code.length} chars)`);
    const startedAt = Date.now();
    let result: TranspiledNodeCode;
    try {
        result = await node.compiler.useWithRestart(c => transpileNodeCode(c, code, emitOptions, node.compiler.userDir));
    } catch (error: any) {
        throw new Error(`Compilation failed: ${error?.message || error}`);
    }
    if (result.diagnostics.length) node.error(`TypeScript diagnostics:\n${result.diagnostics.join('\n')}`);
    node.log(`TypeScript compilation finished in ${Date.now() - startedAt}ms`);
    return result;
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

async function newCompilation(node: TsNode, comp: Compilation, def: TypeScriptNodeDef, RED: any): Promise<void> {
    const useVm = def.useVm === true;
    const timeoutSeconds = Number(def.timeout) || Number((RED as any).settings?.globalFunctionTimeout) || 0;
    const timeout = timeoutSeconds > 0 ? Math.round(timeoutSeconds * 1000) : undefined;

    const { output, imports } = await compileTypeScript(node, await node.code);
    const requireModule = await loadImports(imports, RED);

    const nodeContext = node.context();
    const nodeSend = (...args: any[]) => node.send(...args);

    const withError = (cb: Function) => {
        try {
            const res = cb();
            if (typeof res?.catch === 'function') {
                res.catch(err => node.error(err, {}));
            }
        } catch(err) {
            node.error(err, {});
        }
    }

    const scope: any = {
        node: new NodeWrapper(node, nodeSend, () => {}, ''),
        RED,
        __global: global,
        require: requireModule,
        context: nodeContext,
        flow: nodeContext.flow,
        global: nodeContext.global,
        env: {
            get: (envVar: any) => RED.util.getSetting(node, envVar)
        },
        setTimeout: (handler: Function, delayMs?: number) => {
            const ref = setTimeout(() => {
                node.timeouts.delete(ref);
                withError(handler);
            }, delayMs);
            node.timeouts.add(ref);
            return ref;
        },
        clearTimeout: (ref: any) => {
            clearTimeout(ref);
            node.timeouts.delete(ref);
        },
        setInterval: (handler: Function, delayMs?: number) => {
            const ref = setInterval(() => {
                withError(handler);
            }, delayMs);
            node.intervals.add(ref);
            return ref;
        },
        clearInterval: (ref: any) => {
            clearInterval(ref);
            node.intervals.delete(ref);
        },
    };

    // The wrapper allows top-level `await`; its body runs once, before onStart.
    const moduleBody = `return (async () => {\n${output}\n})();`;
    const nodeModule: { exports: NodeHandlers } = { exports: {} };

    if (!useVm) {
        const names = [...Object.keys(scope), 'exports', 'module'];
        const values = [...Object.keys(scope).map(k => scope[k]), nodeModule.exports, nodeModule];
        await new Function(...names, moduleBody)(...values);
        const handlers = nodeModule.exports;
        comp.fun = async (msg, send, done) => handlers.onMessage?.(msg, new NodeWrapper(node, send, done, msg._msgid));
        comp.ini = async () => { await handlers.onStart?.(); };
        comp.fin = async () => { await handlers.onStop?.(); };
    }
    else {
        const vmCtx = vm.createContext({
            ...scope,
            console,
            Buffer,
            URL,
            URLSearchParams,
            fetch,
            exports: nodeModule.exports,
            module: nodeModule,
        });
        const vmOptions: vm.RunningScriptOptions = {
            timeout,
            displayErrors: true
        };
        await new vm.Script(`(function () { ${moduleBody} })()`).runInContext(vmCtx, vmOptions);
        const funScript = new vm.Script('module.exports.onMessage?.(_msg, _node)');
        const iniScript = new vm.Script('module.exports.onStart?.()');
        const finScript = new vm.Script('module.exports.onStop?.()');

        comp.fun = async (msg, send, done) => {
            vmCtx._msg = msg;
            vmCtx._node = new NodeWrapper(node, send, done, msg._msgid);
            return funScript.runInContext(vmCtx, vmOptions);
        };
        comp.ini = async () => { await iniScript.runInContext(vmCtx, vmOptions); };
        comp.fin = async () => { await finScript.runInContext(vmCtx, vmOptions); };
    }

    try {
        await comp.ini();
    }
    catch (error: any) {
        node.error('Error in function initialize: ' + (error.stack || error.message))
    }
}

/** Runs onStop of a compilation once it has started; one that failed or never finished has nothing to stop. */
async function finalizeCompilation(node: TsNode, comp: Compilation | undefined) {
    if (!comp) return;
    try {
        await comp.ready;
    } catch {
        return;
    }
    try {
        await comp.fin();
    } catch (error: any) {
        node.error('Error in function finalize: ' + (error?.stack || error?.message || error));
    }
}

async function getCompilation(node: TsNode, def: TypeScriptNodeDef, RED: any): Promise<Compilation|undefined> {
    try {
        const updated: number = def.updated || 0;

        if (node.comp?.updated !== updated) {
            // Set before anything is awaited, so closing the node or a second message finds this compilation.
            const previous = node.comp;
            const comp: Compilation = {
                updated,
                ready: Promise.resolve(),
                fun: () => { throw 'no fun' },
                ini: () => { throw 'no ini' },
                fin: () => { throw 'no fin' },
            };
            node.comp = comp;
            comp.ready = finalizeCompilation(node, previous).then(() => newCompilation(node, comp, def, RED));
        }

        const comp = node.comp;
        await comp.ready;
        return comp;
    } catch (error: any) {
        node.error('Compilation error: ' + (error.stack || error.message));
        return undefined;
    }
}

interface TsNode extends Node {
    RED: NodeAPI;
    comp: Compilation | undefined;
    timeouts: Set<any>;
    intervals: Set<any>;
    def: TypeScriptNodeDef;
    compilerOptions: Promise<ResolvedCompilerOptions>;
    compiler: Compiler;
    /** The node's module, converted first if the node still has the four-section form. */
    code: Promise<string>;
    _path: string;
    clearStatus: boolean;

    log(...args: any[]): void;
    warn(...args: any[]): void;
    error(...args: any[]): void;
    debug(...args: any[]): void;
    trace(...args: any[]): void;
    status(...args: any[]): void;
}

export = (RED: NodeAPI) => {
    const userDir = (RED.settings as any).userDir || process.cwd();
    const compiler = new Compiler(userDir, RED.log);
    const typeChecker = new DeployTypeChecker(userDir);
    const typeCheckService = new DeployTypeCheckCoordinator(
        (rev, targets, progress) => compiler.useWithRestart(c => typeChecker.check(c, rev, targets, progress)),
        RED.log,
    );
    registerTypeScriptAdminRoutes(RED, typeCheckService, compiler);
    const resolveTsconfig = (tsconfig: string | undefined) => compiler.useWithRestart(c => resolveCompilerOptions(c, tsconfig, userDir));
    RED.events.on('flows:started', (event: any) => {
        typeCheckService.schedule(event?.config?.rev);
    });

    const TypeScriptConfigNode = function(this: TypeScriptConfigNode, def: TypeScriptConfigNodeDef) {
        RED.nodes.createNode(this, def);
        this.persistentService = def.persistentService === true;

        const idleTimeoutSeconds = Number(def.idleTimeoutSeconds);
        compiler.registerSettings(this.id, {
            keepAlive: this.persistentService,
            idleTimeoutSeconds: def.idleTimeoutSeconds !== '' && idleTimeoutSeconds >= 0 ? idleTimeoutSeconds : DEFAULT_IDLE_TIMEOUT_SECONDS,
        });
        this.on('close', () => compiler.unregisterSettings(this.id));

        this.compilerOptions = resolveTsconfig(def.tsconfig).then(resolved => {
            for (const warning of resolved.warnings) this.warn(`tsconfig: ${warning}`);
            if (resolved.errors.length) throw new Error(`tsconfig has errors: ${resolved.errors.join('; ')}`);
            return resolved;
        }, error => { throw new Error(`tsconfig could not be checked: ${error?.message || error}`); });
        this.compilerOptions.catch(error => this.error(error?.message || error));
    };
    RED.nodes.registerType("typescript-config", TypeScriptConfigNode as any);

    const TypeScriptNode = function(this: TsNode, def: TypeScriptNodeDef) {
        RED.nodes.createNode(this, def);

        this.RED = RED;

        const configNode = def.tsconfig ? RED.nodes.getNode(def.tsconfig) as TypeScriptConfigNode | undefined : undefined;
        this.compilerOptions = configNode?.compilerOptions ?? resolveTsconfig(undefined);
        this.compilerOptions.catch(() => {});
        this.compiler = compiler;
        this.code = def.code
            ? Promise.resolve(def.code)
            : compiler.useWithRestart(c => convertLegacyNode(c, {
                libs: def.libs,
                declare: def.declare,
                initialize: def.initialize,
                func: def.func,
                finalize: def.finalize,
            }, userDir));
        this.code.catch(error => this.error(`Could not convert the node's code to a module: ${error?.message || error}`));
        const definition: Promise<NodeSourceDefinition> = this.code.then(code => ({
            id: def._alias || def.id,
            flowId: def._flow?.subflowDef?.id || def.z || '',
            code,
        }));
        definition.catch(() => {});
        typeCheckService.register(this.id, {
            definition,
            compilerOptions: this.compilerOptions,
            log: message => this.log(message),
            warn: message => this.warn(message),
        });

        // Precompile on node creation
        getCompilation(this, def, RED);

        this.timeouts = new Set<any>();
        this.intervals = new Set<any>();
        this.def = def;
        
        this.on('input', async (msg: any, send: any, done: (err?: any) => void) => {
            const comp = await getCompilation(this, def, RED);
            if (!comp) { done(); return; }
            
            let doneCalled = false;
            const safeDone = (err?: any) => {
                if (!doneCalled) { doneCalled = true; done(err); }
            };

            try {
                const outputs = await comp.fun(msg, send, safeDone);
                sendResults(send, msg._msgid, outputs);
                safeDone();
            } catch (error: any) {
                safeDone(error);
            }
        });
        
        // Clean up compilation on node close
        this.on('close', async () => {
            typeCheckService.unregister(this.id);
            await finalizeCompilation(this, this.comp);

            if ((this as any).clearStatus) this.status({});

            this.timeouts.forEach(clearTimeout);
            this.timeouts.clear();

            this.intervals.forEach(clearInterval);
            this.intervals.clear();

            delete this.comp;
        });
    };
    
    (RED.nodes.registerType as any)("typescript", TypeScriptNode, {
        dynamicModuleList: "libs",
        settings: {
            functionExternalModules: {
                value: true,
                exportable: true
            },
            functionTimeout: {
                value:0,
                exportable: true
            }
        }
    });
};
