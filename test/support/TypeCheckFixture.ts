import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DeployTypeCheckCoordinator, TypeCheckNodeRegistration } from '../../src/runtime/deploy-type-check-coordinator';
import { Compiler } from '../../src/runtime/compiler-interface';
import { resolveCompilerOptions } from '../../src/runtime/compiler-options';
import { DeployTypeChecker, NodeSourceDefinition } from '../../src/runtime/deploy-type-checker';

const PACKAGES: Record<string, string> = {
    'node_modules/esmlib/package.json': '{"name":"esmlib","type":"module","exports":{".":{"types":"./index.d.mts","default":"./index.mjs"}}}',
    'node_modules/esmlib/index.d.mts': [
        'export interface Opts { a: number }',
        'export default class Client { constructor(o: Opts); go(): string }',
        'export const helper: (o: Opts) => void;',
    ].join('\n'),
    'node_modules/nodef/package.json': '{"name":"nodef","type":"module","exports":{".":{"types":"./index.d.mts","default":"./index.mjs"}}}',
    'node_modules/nodef/index.d.mts': 'export interface Cfg { b: string }\nexport function make(c: Cfg): number;',
    'node_modules/cjslib/package.json': '{"name":"cjslib","main":"index.js","types":"index.d.ts"}',
    'node_modules/cjslib/index.d.ts': [
        'declare function cjslib(input: string): cjslib.Result;',
        'declare namespace cjslib { interface Result { ok: boolean } function parse(s: string): Result; }',
        'export = cjslib;',
    ].join('\n'),
    'node_modules/@types/typedonly/package.json': '{"name":"@types/typedonly","types":"index.d.ts"}',
    'node_modules/@types/typedonly/index.d.ts': 'import { Extra } from "./extra";\nexport declare function run(e: Extra): void;',
    'node_modules/@types/typedonly/extra.d.ts': 'export interface Extra { n: number }',
    'node_modules/@scope/srclib/package.json': '{"name":"@scope/srclib","version":"1.0.0"}',
    'node_modules/@scope/srclib/metrics.mts': 'import { Unit } from "./shared.mjs";\nexport function measure(u: Unit): number { return u.scale; }',
    'node_modules/@scope/srclib/metrics.mjs': 'export function measure(u) { return u.scale; }',
    'node_modules/@scope/srclib/shared.mts': 'export interface Unit { scale: number }',
    'node_modules/@scope/srclib/shared.mjs': 'export {};',
    'node_modules/typedonly/package.json': '{"name":"typedonly","main":"index.js"}',
    'node_modules/typedonly/index.js': 'exports.run = () => {};',
    // A local package outside node_modules, linked in as `@local/rxnr`, with subpath exports.
    'rxnr/package.json': '{"name":"@local/rxnr","exports":{"./*":{"types":"./dist/*.d.ts","default":"./dist/*"}}}',
    'rxnr/dist/Metric.d.ts': 'export declare class Metric<T> { val?: T; latestSince(since: number): T | undefined }',
    'rxnr/dist/Metric.js': 'exports.Metric = class Metric {};',
};

export class TypeCheckFixture {
    readonly userDir = realpathSync(mkdtempSync(join(tmpdir(), 'nr-ts-test-')));
    readonly warnings = new Map<string, string[]>();
    readonly log: string[] = [];
    readonly service: DeployTypeCheckCoordinator;
    readonly compiler: Compiler;

    constructor() {
        for (const [relativePath, content] of Object.entries(PACKAGES)) {
            const filePath = join(this.userDir, relativePath);
            mkdirSync(dirname(filePath), { recursive: true });
            writeFileSync(filePath, content);
        }
        mkdirSync(join(this.userDir, 'node_modules/@local'), { recursive: true });
        symlinkSync('../../rxnr', join(this.userDir, 'node_modules/@local/rxnr'));
        const logger = { info: (message: string) => { this.log.push(message); }, warn: (message: string) => { this.log.push(message); } };
        this.compiler = new Compiler(this.userDir, logger);
        const typeChecker = new DeployTypeChecker(this.userDir);
        this.service = new DeployTypeCheckCoordinator(
            (rev, targets, progress) => this.compiler.useWithRestart(c => typeChecker.check(c, rev, targets, progress)),
            { info: message => this.log.push(message), warn: message => this.log.push(message) },
        );
    }

    addNode(definition: Partial<NodeSourceDefinition> & { id: string }, tsconfig?: string): TypeCheckNodeRegistration {
        const target: TypeCheckNodeRegistration = {
            definition: { flowId: 'flow1', code: '', ...definition },
            compilerOptions: this.resolveCompilerOptions(tsconfig),
            log: () => {},
            warn: message => {
                const list = this.warnings.get(definition.id) || [];
                list.push(message);
                this.warnings.set(definition.id, list);
            },
        };
        this.service.register(definition.id, target);
        return target;
    }

    async check(rev = 'rev1') {
        this.warnings.clear();
        await this.service.schedule(rev);
    }

    resolveCompilerOptions(tsconfig: string | undefined) {
        return this.compiler.useWithRestart(c => resolveCompilerOptions(c, tsconfig, this.userDir));
    }

    warningsOf(nodeId: string): string {
        return (this.warnings.get(nodeId) || []).join('\n');
    }

    async dispose() {
        await this.compiler.shutdown();
        rmSync(this.userDir, { recursive: true, force: true });
    }
}

export const STRICT = '{ "compilerOptions": { "strict": true } }';
