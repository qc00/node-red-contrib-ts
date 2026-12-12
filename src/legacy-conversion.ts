import * as path from 'path';
import type { TypeScriptCompiler } from './compiler';
import type { CompilerOptionValues } from './compiler-options';
import { NODE_RED_HANDLER_SIGNATURES, ModuleLib } from './declarations';

/** The fields a typescript node had before its code became one module. */
export interface LegacyNodeSections {
    libs?: ModuleLib[];
    declare?: string;
    initialize?: string;
    func?: string;
    finalize?: string;
}

const IDENTIFIER_PATTERN = /^[A-Za-z_$][\w$]*$/;
const PROPERTY_DOES_NOT_EXIST_CODE = 2339;
const NODE_MODULE_KIND_NODE_NEXT = 199;
const MODULE_RESOLUTION_KIND_NODE_NEXT = 99;

const PROBE_OPTIONS: CompilerOptionValues = {
    module: NODE_MODULE_KIND_NODE_NEXT,
    moduleResolution: MODULE_RESOLUTION_KIND_NODE_NEXT,
    types: [],
    noLib: true,
    noEmit: true,
    skipLibCheck: true,
    preserveSymlinks: true,
    // An untyped package is then `any` instead of an error, and gets a default import like a CommonJS package.
    strict: false,
};

function virtualPath(userDir: string, fileName: string): string {
    return `${path.resolve(userDir).replace(/\\/g, '/')}/__node-red-contrib-ts__/${fileName}`;
}

export function hasLegacySections(legacy: LegacyNodeSections): boolean {
    return Boolean(legacy.func || legacy.initialize || legacy.finalize || legacy.declare || legacy.libs?.length);
}

/**
 * Which libs have a `default` export, asked of the compiler with one `ns.default` access per lib.
 * The old runtime injected `module.default || module`; a default import gives the same value for those, a namespace import for the rest.
 */
async function libsWithDefaultExport(compiler: TypeScriptCompiler, libs: ModuleLib[], userDir: string): Promise<boolean[]> {
    if (!libs.length) return [];
    const probePath = virtualPath(userDir, '__convert.mts');
    const probe = libs.map((lib, index) => `import * as __lib${index} from ${JSON.stringify(lib.module)};\n__lib${index}.default;\n`).join('');
    const snapshot = await compiler.api.createSnapshot({
        fileSystem: compiler.fs.createFileSystemLayer([[probePath, probe]]),
        createPrograms: [{ rootFiles: [probePath], compilerOptions: PROBE_OPTIONS }],
    });
    try {
        const program = snapshot.operation.createdPrograms[0];
        const hasDefault = libs.map(() => true);
        for (const diagnostic of await program.getSemanticDiagnostics(probePath)) {
            const line = diagnostic.startPosition?.line;
            if (line === undefined) continue;
            const index = Math.floor(line / 2);
            // An import the compiler cannot resolve, or a module without `default`.
            if (line % 2 === 0 || diagnostic.code === PROPERTY_DOES_NOT_EXIST_CODE) hasDefault[index] = false;
        }
        return hasDefault;
    } finally {
        await snapshot.dispose();
    }
}

const BODY_INDENT = '    ';

interface TextSpan {
    start: number;
    end: number;
}

/** Spans of string and template literal text, whose lines must stay as they are. */
function literalTextSpans(compiler: TypeScriptCompiler, sourceFile: any): TextSpan[] {
    const { ast } = compiler;
    const spans: TextSpan[] = [];
    const visit = (node: any): void => {
        if (ast.isStringLiteral(node) || ast.isNoSubstitutionTemplateLiteral(node)
            || ast.isTemplateHead(node) || ast.isTemplateMiddle(node) || ast.isTemplateTail(node)) {
            spans.push({ start: node.getStart(sourceFile), end: node.end });
        }
        node.forEachChild(visit);
    };
    sourceFile.forEachChild(visit);
    return spans;
}

/** Indents each non-empty line that starts inside a handler body, leaving the text of multi-line literals unchanged. */
async function indentBodies(compiler: TypeScriptCompiler, text: string, bodies: TextSpan[], userDir: string): Promise<string> {
    const retained = await compiler.api.createSourceFile(virtualPath(userDir, '__converted.mts'), text);
    let literals: TextSpan[];
    try {
        literals = literalTextSpans(compiler, retained.sourceFile);
    } finally {
        await retained.dispose();
    }
    const indented = (lineStart: number) => bodies.some(body => lineStart >= body.start && lineStart < body.end)
        && text[lineStart] !== '\n'
        && !literals.some(literal => lineStart > literal.start && lineStart < literal.end);
    let result = '';
    let lineStart = 0;
    for (const line of text.split('\n')) {
        result += (indented(lineStart) ? BODY_INDENT : '') + line + '\n';
        lineStart += line.length + 1;
    }
    return result.slice(0, -1);
}

/** Builds the module form of a node from its old Modules, Type Declarations, On Start, On Message and On Stop. */
export async function convertLegacyNode(compiler: TypeScriptCompiler, legacy: LegacyNodeSections, userDir: string): Promise<string> {
    const libs = (legacy.libs || []).filter(lib => lib?.module && IDENTIFIER_PATTERN.test(lib.var || ''));
    const hasDefault = await libsWithDefaultExport(compiler, libs, userDir);
    const imports = libs.map((lib, index) => hasDefault[index]
        ? `import ${lib.var} from ${JSON.stringify(lib.module)};`
        : `import * as ${lib.var} from ${JSON.stringify(lib.module)};`);

    const parts: string[] = [];
    if (imports.length) parts.push(imports.join('\n'));
    if (legacy.declare?.trim()) parts.push(legacy.declare);
    const sections: [keyof typeof NODE_RED_HANDLER_SIGNATURES, string | undefined][] = [
        ['onStart', legacy.initialize], ['onMessage', legacy.func], ['onStop', legacy.finalize],
    ];
    const bodies: TextSpan[] = [];
    let length = parts.reduce((total, part) => total + part.length + 2, 0);
    for (const [handler, section] of sections) {
        if (!section?.trim()) continue;
        const header = `${NODE_RED_HANDLER_SIGNATURES[handler]} {\n`;
        const body = section.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '');
        bodies.push({ start: length + header.length, end: length + header.length + body.length });
        parts.push(`${header}${body}\n}`);
        length += parts[parts.length - 1].length + 2;
    }
    if (!parts.length) return '';
    return await indentBodies(compiler, parts.join('\n\n'), bodies, userDir) + '\n';
}
