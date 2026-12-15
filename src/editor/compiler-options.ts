import { monacoTypeScriptApi, monacoTypeScriptApiIfAvailable, describeMissingMonacoTypeScriptApi } from './monaco';
import { NOTHING_TO_ABORT as INITIALLY_NOTHING_TO_ABORT, SUPERSEDED_ABORT_STATUS as SUPERSEDED_ABORT_STATUS, postJson } from './admin-requests';


export interface CompilerOptionsResponse {
    /** In the compiler's own form (enum numbers, lib file names). */
    options: Record<string, unknown>;
    json: Record<string, unknown>;
    errors: string[];
    warnings: string[];
}

/** Asks the runtime to parse tsconfig text, so the editor and the deploy-time check interpret it identically. */
export function requestCompilerOptions(tsconfigText: string | undefined, supersededRequest?: JQuery.jqXHR): JQuery.jqXHR<CompilerOptionsResponse> {
    return postJson<CompilerOptionsResponse>('typescript-node/compiler-options', { tsconfig: tsconfigText || '' }, supersededRequest);
}

let latestMonacoCompilerOptionsRequest: JQuery.jqXHR<CompilerOptionsResponse> = INITIALLY_NOTHING_TO_ABORT;

export async function applyCompilerOptionsToMonaco(tsconfigText: string | undefined) {
    latestMonacoCompilerOptionsRequest = requestCompilerOptions(tsconfigText, latestMonacoCompilerOptionsRequest);
    const response = await latestMonacoCompilerOptionsRequest;
    // Type roots are directories on the runtime's disk; the editor gets Node's types from Node-RED instead.
    const { types, typeRoots, ...options } = response.options;
    // `allowNonTsExtensions` is Monaco's own default; without it the worker rejects models whose URI has no .ts extension.
    // Monaco's worker reads any other extension, `.mts` and `.d.mts` included, as JavaScript when `allowJs` is set; 
    // the editor never loads JavaScript files.
    monacoTypeScriptApi().typescriptDefaults.setCompilerOptions({ ...options, allowNonTsExtensions: true, allowJs: false });
}

declare const RED: any;
declare const window: any;

function selectedTsconfigText(): string | undefined {
    const configNode = RED.nodes.node($("#node-input-tsconfig").val());
    return configNode ? configNode.tsconfig : undefined;
}

export function applyNodeCompilerOptions() {
    if (!monacoTypeScriptApiIfAvailable()) {
        console.warn(`[TS] No type checking in the editor: ${describeMissingMonacoTypeScriptApi()}`);
        return;
    }
    applyCompilerOptionsToMonaco(selectedTsconfigText()).catch(error => {
        if (error?.statusText === SUPERSEDED_ABORT_STATUS) return;
        console.warn("[TS] Failed to apply compiler options:", error);
    });
}

/** tsconfig files allow comments and trailing commas; Monaco's JSON checking is global, so the returned function puts it back. */
function allowJsonComments(): () => void {
    const jsonDefaults = window.monaco?.json?.jsonDefaults || window.monaco?.languages?.json?.jsonDefaults;
    if (!jsonDefaults) return () => {};
    const previous = jsonDefaults.diagnosticsOptions;
    jsonDefaults.setDiagnosticsOptions({ ...previous, allowComments: true, trailingCommas: "ignore" });
    return () => jsonDefaults.setDiagnosticsOptions(previous);
}

const DEFAULT_TSCONFIG_TEXT = `{
    "compilerOptions": {
        "strict": true
    }
}
`;

export function registerCompilerConfigNode() {
RED.nodes.registerType("typescript-config", {
    category: "config",
    defaults: {
        name: { value: "" },
        tsconfig: { value: DEFAULT_TSCONFIG_TEXT },
        persistentService: { value: false },
        idleTimeoutSeconds: { value: 30, validate: function (value: any) { return value === "" || Number(value) >= 0; } },
    },
    label: function (this: any) {
        return this.name || "tsconfig";
    },
    oneditprepare: function (this: any) {
        const node = this;
        node.restoreJsonDiagnostics = allowJsonComments();
        node.tsconfigEditor = RED.editor.createEditor({
            id: "node-config-input-tsconfig-editor",
            mode: "ace/mode/json",
            value: node.tsconfig || "",
        });

        let warningsTimer: any;
        let latestWarningsRequest: JQuery.jqXHR<CompilerOptionsResponse> = INITIALLY_NOTHING_TO_ABORT;
        node.stopWarnings = () => { clearTimeout(warningsTimer); latestWarningsRequest.abort(SUPERSEDED_ABORT_STATUS); };
        const showWarnings = () => {
            if (!node.tsconfigEditor) return;
            latestWarningsRequest = requestCompilerOptions(node.tsconfigEditor.getValue(), latestWarningsRequest);
            latestWarningsRequest.then(response => {
                const list = $("#node-config-tsconfig-warnings").empty();
                const problems = [...response.errors.map(error => `Error: ${error}`), ...response.warnings];
                for (const problem of problems) {
                    $("<li/>").text(problem).appendTo(list);
                }
                list.toggle(problems.length > 0);
            }).catch((error: JQuery.jqXHR) => {
                if (error.statusText !== SUPERSEDED_ABORT_STATUS) console.warn("[TS] Failed to validate tsconfig:", error);
            });
        };
        node.tsconfigEditor.getSession().on("change", () => {
            clearTimeout(warningsTimer);
            warningsTimer = setTimeout(showWarnings, 500);
        });
        showWarnings();
    },
    oneditsave: function (this: any) {
        $("#node-config-input-tsconfig").val(this.tsconfigEditor.getValue());
        this.stopWarnings();
        this.tsconfigEditor.destroy();
        delete this.tsconfigEditor;
        this.restoreJsonDiagnostics();
    },
    oneditcancel: function (this: any) {
        this.stopWarnings();
        this.tsconfigEditor.destroy();
        delete this.tsconfigEditor;
        this.restoreJsonDiagnostics();
    },
    oneditresize: function (this: any, size: any) {
        const editorElement = $("#node-config-input-tsconfig-editor");
        let height = size.height;
        editorElement.closest("form").children(":visible").not(".node-text-editor-row").each(function (this: any) {
            height -= $(this).outerHeight(true) || 0;
        });
        editorElement.css("height", Math.max(150, height - 40) + "px");
        if (this.tsconfigEditor) this.tsconfigEditor.resize();
    },
});

}
