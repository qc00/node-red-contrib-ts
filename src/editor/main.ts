import { registerTypeScriptConfigNode } from './compiler-options';
import { contextTypeStore } from './context-var-typing';
import { moduleTypeLoader } from './module-types';
import { registerTypeScriptNode } from './typescript-node';

RED.events.on("flows:loaded", () => contextTypeStore.refresh());
RED.events.on("deploy", () => {
    contextTypeStore.refresh();
    moduleTypeLoader.forgetUntyped();
});
RED.events.on("runtime-state", function (event) {
    if (event.error === "missing-modules") {
        event.modules.forEach(function (m) {
            console.error("[TS] Missing module:", m.module, "-", m.error);
        });
    }
});
if (RED.nodes.version && RED.nodes.version()) contextTypeStore.refresh();

registerTypeScriptConfigNode();
registerTypeScriptNode();
