import * as path from 'path';
import type { Program, Snapshot, Checker } from 'typescript/async';
import type { TypeScriptCompiler } from './compiler-process';
import { EMPTY_CONTEXT_SCOPE_KEY_TYPES, generateContextDeclarations, ContextTypeRegistry, ContextTypeRegistryEntry, ContextTypeRegistrySnapshot, ContextScope, InferredContextSet } from './context-types';
import { NODE_RED_ENV_DECLARATION_FILE_NAME, NODE_RED_ENV_DECLARATION_SOURCE, NODE_RED_SANDBOX_VALUE_DECLARATIONS } from './declarations';
import { CompilerOptionValues, ResolvedCompilerOptions } from './compiler-options';
import { virtualPath } from './compiler-interface';
import type { CallExpression, Expression, Identifier, Node, SourceFile } from 'typescript/ast';

export interface NodeSourceDefinition {
    id: string;
    flowId: string;
    /** The node's module: imports, declarations and the exported handlers. */
    code: string;
}

export interface TypeCheckTarget {
    /** Unique per running node; several subflow instances share one definition id. */
    instanceId: string;
    definition: NodeSourceDefinition;
    compilerOptions: ResolvedCompilerOptions;
}

/** Receives what a check finds while it runs, so progress is visible before a long batch ends. */
export interface TypeCheckProgressSink {
    info(message: string): void;
    nodeLog(instanceId: string, message: string): void;
    nodeWarn(instanceId: string, message: string): void;
    /** The node's problems as one text; empty when it has none. */
    nodeReport(instanceId: string, report: string): void;
}

/** The nodes that share compiler options, and so one program. */
interface TypeCheckGroup {
    options: CompilerOptionValues;
    targets: TypeCheckTarget[];
}

interface WrittenNodeSource {
    target: TypeCheckTarget;
    path: string;
    /** Checks the node's exports against `NodeRedFunctionModule`. */
    handlersPath: string;
    source: NodeVirtualSource;
}

interface WrittenSources {
    files: [string, string][];
    rootFilesOf: Map<TypeCheckGroup, string[]>;
    nodesOf: Map<TypeCheckGroup, WrittenNodeSource[]>;
}

/** Offsets into a text, `end` exclusive. */
interface TextSpan {
    start: number;
    end: number;
}

const CONTEXT_VALIDATION_FILE_NAME = '__context-types.mts';
const UNUSED_DECLARATION_CODES = [6133, 6196];

function nodeFileStem(nodeId: string): string {
    return nodeId.replace(/[^\w.-]/g, '_');
}

function handlersCheckSource(nodeFileStem: string): string {
    return `import * as handlers from "./${nodeFileStem}.mjs";\nhandlers satisfies NodeRedFunctionModule;\n`;
}

/** One node's code as a module the type checker can read, after the declarations generated for it. */
export class NodeVirtualSource {
    readonly text: string;
    readonly code: TextSpan;
    readonly contextDeclarations: TextSpan;

    constructor(definition: NodeSourceDefinition, contextDeclarations: string) {
        const prefix = 'export {};\n' + NODE_RED_SANDBOX_VALUE_DECLARATIONS;
        this.contextDeclarations = { start: prefix.length, end: prefix.length + contextDeclarations.length };
        this.code = { start: this.contextDeclarations.end, end: this.contextDeclarations.end + definition.code.length };
        this.text = prefix + contextDeclarations + definition.code + '\n';
    }

    /** Maps an offset in `text` to the user's own line/column, or undefined for generated code. */
    locate(offset: number): { line: number; column: number } | undefined {
        if (offset < this.code.start || offset > this.code.end) return undefined;
        const before = this.text.slice(this.code.start, offset);
        return {
            line: before.split('\n').length,
            column: before.length - before.lastIndexOf('\n'),
        };
    }
}

interface ChainedDiagnostic {
    code: number;
    text: string;
    messageChain?: ChainedDiagnostic[];
}

/** The diagnostic's text followed by its chained details, as `tsc` prints them on one line. */
function messageOf(diagnostic: ChainedDiagnostic): string {
    return [diagnostic.text, ...(diagnostic.messageChain || []).map(messageOf)].join(' ');
}

function formatProgramDiagnostic(diagnostic: ChainedDiagnostic): string {
    return `[tsconfig] TS${diagnostic.code}: ${messageOf(diagnostic)}`;
}

/** The top line only names the generated file, so the export at fault is in the chained details. */
function formatHandlersDiagnostic(diagnostic: ChainedDiagnostic): string {
    const details = (diagnostic.messageChain || []).map(messageOf).join(' ');
    return `[exports] TS${diagnostic.code}: The exports do not fit NodeRedFunctionModule${details ? `: ${details}` : ''}`;
}

