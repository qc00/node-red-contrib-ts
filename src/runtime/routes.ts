import { NodeAPI } from 'node-red';
import { DeployTypeCheckCoordinator } from './deploy-type-check-coordinator';
import { Compiler } from './compiler-interface';
import { resolveCompilerOptions } from './compiler-options';
import { collectCodeTypeFiles, readCodeImports } from './module-types';

export const ADMIN_ROUTE_PREFIX = '/typescript-node';

function text(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

/** Serves the editor what only the runtime can compute */
export function registerTypeScriptAdminRoutes(RED: NodeAPI, typeCheckService: DeployTypeCheckCoordinator, compiler: Compiler) {
    const canRead = RED.auth.needsPermission('typescript.read');
    const fail = (res: any) => (error: any) => res.status(500).json({ error: String(error?.message || error) });

    RED.httpAdmin.get(`${ADMIN_ROUTE_PREFIX}/context-types`, canRead, async (_req, res) => {
        await typeCheckService.whenIdle();
        res.json(typeCheckService.registry);
    });

    RED.httpAdmin.post(`${ADMIN_ROUTE_PREFIX}/module-imports`, canRead, (req, res) => {
        compiler.useFailingFast(c => readCodeImports(c, text(req.body?.code), compiler.userDir)).then(imports => res.json(imports), fail(res));
    });

    RED.httpAdmin.post(`${ADMIN_ROUTE_PREFIX}/module-types`, canRead, (req, res) => {
        compiler.useFailingFast(c => collectCodeTypeFiles(c, text(req.body?.code), compiler.userDir)).then(files => res.json(files), fail(res));
    });

    RED.httpAdmin.post(`${ADMIN_ROUTE_PREFIX}/compiler-options`, canRead, (req, res) => {
        compiler.useWithRestart(c => resolveCompilerOptions(c, text(req.body?.tsconfig), compiler.userDir)).then(resolved => res.json(resolved), fail(res));
    });
}
