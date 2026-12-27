import type { Node, NodeAPI } from 'node-red';
import { CodeRunner } from './code-runner';
import type { Compiler } from './compiler-interface';
import type { ResolvedCompilerOptions } from './compiler-options';
import type { DeployTypeCheckCoordinator } from './deploy-type-check-coordinator';
import { compilerOptionsOf } from './typescript-config-node';
import { TYPESCRIPT_NODE_TYPE, TypeScriptNodeDef } from '../shared/node-definitions';

export interface TypeScriptNode extends Node {
    RED: NodeAPI;
    def: TypeScriptNodeDef;
    compilerOptions: Promise<ResolvedCompilerOptions>;
    _path: string;
    clearStatus: boolean;

    log(...args: any[]): void;
    warn(...args: any[]): void;
    error(...args: any[]): void;
    debug(...args: any[]): void;
    trace(...args: any[]): void;
    status(...args: any[]): void;
}

export function registerTypeScriptNode(RED: NodeAPI, compiler: Compiler, typeCheckCoordinator: DeployTypeCheckCoordinator) {
    const TypeScriptNode = function(this: TypeScriptNode, def: TypeScriptNodeDef) {
        RED.nodes.createNode(this, def);

        this.RED = RED;
        this.def = def;
        this.compilerOptions = compilerOptionsOf(RED, compiler, def.tsconfig);
        this.compilerOptions.catch(() => {});
        typeCheckCoordinator.register(this.id, {
            definition: { id: def._alias || def.id, flowId: def._flow?.subflowDef?.id || def.z || '', code: def.code },
            compilerOptions: this.compilerOptions,
            log: message => this.log(message),
            warn: message => this.warn(message),
        });

        const codeRunner = new CodeRunner(this, compiler);
        codeRunner.start();

        this.on('input', (msg: any, send: any, done: (err?: any) => void) => codeRunner.handleMessage(msg, send, done));

        this.on('close', async (removed: boolean, done: () => void) => {
            try {
                typeCheckCoordinator.unregister(this.id);
                await codeRunner.stop(removed);
                if (this.clearStatus) this.status({});
            } finally {
                done();
            }
        });
    };

    RED.nodes.registerType(TYPESCRIPT_NODE_TYPE, TypeScriptNode, {
        dynamicModuleList: "libs",
    } as any);
}
