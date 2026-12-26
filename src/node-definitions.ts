import type { NodeDef } from 'node-red';

export const TYPESCRIPT_NODE_TYPE = 'typescript-m';
export const TYPESCRIPT_CONFIG_NODE_TYPE = 'typescript-config';

export interface TypeScriptNodeDef extends NodeDef {
    /** The node's module. */
    code: string;
    outputs: number;
    timeout?: number;
    useVm: boolean;
    updated?: number;
    /** The packages Node-RED installs before it starts the flows. */
    libs?: string[];
    tsconfig?: string;
    _alias?: string;
    _flow?: { subflowDef?: { id: string } };
}

export interface TypeScriptConfigNodeDef extends NodeDef {
    tsconfig?: string;
    persistentService?: boolean;
    idleTimeoutSeconds?: number | string;
}
