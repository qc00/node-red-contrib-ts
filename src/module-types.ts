import * as path from 'path';
import type { TypeScriptCompiler } from './compiler';
import type { CompilerOptionValues } from './compiler-options';
import { builtinModules } from 'module';

export interface ModuleTypeFile {
    /** Relative to the Node-RED user directory, forward slashes. */
    path: string;
    content: string;
}

export interface NodeCodeImports {
    /** Specifiers the code needs at run time, in order; `import type` and `export type` are left out. */
    runtime: string[];
    /** Every module specifier the code imports or re-exports from. */
    all: string[];
}

export interface CodeModuleTypeFiles {
    imports: NodeCodeImports;
    /** Package imports the compiler found no declarations for; Node built-ins are never listed. */
    untyped: string[];
    /** The editor takes built-ins' declarations from Node-RED, and needs to know which references are built-ins too. */
    builtinModules: string[];
    files: ModuleTypeFile[];
    truncated: boolean;
}

const MAX_FILES = 400;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const TYPE_SOURCE_FILE_PATTERN = /\.[mc]?ts$/;
const NODE_MODULE_KIND_NODE_NEXT = 199;
const MODULE_RESOLUTION_KIND_NODE_NEXT = 99;
const VIRTUAL_DIRECTORY_NAME = '__node-red-contrib-ts__';
/** Cannot find module, no declaration file, and the variant suggesting another `moduleResolution`. */
const UNRESOLVED_MODULE_CODES = [2307, 7016, 2792];

/**
 * `types: []` and `noLib` keep Node's and the language's own declarations out: the editor has those already.
 * Symlinked packages keep the node_modules/<name> path the editor resolves against.
 */
const RESOLUTION_OPTIONS: CompilerOptionValues = {
    module: NODE_MODULE_KIND_NODE_NEXT,
    moduleResolution: MODULE_RESOLUTION_KIND_NODE_NEXT,
    types: [],
    noLib: true,
    noEmit: true,
    skipLibCheck: true,
    allowJs: false,
    preserveSymlinks: true,
};

function virtualPath(userDir: string, fileName: string): string {
    return `${path.resolve(userDir).replace(/\\/g, '/')}/${VIRTUAL_DIRECTORY_NAME}/${fileName}`;
}

interface ImportSpecifierNode {
    specifier: string;
    typeOnly: boolean;
    pos: number;
    end: number;
}

/** Extract the `import ...` (or re-exporting) statements from the code */
function importSpecifierNodes(compiler: TypeScriptCompiler, statements: readonly any[]): ImportSpecifierNode[] {
    const { ast } = compiler;
    const result: ImportSpecifierNode[] = [];
    for (const statement of statements) {
        let typeOnly: boolean;
        if (ast.isImportDeclaration(statement)) typeOnly = statement.importClause?.phaseModifier === ast.SyntaxKind.TypeKeyword;
        else if (ast.isExportDeclaration(statement) && statement.moduleSpecifier) typeOnly = statement.isTypeOnly;
        else continue;
        const moduleSpecifier = statement.moduleSpecifier;
        if (!moduleSpecifier || !ast.isStringLiteral(moduleSpecifier)) continue;
        result.push({ specifier: moduleSpecifier.text, typeOnly, pos: moduleSpecifier.pos, end: moduleSpecifier.end });
    }
    return result;
}

function importsOf(nodes: ImportSpecifierNode[]): NodeCodeImports {
    return {
        runtime: [...new Set(nodes.filter(node => !node.typeOnly).map(node => node.specifier))],
        all: [...new Set(nodes.map(node => node.specifier))],
    };
}

/** Reads the module specifiers of a node's code from TypeScript's syntax tree. */
export async function readCodeImports(compiler: TypeScriptCompiler, code: string, userDir: string): Promise<NodeCodeImports> {
    const retained = await compiler.api.createSourceFile(virtualPath(userDir, '__imports.mts'), code);
    try {
        return importsOf(importSpecifierNodes(compiler, retained.sourceFile.statements));
    } finally {
        await retained.dispose();
    }
}

/** Collects the declaration or TypeScript source files (and their package.json files) of everything a node's code imports. */
export async function collectCodeTypeFiles(compiler: TypeScriptCompiler, code: string, userDir: string): Promise<CodeModuleTypeFiles> {
    const root = path.resolve(userDir).replace(/\\/g, '/');
    const servedRoot = `${root}/node_modules/`;
    const nodeTypesRoot = `${servedRoot}@types/node/`;
    const importerPath = virtualPath(userDir, '__code.mts');

    const snapshot = await compiler.api.createSnapshot({
        fileSystem: compiler.fs.createFileSystemLayer([[importerPath, code]]),
        createPrograms: [{ rootFiles: [importerPath], compilerOptions: RESOLUTION_OPTIONS }],
    });
    try {
        const program = snapshot.operation.createdPrograms[0];
        const importer = await program.getSourceFile(importerPath);
        const specifierNodes = importer ? importSpecifierNodes(compiler, importer.statements) : [];
        const untyped = new Set<string>();
        for (const diagnostic of await program.getSemanticDiagnostics(importerPath)) {
            if (!UNRESOLVED_MODULE_CODES.includes(diagnostic.code)) continue;
            const node = specifierNodes.find(candidate => diagnostic.pos >= candidate.pos && diagnostic.pos <= candidate.end);
            if (node && !isBuiltinModule(node.specifier)) untyped.add(node.specifier);
        }

        const files = new Map<string, string>();
        let totalBytes = 0;
        let truncated = false;
        const add = (filePath: string, content: string | undefined) => {
            if (content === undefined || files.has(filePath)) return;
            if (files.size >= MAX_FILES || totalBytes + content.length > MAX_TOTAL_BYTES) {
                truncated = true;
                return;
            }
            files.set(filePath, content);
            totalBytes += content.length;
        };

        const { readFile } = await import('fs/promises');
        const readIfPresent = (filePath: string) => readFile(filePath, 'utf8').catch(() => undefined);

        for (const fileName of await program.getSourceFileNames()) {
            const filePath = String(fileName).replace(/\\/g, '/');
            if (!filePath.startsWith(servedRoot) || filePath.startsWith(nodeTypesRoot) || !TYPE_SOURCE_FILE_PATTERN.test(filePath)) continue;
            add(filePath, (await program.getSourceFile(filePath))?.text);

            let directory = path.posix.dirname(filePath);
            while (directory.startsWith(servedRoot)) {
                const candidate = `${directory}/package.json`;
                if (files.has(candidate)) break;
                const content = await readIfPresent(candidate);
                if (content !== undefined) {
                    add(candidate, content);
                    break;
                }
                directory = path.posix.dirname(directory);
            }
        }

        return {
            imports: importsOf(specifierNodes),
            untyped: [...untyped],
            builtinModules: [...builtinModules],
            files: [...files].map(([filePath, content]) => ({ path: filePath.slice(root.length + 1), content })),
            truncated,
        };
    } finally {
        await snapshot.dispose();
    }
}

export function isBuiltinModule(moduleName: string): boolean {
    return builtinModules.includes(moduleName.replace(/^node:/, ''));
}
