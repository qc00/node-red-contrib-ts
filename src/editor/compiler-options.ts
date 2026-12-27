import { monacoTypeScriptApi, monacoVersionCompatProp, describeMissingMonacoTypeScriptApi } from './monaco';
import { LatestAdminRequestSender, postJson } from './admin-requests';
import { TYPESCRIPT_CONFIG_NODE_TYPE, type TypeScriptConfigNodeDef } from '../shared/node-definitions';


export interface CompilerOptionsResponse {
    /** In the compiler's own form (enum numbers, lib file names). */
    options: Monaco.languages.typescript.CompilerOptions;
    json: Record<string, unknown>;
    errors: string[];
    warnings: string[];
}

/** Asks the runtime to parse tsconfig text, so the editor and the deploy-time check interpret it identically. */
export function requestCompilerOptions(tsconfigText: string | undefined): JQuery.jqXHR<CompilerOptionsResponse> {
    return postJson<CompilerOptionsResponse>('typescript-node/compiler-options', { tsconfig: tsconfigText || '' });
}

const monacoCompilerOptionsRequests = new LatestAdminRequestSender();

function applyCompilerOptionsToMonaco(response: CompilerOptionsResponse) {
    // Type roots are directories on the runtime's disk; the editor gets Node's types from Node-RED instead.
    const { types, typeRoots, ...options } = response.options;
    // `allowNonTsExtensions` is Monaco's own default; without it the worker rejects models whose URI has no .ts extension.
    // Monaco's worker reads any other extension, `.mts` and `.d.mts` included, as JavaScript when `allowJs` is set; 
    // the editor never loads JavaScript files.
    monacoTypeScriptApi().typescriptDefaults.setCompilerOptions({ ...options, allowNonTsExtensions: true, allowJs: false });
}

function selectedTsconfigText(): string | undefined {
    const configNode: Pick<TypeScriptConfigNodeDef, 'id' | 'tsconfig'> | null = RED.nodes.node($("#node-input-tsconfig").val() as string);
    return configNode?.tsconfig;
}

export function applyNodeCompilerOptions() {
    if (!monacoVersionCompatProp('typescript')) {
        console.warn(`[TS] No type checking in the editor: ${describeMissingMonacoTypeScriptApi()}`);
        return;
    }
    monacoCompilerOptionsRequests.send(() => requestCompilerOptions(selectedTsconfigText()))
        .then(applyCompilerOptionsToMonaco,
        error => console.warn("[TS] Failed to apply compiler options:", error));
}

/** tsconfig files allow comments and trailing commas; Monaco's JSON checking is global, so the returned function puts it back. */
function allowJsonComments(): () => void {
    const jsonDefaults = monacoVersionCompatProp('json')?.jsonDefaults;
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

export function registerTypeScriptConfigNode() {
RED.nodes.registerType(TYPESCRIPT_CONFIG_NODE_TYPE, {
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
        const warningsRequests = new LatestAdminRequestSender();
        node.stopWarnings = () => { clearTimeout(warningsTimer); warningsRequests.abort(); };
        const showWarnings = () => {
            if (!node.tsconfigEditor) return;
            warningsRequests.send(() => requestCompilerOptions(node.tsconfigEditor.getValue())).then(response => {
                const list = $("#node-config-tsconfig-warnings").empty();
                const problems = [...response.errors.map(error => `Error: ${error}`), ...response.warnings];
                for (const problem of problems) {
                    $("<li/>").text(problem).appendTo(list);
                }
                list.toggle(problems.length > 0);
            }, error => console.warn("[TS] Failed to validate tsconfig:", error));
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
