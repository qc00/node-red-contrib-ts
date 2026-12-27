import * as vm from 'vm';
import type { HandlerArguments, HandlerName } from '../shared/declarations';
import type { TypeScriptNode } from './typescript-node';

export type Msg = {
    [name: string]: any
}

export type SendFun = (msg: Msg|Msg[]) => void;
export type DoneFun = (err?: any) => void;

type NodeHandlers = { [name in HandlerName]?: (...args: any[]) => unknown };

/** The `node` that the code sees; it must not give access to the real node, which has the whole `RED`. */
export class NodeWrapper {
    readonly #node: TypeScriptNode;
    readonly #send: SendFun;
    readonly #done: DoneFun;
    /** The `_msgid` of everything sent; each `send` gets a new one if there is none. */
    readonly #msgid: string | undefined;

    constructor(node: TypeScriptNode, send: SendFun, done: DoneFun, msgid?: string) {
        this.#node = node;
        this.#send = send;
        this.#done = done;
        this.#msgid = msgid;
    }

    get id() { return this.#node.id; }
    get name() { return this.#node.name; }
    get path() { return this.#node._path; }
    get outputCount() { return this.#node.def.outputs; }

    log(...args: any[]) { return this.#node.log(...args); }
    warn(...args: any[]) { return this.#node.warn(...args); }
    error(...args: any[]) { return this.#node.error(...args); }
    debug(...args: any[]) { return this.#node.debug(...args); }
    trace(...args: any[]) { return this.#node.trace(...args); }
    status(...args: any[]) {
        this.#node.clearStatus = true;
        return this.#node.status(...args);
    }

    on(event: string, listener: (...args: any[]) => void) {
        if (event === "input") {
            throw new Error(this.#node.RED._("node-red:function.error.inputListener"));
        }
        // Node-RED calls listeners with the real node as `this`, and passes `done` to those that declare it, which `bind` keeps.
        (this.#node as any).on(event, listener.bind(this));
    }

    /** Takes and checks messages like `node.send` of the function node. */
    send(results: any, cloneFirstMessage = true) {
        if (results == null) return;
        const msgid = this.#msgid ?? this.#node.RED.util.generateId();
        let messageCount = 0;
        const messagesByOutput = (Array.isArray(results) ? results : [results]).map(output => {
            const messages: Msg[] = [];
            if (!output) return messages;
            for (let msg of Array.isArray(output) ? output : [output]) {
                if (msg == null) continue;
                if (typeof msg !== 'object' || Buffer.isBuffer(msg) || Array.isArray(msg)) {
                    const type = Buffer.isBuffer(msg) ? 'Buffer' : Array.isArray(msg) ? 'Array' : typeof msg;
                    this.#node.error(this.#node.RED._("node-red:function.error.non-message-returned", { type }));
                    continue;
                }
                if (cloneFirstMessage && messageCount === 0) msg = this.#node.RED.util.cloneMessage(msg);
                msg._msgid = msgid;
                messageCount++;
                messages.push(msg);
            }
            return messages;
        });
        if (messageCount > 0) this.#send(messagesByOutput);
    }

    done(err?: any) {
        this.#done(err);
    }

    toJSON() {
        return {
            id: this.id,
            name: this.name,
            path: this.path,
            outputCount: this.outputCount,
        }
    }
}

/** What one node's code runs in: the variables it can use, and a way to evaluate it. */
export abstract class Sandbox {
    private readonly timeouts = new Set<any>();
    private readonly intervals = new Set<any>();

    constructor(protected readonly node: TypeScriptNode) {}

    /** Runs the top level of a CommonJS module, whose exported handlers `callHandler` calls from then on. */
    abstract evaluate(output: string, requireModule: (specifier: string) => any): Promise<void>;

    /** Does nothing when the module does not export the handler. */
    abstract callHandler<N extends HandlerName>(name: N, ...args: HandlerArguments[N]): unknown;

    clearTimers() {
        this.timeouts.forEach(clearTimeout);
        this.timeouts.clear();

        this.intervals.forEach(clearInterval);
        this.intervals.clear();
    }

    protected createScope(requireModule: (specifier: string) => any, nodeModule: { exports: NodeHandlers }): Record<string, any> {
        const { node, timeouts, intervals } = this;
        const { RED } = node;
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

        return {
            node: new NodeWrapper(node, nodeSend, () => {}),
            RED: {
                util: {
                    ...RED.util,
                    getSetting: (_node: any, name: string) => RED.util.getSetting(node, name),
                },
            },
            __global: global,
            require: requireModule,
            exports: nodeModule.exports,
            module: nodeModule,
            context: nodeContext,
            flow: nodeContext.flow,
            global: nodeContext.global,
            env: {
                get: (envVar: any) => RED.util.getSetting(node, envVar)
            },
            setTimeout: (handler: Function, delayMs?: number) => {
                const ref = setTimeout(() => {
                    timeouts.delete(ref);
                    withError(handler);
                }, delayMs);
                timeouts.add(ref);
                return ref;
            },
            clearTimeout: (ref: any) => {
                clearTimeout(ref);
                timeouts.delete(ref);
            },
            setInterval: (handler: Function, delayMs?: number) => {
                const ref = setInterval(() => {
                    withError(handler);
                }, delayMs);
                intervals.add(ref);
                return ref;
            },
            clearInterval: (ref: any) => {
                clearInterval(ref);
                intervals.delete(ref);
            },
        };
    }
}

/** The wrapper allows top-level `await`. */
function moduleBodyOf(output: string): string {
    return `return (async () => {\n${output}\n})();`;
}

export class FunctionSandbox extends Sandbox {
    private handlers: NodeHandlers = {};

    async evaluate(output: string, requireModule: (specifier: string) => any) {
        const nodeModule: { exports: NodeHandlers } = { exports: {} };
        const scope = this.createScope(requireModule, nodeModule);
        await new Function(...Object.keys(scope), moduleBodyOf(output))(...Object.values(scope));
        this.handlers = nodeModule.exports;
    }

    callHandler<N extends HandlerName>(name: N, ...args: HandlerArguments[N]) {
        return this.handlers[name]?.(...args);
    }
}

const VM_HANDLER_SCRIPTS: Record<HandlerName, vm.Script> = {
    onStart: new vm.Script('module.exports.onStart?.(..._args)'),
    onMessage: new vm.Script('module.exports.onMessage?.(..._args)'),
    onStop: new vm.Script('module.exports.onStop?.(..._args)'),
};

export class VmSandbox extends Sandbox {
    private vmContext!: vm.Context;
    private readonly runOptions: vm.RunningScriptOptions;

    constructor(node: TypeScriptNode) {
        super(node);
        const timeoutSeconds = Number(node.def.timeout) || Number((node.RED.settings as any).globalFunctionTimeout) || 0;
        this.runOptions = {
            timeout: timeoutSeconds > 0 ? Math.round(timeoutSeconds * 1000) : undefined,
            displayErrors: true,
        };
    }

    async evaluate(output: string, requireModule: (specifier: string) => any) {
        this.vmContext = vm.createContext({
            ...this.createScope(requireModule, { exports: {} }),
            console,
            Buffer,
            URL,
            URLSearchParams,
            fetch,
        });
        await new vm.Script(`(function () { ${moduleBodyOf(output)} })()`).runInContext(this.vmContext, this.runOptions);
    }

    callHandler<N extends HandlerName>(name: N, ...args: HandlerArguments[N]) {
        this.vmContext._args = args;
        return VM_HANDLER_SCRIPTS[name].runInContext(this.vmContext, this.runOptions);
    }
}
