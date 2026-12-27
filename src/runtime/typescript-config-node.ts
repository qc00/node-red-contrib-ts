import type { Node, NodeAPI } from 'node-red';
import { Compiler, DEFAULT_IDLE_TIMEOUT_SECONDS } from './compiler-interface';
import { ResolvedCompilerOptions, resolveCompilerOptions } from './compiler-options';
import { TYPESCRIPT_CONFIG_NODE_TYPE, TypeScriptConfigNodeDef } from '../shared/node-definitions';

interface TypeScriptConfigNode extends Node {
    /** Rejected when the tsconfig has errors: a node using it does not compile. */
    compilerOptions: Promise<ResolvedCompilerOptions>;
    persistentService: boolean;
}

function resolveTsconfig(compiler: Compiler, tsconfig: string | undefined): Promise<ResolvedCompilerOptions> {
    return compiler.useWithRestart(c => resolveCompilerOptions(c, tsconfig, compiler.userDir));
}

/** The options of the typescript-config node with this id, or the default ones. */
export function compilerOptionsOf(RED: NodeAPI, compiler: Compiler, configNodeId: string | undefined): Promise<ResolvedCompilerOptions> {
    const configNode = configNodeId ? RED.nodes.getNode(configNodeId) as TypeScriptConfigNode | undefined : undefined;
    return configNode?.compilerOptions ?? resolveTsconfig(compiler, undefined);
}

export function registerTypeScriptConfigNode(RED: NodeAPI, compiler: Compiler) {
    const TypeScriptConfigNode = function(this: TypeScriptConfigNode, def: TypeScriptConfigNodeDef) {
        RED.nodes.createNode(this, def);
        this.persistentService = def.persistentService === true;

        const idleTimeoutSeconds = Number(def.idleTimeoutSeconds);
        compiler.registerSettings(this.id, {
            keepAlive: this.persistentService,
            idleTimeoutSeconds: def.idleTimeoutSeconds !== '' && idleTimeoutSeconds >= 0 ? idleTimeoutSeconds : DEFAULT_IDLE_TIMEOUT_SECONDS,
        });
        this.on('close', () => compiler.unregisterSettings(this.id));

        this.compilerOptions = resolveTsconfig(compiler, def.tsconfig).then(resolved => {
            for (const warning of resolved.warnings) {
                this.warn(`tsconfig: ${warning}`);
            }
            if (resolved.errors.length) throw new Error(`tsconfig has errors: ${resolved.errors.join('; ')}`);
            return resolved;
        }, error => { throw new Error(`tsconfig could not be checked: ${error?.message || error}`); });
        this.compilerOptions.catch(error => this.error(error?.message || error));
    };
    RED.nodes.registerType(TYPESCRIPT_CONFIG_NODE_TYPE, TypeScriptConfigNode as any);
}
