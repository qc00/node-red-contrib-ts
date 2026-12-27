import { resolve as resolvePath } from 'node:path';
import type { API } from 'typescript/async';

/** A running native TypeScript compiler process and the modules of the `typescript` package that talk to it. */
export interface TypeScriptCompiler {
    readonly api: API;
    readonly typeFormatFlags: Pick<typeof import('typescript/async'), 'TypeFormatFlags'>;
    readonly fs: typeof import('typescript/fs');
    readonly ast: typeof import('typescript/ast');
    /** Aborted when the compiler process has exited, for whatever reason. */
    readonly exitSignal: AbortSignal;
    /** Parses tsconfig text with TypeScript's native JSONC parser. */
    readConfigText(text: string): Promise<unknown>;
    /** Resident memory of the compiler process in bytes, where the platform makes it readable. */
    residentMemory(): Promise<number | undefined>;
    /** Settles once the process has exited. */
    close(): Promise<void>;
}

export const CLOSE_TIMEOUT_MS = 2000;

interface CompilerChildProcess {
    pid?: number;
    exitCode: number | null;
    signalCode: string | null;
    once(event: 'exit', listener: () => void): void;
    kill(signal: 'SIGKILL'): boolean;
}

function hasExited(child: CompilerChildProcess): boolean {
    return child.exitCode !== null || child.signalCode !== null;
}

/** The `typescript` package is ESM-only and this bundle is CommonJS, hence the dynamic imports. */
export async function startTypeScriptCompiler(currentDirectory: string): Promise<TypeScriptCompiler> {
    const [apiModule, fs, ast] = await Promise.all([
        import('typescript/async'),
        import('typescript/fs'),
        import('typescript/ast'),
    ]);
    const configTexts = new Map<string, string>();
    let nextConfig = 0;
    const os: typeof fs.serverFS.useOS = fs.serverFS.useOS;
    const api = new apiModule.API({ cwd: currentDirectory, fs: {
        directoryExists: os, fileExists: os, getAccessibleEntries: os,
        realpath: os, stat: os, writeFile: os, removeFile: os,
        readFile: file => configTexts.get(file.replace(/\\/g, '/')) ?? os,
    } });
    const childProcess = (): CompilerChildProcess | undefined => (api as any).client?.process;
    const exit = new AbortController();

    const compiler: TypeScriptCompiler = {
        api,
        typeFormatFlags: apiModule,
        fs,
        ast,
        exitSignal: exit.signal,
        readConfigText: async text => {
            const file = resolvePath(currentDirectory, `.__node_red_ts_config_${++nextConfig}.json`).replace(/\\/g, '/');
            configTexts.set(file, text);
            try {
                const result = await api.readConfigFile(file);
                if (result.error) throw new Error(result.error.text);
                return result.config;
            } finally { configTexts.delete(file); }
        },
        residentMemory: async () => {
            const pid = childProcess()?.pid;
            if (!pid || process.platform !== 'linux') return undefined;
            try {
                const { readFile } = await import('fs/promises');
                const status = await readFile(`/proc/${pid}/status`, 'utf8');
                const kilobytes = /^VmHWM:\s+(\d+) kB/m.exec(status)?.[1];
                return kilobytes ? Number(kilobytes) * 1024 : undefined;
            } catch {
                return undefined;
            }
        },
        close: async () => {
            // Read first, because `api.close()` drops its reference to the process without waiting for it to exit.
            const child = childProcess();
            const exited = !child || hasExited(child) ? Promise.resolve() : new Promise<void>(resolve => child.once('exit', resolve));
            // A process that is shutting down on its own stops answering, including the request to close.
            await Promise.race([api.close().catch(() => {}).then(() => exited), new Promise(resolve => setTimeout(resolve, CLOSE_TIMEOUT_MS).unref())]);
            if (!child || hasExited(child)) return;
            child.kill('SIGKILL');
            await exited;
        },
    };

    try {
        // Forces the process to start now, so a failure to start surfaces here.
        await api.parseJsonConfigFileContent({ files: [] }, { configDirectory: currentDirectory });
    } catch (error) {
        await compiler.close();
        throw error;
    }
    const child = childProcess();
    if (child && hasExited(child)) exit.abort();
    else child?.once('exit', () => exit.abort());
    return compiler;
}