function bundledTypeRoot(): string | undefined {
    try {
        return path.dirname(path.dirname(require.resolve('@types/node/package.json'))).replace(/\\/g, '/');
    } catch {
        return undefined;
    }
}

function contextValidationSource(entries: ContextTypeRegistryEntry[]): string {
    return 'export {};\n' + entries.map((entry, index) => `type __ctx${index} = ${entry.type};\n`).join('');
}

function megabytes(bytes: number): string {
    return (bytes / 1048576).toFixed(1);
}

/** Type-checks a set of typescript nodes and derives the context key types from their `set` calls. */
export class DeployTypeChecker {
    private readonly typeRoots: string[];

    constructor(private readonly userDir: string) {
        const root = path.resolve(userDir).replace(/\\/g, '/');
        const bundled = bundledTypeRoot();
        this.typeRoots = [`${root}/node_modules/@types`, ...(bundled ? [bundled] : [])];
    }

    async check(
        compiler: TypeScriptCompiler,
        rev: string | undefined,
        targets: TypeCheckTarget[],
        progress: TypeCheckProgressSink,
    ): Promise<ContextTypeRegistrySnapshot> {
        const startedAt = Date.now();
        const groups = this.groupTargets(targets);
        progress.info(`TypeScript type check: starting for ${targets.length} node(s) in ${groups.length} program(s)`);

        const registry = new ContextTypeRegistry();
        registry.rev = rev;
        const snapshots: Snapshot[] = [];
        try {
            const emptyDeclarations = generateContextDeclarations(EMPTY_CONTEXT_SCOPE_KEY_TYPES);
            const inferenceSources = this.writeSources(groups, () => emptyDeclarations);
            const loadStartedAt = Date.now();
            const inferenceSnapshot = await compiler.api.createSnapshot({
                fileSystem: compiler.fs.createFileSystemLayer(inferenceSources.files),
                createPrograms: groups.map(group => ({
                    rootFiles: inferenceSources.rootFilesOf.get(group)!,
                    compilerOptions: group.options,
                })),
            });
            snapshots.push(inferenceSnapshot);
            const programs: Program[] = [...(inferenceSnapshot.operation.createdPrograms || [])];
            const fileNames = await Promise.all(programs.map(program => program.getSourceFileNames()));
            progress.info(`TypeScript type check: loaded ${fileNames.map(names => names.length).join(' + ')} source file(s) in ${Date.now() - loadStartedAt}ms`);

            for (const [index, group] of groups.entries()) {
                const program = programs[index];
                const checker = program.getProject().checker;
                const specifierExtensionRestorer = new ModuleSpecifierExtensionRestorer(fileNames[index]);
                for (const { target, path: filePath, source } of inferenceSources.nodesOf.get(group)!) {
                    const inferenceStartedAt = Date.now();
                    const sourceFile = await program.getSourceFile(filePath);
                    if (!sourceFile) continue;
                    registry.replaceContributor(
                        target.definition.id,
                        target.definition.flowId,
                        await inferContextSets(compiler, checker, sourceFile, source, specifierExtensionRestorer),
                    );
                    progress.nodeLog(target.instanceId, `Inferred context types in ${Date.now() - inferenceStartedAt}ms`);
                }
            }

            const entries = registry.entries();
            const nonPortable = new Map<ContextTypeRegistryEntry, string>();
            const validationPath = virtualPath(this.userDir, CONTEXT_VALIDATION_FILE_NAME);
            const checkSources = this.writeSources(
                groups,
                definition => generateContextDeclarations(registry.keyTypesFor(definition.id, definition.flowId)),
                { [validationPath]: contextValidationSource(entries) },
            );
            const applyStartedAt = Date.now();
            const checkSnapshot = await inferenceSnapshot.update({
                fileSystem: compiler.fs.createFileSystemLayer(checkSources.files),
                reconfigurePrograms: groups.map((group, index) => ({
                    id: programs[index].getProject().id as any,
                    rootFiles: checkSources.rootFilesOf.get(group)!,
                    compilerOptions: group.options,
                })),
            });
            snapshots.push(checkSnapshot);
            progress.info(`TypeScript type check: applied the inferred context types in ${Date.now() - applyStartedAt}ms`);

            let nodeCount = 0;
            for (const [index, group] of groups.entries()) {
                const program = checkSnapshot.getProgram(programs[index].getProject().id);
                if (!program) throw new Error('The compiler lost a program between the two passes of the type check');
                const programProblems = [
                    ...await program.getProgramDiagnostics(),
                    ...await program.getGlobalDiagnostics(),
                ].map(formatProgramDiagnostic);

                for (const diagnostic of await program.getSemanticDiagnostics(validationPath)) {
                    if (UNUSED_DECLARATION_CODES.includes(diagnostic.code)) continue;
                    const entry = entries[(diagnostic.startPosition?.line ?? 0) - 1];
                    if (entry && !nonPortable.has(entry)) nonPortable.set(entry, diagnostic.text);
                }

                for (const { target, path: filePath, handlersPath, source } of checkSources.nodesOf.get(group)!) {
                    const checkStartedAt = Date.now();
                    const problems: string[] = [...programProblems];
                    const diagnostics = [
                        ...await program.getSyntacticDiagnostics(filePath),
                        ...await program.getSemanticDiagnostics(filePath),
                    ];
                    for (const diagnostic of diagnostics) {
                        const location = source.locate(diagnostic.pos);
                        if (!location) continue;
                        problems.push(`[Code ${location.line}:${location.column}] TS${diagnostic.code}: ${messageOf(diagnostic)}`);
                    }
                    for (const diagnostic of await program.getSemanticDiagnostics(handlersPath)) {
                        problems.push(formatHandlersDiagnostic(diagnostic));
                    }
                    progress.nodeReport(
                        target.instanceId,
                        problems.length ? `TypeScript type check found ${problems.length} problem(s):\n${problems.join('\n')}` : '',
                    );
                    progress.nodeLog(target.instanceId, `Type-checked in ${Date.now() - checkStartedAt}ms, ${problems.length} problem(s)`);
                    nodeCount++;
                }
            }

            for (const [entry, reason] of nonPortable) {
                registry.downgrade(entry);
                const scopeLabel = entry.scope === 'node' ? 'context' : entry.scope;
                const message = `The type stored under ${scopeLabel} key "${entry.key}" cannot be named outside this node, `
                    + `so other nodes read it as any (${reason})`;
                for (const target of targets) {
                    if (target.definition.id === entry.contributorId) progress.nodeWarn(target.instanceId, message);
                }
            }

            const memory = await compiler.residentMemory();
            progress.info(
                `TypeScript type check: finished ${nodeCount} node(s), ${groups.length} program(s), ${Date.now() - startedAt}ms`
                + (memory === undefined ? '' : `, compiler process peak memory ${megabytes(memory)}MB`),
            );
            return registry.toJSON();
        } finally {
            await Promise.all(snapshots.map(snapshot => snapshot.dispose().catch(() => {})));
        }
    }

