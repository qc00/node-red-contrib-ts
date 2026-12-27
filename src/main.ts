import type { NodeAPI } from 'node-red';
import { Compiler } from './runtime/compiler-interface';
import { DeployTypeCheckCoordinator } from './runtime/deploy-type-check-coordinator';
import { DeployTypeChecker } from './runtime/deploy-type-checker';
import { registerTypeScriptAdminRoutes } from './runtime/routes';
import { registerTypeScriptConfigNode } from './runtime/typescript-config-node';
import { registerTypeScriptNode } from './runtime/typescript-node';

export = (RED: NodeAPI) => {
    const userDir = (RED.settings as any).userDir || process.cwd();
    const compiler = new Compiler(userDir, RED.log);
    const typeChecker = new DeployTypeChecker(userDir);
    const typeCheckCoordinator = new DeployTypeCheckCoordinator(
        (rev, targets, progress) => compiler.useWithRestart(c => typeChecker.check(c, rev, targets, progress)),
        RED.log,
    );
    RED.events.on('flows:started', (event: any) => {
        typeCheckCoordinator.schedule(event?.config?.rev);
    });

    registerTypeScriptAdminRoutes(RED, typeCheckCoordinator, compiler);
    registerTypeScriptConfigNode(RED, compiler);
    registerTypeScriptNode(RED, compiler, typeCheckCoordinator);
};
