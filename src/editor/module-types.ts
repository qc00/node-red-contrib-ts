import type { CodeModuleTypeFiles, NodeCodeImports } from '../module-types';
import { monacoTypeScriptApi, monacoTypeScriptApiIfAvailable, removeExtraLibsWhere } from './monaco';
import { postJson } from './admin-requests';


const UNTYPED_MODULE_LIB_PREFIX = 'file:///node-red-ts-libs/untyped/';
const BUILTIN_REFERENCE_PATTERN = /(?:from\s+|import\(\s*)["'](?:node:)?([a-z_/]+)["']/g;
const MAX_BUILTIN_DECLARATION_FILES = 60;

/** Asks the runtime to turn a node's old Modules, Type Declarations and On Start/Message/Stop fields into one module. */
export function requestLegacyConversion(legacy: Record<string, unknown>): JQuery.jqXHR<{ code: string }> {
    return postJson<{ code: string }>('typescript-node/convert', legacy);
}

/** The module specifiers a node's code imports, read by the runtime's compiler. */
export function requestCodeImports(code: string): JQuery.jqXHR<NodeCodeImports> {
    return postJson<NodeCodeImports>('typescript-node/module-imports', { code });
}

/** The typings of the packages a node's code imports, read by the runtime's compiler. */
export function requestModuleTypes(code: string): JQuery.jqXHR<CodeModuleTypeFiles> {
    return postJson<CodeModuleTypeFiles>('typescript-node/module-types', { code });
}

/** Registers the typings of what a node's code imports with Monaco: Node built-ins from Node-RED, packages from the runtime. */
export class EditorModuleTypeLoader {
    private builtinFilesRequested = new Set<string>();
    private builtinModules = new Set<string>();

    register(result: CodeModuleTypeFiles) {
        for (const name of result.builtinModules) this.builtinModules.add(name);
        const tsDefaults = monacoTypeScriptApi().typescriptDefaults;
        const current = tsDefaults.getExtraLibs();
        for (const file of result.files) {
            const filePath = `file:///${file.path}`;
            if (current[filePath]?.content !== file.content) tsDefaults.addExtraLib(file.content, filePath);
        }
        for (const specifier of result.imports.all) {
            const builtin = specifier.replace(/^node:/, '');
            if (this.builtinModules.has(builtin)) this.loadBuiltin(builtin);
        }
        for (const specifier of result.untyped) this.declareUntyped(specifier);
    }

    /** Modules may have been installed by a deploy; the next load declares the ones still without typings again. */
    forgetUntyped() {
        if (monacoTypeScriptApiIfAvailable()) removeExtraLibsWhere(filePath => filePath.startsWith(UNTYPED_MODULE_LIB_PREFIX));
    }

    private declareUntyped(moduleName: string) {
        const filePath = `${UNTYPED_MODULE_LIB_PREFIX}${encodeURIComponent(moduleName)}.d.ts`;
        const tsDefaults = monacoTypeScriptApi().typescriptDefaults;
        if (!tsDefaults.getExtraLibs()[filePath]) tsDefaults.addExtraLib(`declare module ${JSON.stringify(moduleName)};\n`, filePath);
    }

    /** Loads a Node built-in's declarations from Node-RED's bundled types, following its references to other built-ins. */
    private loadBuiltin(name: string) {
        if (this.builtinFilesRequested.has(name) || this.builtinFilesRequested.size >= MAX_BUILTIN_DECLARATION_FILES) return;
        this.builtinFilesRequested.add(name);
        $.get({ url: `types/node/${name}.d.ts`, dataType: 'text' }).done((content: string) => {
            monacoTypeScriptApi().typescriptDefaults.addExtraLib(content, `file://types/node/${name}/index.d.ts`);
            for (const reference of content.matchAll(BUILTIN_REFERENCE_PATTERN)) {
                if (this.builtinModules.has(reference[1])) this.loadBuiltin(reference[1]);
            }
        }).fail(() => {
            // Node-RED does not bundle declarations for every built-in; the module then stays untyped.
        });
    }
}

export const moduleTypeLoader = new EditorModuleTypeLoader();