    private groupTargets(targets: TypeCheckTarget[]): TypeCheckGroup[] {
        const groups = new Map<string, TypeCheckGroup>();
        for (const target of targets) {
            let group = groups.get(target.compilerOptions.key);
            if (!group) {
                group = { options: { typeRoots: this.typeRoots, ...target.compilerOptions.options }, targets: [] };
                groups.set(target.compilerOptions.key, group);
            }
            group.targets.push(target);
        }
        return [...groups.values()];
    }

    /** The in-memory files of one pass: the shared declarations, each node's module, and any extra files, per group. */
    private writeSources(
        groups: TypeCheckGroup[],
        contextDeclarationsOf: (definition: NodeSourceDefinition) => string,
        extraFiles: Record<string, string> = {},
    ): WrittenSources {
        const environmentPath = virtualPath(this.userDir, NODE_RED_ENV_DECLARATION_FILE_NAME);
        const files = new Map<string, string>([[environmentPath, NODE_RED_ENV_DECLARATION_SOURCE], ...Object.entries(extraFiles)]);
        const rootFilesOf = new Map<TypeCheckGroup, string[]>();
        const nodesOf = new Map<TypeCheckGroup, WrittenNodeSource[]>();
        for (const group of groups) {
            const nodes: WrittenNodeSource[] = [];
            for (const target of group.targets) {
                const stem = nodeFileStem(target.definition.id);
                const filePath = virtualPath(this.userDir, `${stem}.mts`);
                const handlersPath = virtualPath(this.userDir, `__handlers_${stem}.mts`);
                const source = new NodeVirtualSource(target.definition, contextDeclarationsOf(target.definition));
                files.set(filePath, source.text);
                files.set(handlersPath, handlersCheckSource(stem));
                nodes.push({ target, path: filePath, handlersPath, source });
            }
            // Subflow instances share a definition, and so a file.
            const nodePaths = [...new Set(nodes.flatMap(node => [node.path, node.handlersPath]))];
            rootFilesOf.set(group, [environmentPath, ...Object.keys(extraFiles), ...nodePaths]);
            nodesOf.set(group, nodes);
        }
        return { files: [...files], rootFilesOf, nodesOf };
    }
}

