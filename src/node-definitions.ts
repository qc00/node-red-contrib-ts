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

/**
 * `T` with untyped members that its published types lack; `undefined` if `T` can be.
 * Stops compiling once an update of the types adds one of them.
 */
export type WithMissing<T, K extends string> = [K & keyof NonNullable<T>] extends [never]
    ? (NonNullable<T> & { [P in K]: any }) | Extract<T, undefined>
    : `'${K & keyof NonNullable<T> & string}' is typed now: remove WithMissing`;
