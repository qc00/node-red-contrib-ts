import * as path from 'path';
import type { TypeScriptCompiler } from './compiler-process';

export const NODE_MODULE_KIND_NODE_NEXT = 199;
export const MODULE_RESOLUTION_KIND_NODE_NEXT = 99;

/** Where the in-memory files given to the compiler appear to live: inside the user directory, so their imports resolve against its node_modules. */
export function virtualDirectory(userDir: string): string {
    return `${path.resolve(userDir).replace(/\\/g, '/')}/__node-red-contrib-ts__`;
}

export function virtualPath(userDir: string, fileName: string): string {
    return `${virtualDirectory(userDir)}/${fileName}`;
}

/** Offsets into a text, `end` exclusive. */
export interface TextSpan {
    start: number;
    end: number;
}

/** Compiler options in the compiler's own form: enum numbers, lib file names. */
export type CompilerOptionValues = Record<string, unknown>;

export interface ResolvedCompilerOptions {
    /** Options for the deploy-time check. */
    options: CompilerOptionValues;
    /** The effective `compilerOptions` in tsconfig.json form. */
    json: Record<string, unknown>;
    /** Problems that make the tsconfig unusable: a node using it does not compile. */
    errors: string[];
    /** Parts of the tsconfig this node ignores. */
    warnings: string[];
    /** Identifies nodes that can share one check program. */
    key: string;
    /** The options set in the tsconfig that change the JavaScript produced by transpiling. */
    emitOptions: CompilerOptionValues;
}

const HONOURED_TOP_LEVEL_KEYS = ['compilerOptions', '$schema'];

const EMIT_SHAPING_OPTIONS = [
    'outDir', 'outFile', 'rootDir', 'declaration', 'declarationDir', 'declarationMap',
    'emitDeclarationOnly', 'composite', 'incremental', 'tsBuildInfoFile',
];

const FORCED_CHECK_OPTIONS: CompilerOptionValues = {
    noEmit: true,
    noErrorTruncation: true,
};

const EMIT_RELEVANT_OPTIONS = [
    'target', 'useDefineForClassFields', 'experimentalDecorators', 'emitDecoratorMetadata',
    'removeComments', 'jsx', 'jsxFactory', 'jsxFragmentFactory', 'jsxImportSource',
];

/** "No inputs were found": expected, the node supplies the files itself. */
const NO_INPUT_DIAGNOSTIC_CODES = [18002, 18003];

export async function resolveCompilerOptions(
    compiler: TypeScriptCompiler,
    tsconfigText: string | undefined,
    basePath: string,
): Promise<ResolvedCompilerOptions> {
    const errors: string[] = [];
    const warnings: string[] = [];
    let userOptions: Record<string, unknown> = {};

    if (tsconfigText && tsconfigText.trim()) {
        let config: any;
        try {
            config = await compiler.readConfigText(tsconfigText);
        } catch (error: any) {
            errors.push(`tsconfig is not valid JSON: ${error?.message || error}`);
        }
        if (config !== undefined && (config === null || typeof config !== 'object' || Array.isArray(config))) {
            errors.push('tsconfig must be an object');
        } else if (config) {
            for (const key of Object.keys(config)) {
                if (!HONOURED_TOP_LEVEL_KEYS.includes(key)) {
                    warnings.push(`"${key}" is ignored: only "compilerOptions" is used`);
                }
            }
            if (config.compilerOptions && typeof config.compilerOptions === 'object') {
                userOptions = { ...config.compilerOptions };
            }
        }
    }

    for (const option of EMIT_SHAPING_OPTIONS) {
        if (option in userOptions) {
            warnings.push(`compilerOptions.${option} is ignored: the node controls its own output`);
            delete userOptions[option];
        }
    }

    const json: Record<string, unknown> = { ...DEFAULT_COMPILER_OPTIONS_JSON };
    if ('module' in userOptions && !('moduleResolution' in userOptions)) delete json.moduleResolution;
    Object.assign(json, userOptions);

    const converted = await compiler.api.parseJsonConfigFileContent({ compilerOptions: json, files: [] }, { configDirectory: basePath });
    for (const error of converted.errors) {
        if (!NO_INPUT_DIAGNOSTIC_CODES.includes(error.code)) errors.push(error.text);
    }
    const options = converted.options as CompilerOptionValues;

    const emitOptions: CompilerOptionValues = {};
    for (const name of EMIT_RELEVANT_OPTIONS) {
        if (name in userOptions && options[name] !== undefined) emitOptions[name] = options[name];
    }

    return {
        options: { ...options, ...FORCED_CHECK_OPTIONS },
        json,
        errors,
        warnings,
        key: JSON.stringify(json),
        emitOptions,
    };
}

/** `compilerOptions` applied underneath a node's tsconfig, in tsconfig.json form. */
export const DEFAULT_COMPILER_OPTIONS_JSON: Record<string, unknown> = {
    target: 'ES2022',
    module: 'NodeNext',
    moduleResolution: 'NodeNext',
    lib: ['ES2022'],
    types: ['node'],
    strict: false,
    allowJs: true,
    skipLibCheck: true,
    esModuleInterop: true,
    allowSyntheticDefaultImports: true,
};