interface ContextSetCall {
    scope: ContextScope;
    root: Identifier;
    key: string;
    value: Expression;
}

/** Finds `context|flow|global.set('<literal>', value)` calls on the default store and prints the type of each value. */
export async function inferContextSets(
    compiler: TypeScriptCompiler,
    checker: Checker,
    sourceFile: SourceFile,
    source: NodeVirtualSource,
    specifierExtensionRestorer: ModuleSpecifierExtensionRestorer,
): Promise<InferredContextSet[]> {
    const { ast, typeFormatFlags } = compiler;
    const typeFormat = typeFormatFlags.TypeFormatFlags.NoTruncation | typeFormatFlags.TypeFormatFlags.UseFullyQualifiedType;

    const scopeOfReceiver = (receiver: Expression): { scope: ContextScope; root: Identifier } | undefined => {
        if (ast.isIdentifier(receiver)) {
            if (receiver.text === 'context') return { scope: 'node', root: receiver };
            if (receiver.text === 'flow') return { scope: 'flow', root: receiver };
            if (receiver.text === 'global') return { scope: 'global', root: receiver };
        } else if (
            ast.isPropertyAccessExpression(receiver)
            && ast.isIdentifier(receiver.expression)
            && receiver.expression.text === 'context'
        ) {
            if (receiver.name.text === 'flow') return { scope: 'flow', root: receiver.expression };
            if (receiver.name.text === 'global') return { scope: 'global', root: receiver.expression };
        }
        return undefined;
    };

    const calls: ContextSetCall[] = [];
    const visit = (node: Node) => {
        if (ast.isCallExpression(node)) {
            const call = node as CallExpression;
            const callee = call.expression;
            const key = call.arguments[0];
            if (
                ast.isPropertyAccessExpression(callee)
                && callee.name.text === 'set'
                && call.arguments.length === 2
                && (ast.isStringLiteral(key) || ast.isNoSubstitutionTemplateLiteral(key))
            ) {
                const receiver = scopeOfReceiver(callee.expression);
                if (receiver) calls.push({ ...receiver, key: key.text, value: call.arguments[1] });
            }
        }
        node.forEachChild(visit);
    };
    visit(sourceFile);
    if (!calls.length) return [];

    const isGeneratedContextValue = async (identifier: Identifier) => {
        const declarations = (await checker.getSymbolAtLocation(identifier))?.declarations || [];
        if (!declarations.length) return false;
        for (const handle of declarations) {
            const declaration = await handle.resolve();
            if (
                !declaration
                || declaration.getSourceFile() !== sourceFile
                || declaration.getStart(sourceFile) < source.contextDeclarations.start
                || declaration.end > source.contextDeclarations.end
            ) return false;
        }
        return true;
    };

    const result: InferredContextSet[] = [];
    for (const call of calls) {
        if (!await isGeneratedContextValue(call.root)) continue;
        const valueType = await checker.getBaseTypeOfLiteralType(await checker.getTypeAtLocation(call.value));
        const type = specifierExtensionRestorer.restore(await checker.typeToString(valueType, undefined, typeFormat));
        result.push({ scope: call.scope, key: call.key, type });
    }
    return result;
}

const RUNTIME_EXTENSION_OF: readonly [string, string][] = [
    ['.d.mts', '.mjs'],
    ['.d.cts', '.cjs'],
    ['.d.ts', '.js'],
    ['.mts', '.mjs'],
    ['.cts', '.cjs'],
    ['.tsx', '.js'],
    ['.ts', '.js'],
];

const IMPORT_TYPE_SPECIFIER_PATTERN = /import\("([^"]+)"\)/g;

/**
 * The checker prints types from other files as `import("<path without extension>")`,
 * which ES module resolution cannot follow; this puts back the runtime extension of the file the path came from.
 */
export class ModuleSpecifierExtensionRestorer {
    private readonly specifierOf = new Map<string, string>();

    constructor(sourceFileNames: Iterable<string>) {
        for (const fileName of sourceFileNames) {
            const match = RUNTIME_EXTENSION_OF.find(([extension]) => fileName.endsWith(extension));
            if (!match) continue;
            const [extension, runtimeExtension] = match;
            const withoutExtension = fileName.slice(0, -extension.length);
            if (!this.specifierOf.has(withoutExtension)) this.specifierOf.set(withoutExtension, withoutExtension + runtimeExtension);
        }
    }

    restore(typeText: string): string {
        return typeText.replace(IMPORT_TYPE_SPECIFIER_PATTERN, (whole, specifier: string) => {
            const restored = this.specifierOf.get(specifier);
            return restored ? `import(${JSON.stringify(restored)})` : whole;
        });
    }
}
