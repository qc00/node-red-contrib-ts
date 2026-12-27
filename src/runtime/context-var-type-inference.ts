import type { Checker } from 'typescript/async';
import type { CallExpression, Expression, Identifier, Node, SourceFile } from 'typescript/ast';
import type { TypeScriptCompiler } from './compiler-process';
import type { ContextScope, InferredContextSet } from '../shared/context-var-typing';

/** Offsets into a text, `end` exclusive. */
export interface TextSpan {
    start: number;
    end: number;
}

interface ContextSetCall {
    scope: ContextScope;
    root: Identifier;
    key: string;
    value: Expression;
}

/**
 * Finds `context|flow|global.set('<literal>', value)` calls on the default store and prints the type of each value.
 * Only counts variables declared in `generatedDeclarations`: the code may have its own `flow` or `global`.
 */
export async function inferContextSets(
    compiler: TypeScriptCompiler,
    checker: Checker,
    sourceFile: SourceFile,
    generatedDeclarations: TextSpan,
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
                || declaration.getStart(sourceFile) < generatedDeclarations.start
                || declaration.end > generatedDeclarations.end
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
