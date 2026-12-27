import { NODE_RED_HANDLER_SIGNATURES } from '../../src/shared/declarations';
import ts from 'typescript5';
import { ContextScopeKeyTypes, EMPTY_CONTEXT_SCOPE_KEY_TYPES, generateContextDeclarations } from '../../src/shared/context-var-typing';
import { NODE_RED_ENV_DECLARATION_SOURCE, NODE_RED_SANDBOX_VALUE_DECLARATIONS } from '../../src/shared/declarations';
import type { TypeCheckFixture } from './TypeCheckFixture';

export interface EditorProgramInput {
    userDir: string;
    /** The node's module, as in the Code tab. */
    code: string;
    keyTypes?: ContextScopeKeyTypes;
    tsconfig?: string;
}

/** Wraps statements as the body of `onMessage`, which starts on line 2 of the module. */
export function inOnMessage(body: string): string {
    return `${NODE_RED_HANDLER_SIGNATURES.onMessage} {\n${body}\n}\n`;
}

/**
 * Reproduces what the editor hands to Monaco: the node's module plus the generated declaration files,
 * checked by the TypeScript version Node-RED's Monaco bundles, with compiler options resolved by the runtime's compiler.
 * Imports resolve against the packages on disk, as the typings the editor loads from the runtime would.
 */
export class EditorProgramFixture {
    readonly bodyPath: string;
    readonly service: ts.LanguageService;
    private files = new Map<string, string>();

    static async create(packages: TypeCheckFixture, input: EditorProgramInput): Promise<EditorProgramFixture> {
        return new EditorProgramFixture(input, (await packages.resolveCompilerOptions(input.tsconfig)).options);
    }

    private constructor(input: EditorProgramInput, resolvedOptions: Record<string, unknown>) {
        const dir = input.userDir;
        this.bodyPath = `${dir}/ts-body.mts`;
        this.files.set(this.bodyPath, input.code);
        this.files.set(`${dir}/node-red-ts-env.d.ts`, `${NODE_RED_ENV_DECLARATION_SOURCE}\n${NODE_RED_SANDBOX_VALUE_DECLARATIONS}`);
        this.files.set(`${dir}/node-red-ts-context.d.ts`, generateContextDeclarations(input.keyTypes || EMPTY_CONTEXT_SCOPE_KEY_TYPES));

        const options: ts.CompilerOptions = {
            ...resolvedOptions,
            skipLibCheck: false,
            typeRoots: [require.resolve('@types/node/package.json').replace(/[\\/]node[\\/]package\.json$/, '')],
        };
        const files = this.files;
        this.service = ts.createLanguageService({
            getScriptFileNames: () => [...files.keys()],
            getScriptVersion: () => '1',
            getScriptSnapshot: path => {
                const text = files.get(path) ?? ts.sys.readFile(path);
                return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
            },
            getCurrentDirectory: () => dir,
            getCompilationSettings: () => options,
            getDefaultLibFileName: ts.getDefaultLibFilePath,
            fileExists: path => files.has(path) || ts.sys.fileExists(path),
            readFile: path => files.get(path) ?? ts.sys.readFile(path),
            directoryExists: path => [...files.keys()].some(file => file.startsWith(`${path}/`)) || ts.sys.directoryExists(path),
            getDirectories: ts.sys.getDirectories,
        });
    }

    diagnosticsOf(path: string): string[] {
        return [...this.service.getSyntacticDiagnostics(path), ...this.service.getSemanticDiagnostics(path)].map(diagnostic => {
            const { line, character } = diagnostic.file!.getLineAndCharacterOfPosition(diagnostic.start!);
            return `${line + 1}:${character + 1} TS${diagnostic.code}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}`;
        });
    }

    bodyDiagnostics(): string[] {
        return this.diagnosticsOf(this.bodyPath);
    }

    generatedFilePaths(): string[] {
        return [...this.files.keys()].filter(path => path !== this.bodyPath);
    }

    quickInfoAt(offset: number): string | undefined {
        const quickInfo = this.service.getQuickInfoAtPosition(this.bodyPath, offset);
        return quickInfo && ts.displayPartsToString(quickInfo.displayParts);
    }
}
