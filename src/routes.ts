import { NodeAPI } from 'node-red';
import { DeployTypeCheckCoordinator } from './deploy-scheduler';
import { CompilerRuntime } from './compiler';

export const ADMIN_ROUTE_PREFIX = '/typescript-node';

const text = (value: unknown) => typeof value === 'string' ? value : '';

/** Serves the editor what only the runtime can compute: context key types, the code's imports, module typings, parsed tsconfig and converted code. */
export function registerTypeScriptAdminRoutes(RED: NodeAPI, typeCheckService: DeployTypeCheckCoordinator, typeScriptCompiler: CompilerRuntime) {
    const canRead = RED.auth.needsPermission('typescript.read');
    const fail = (res: any) => (error: any) => res.status(500).json({ error: String(error?.message || error) });

    RED.httpAdmin.get(`${ADMIN_ROUTE_PREFIX}/context-types`, canRead, async (_req, res) => {
        await typeCheckService.whenIdle();
        res.json(typeCheckService.registry);
    });

    RED.httpAdmin.post(`${ADMIN_ROUTE_PREFIX}/module-imports`, canRead, (req, res) => {
        typeScriptCompiler.readImports(text(req.body?.code)).then(imports => res.json(imports), fail(res));
    });

    RED.httpAdmin.post(`${ADMIN_ROUTE_PREFIX}/module-types`, canRead, (req, res) => {
        typeScriptCompiler.collectCodeTypes(text(req.body?.code)).then(files => res.json(files), fail(res));
    });

    RED.httpAdmin.post(`${ADMIN_ROUTE_PREFIX}/convert`, canRead, (req, res) => {
        const body = req.body || {};
        typeScriptCompiler.convertLegacy({
            libs: Array.isArray(body.libs) ? body.libs : [],
            declare: text(body.declare),
            initialize: text(body.initialize),
            func: text(body.func),
            finalize: text(body.finalize),
        }).then(code => res.json({ code }), fail(res));
    });

    RED.httpAdmin.post(`${ADMIN_ROUTE_PREFIX}/compiler-options`, canRead, (req, res) => {
        typeScriptCompiler.resolveCompilerOptions(text(req.body?.tsconfig)).then(resolved => res.json(resolved), fail(res));
    });
}
