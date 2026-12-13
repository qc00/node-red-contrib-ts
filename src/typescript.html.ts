import { moduleTypeLoader, requestCodeImports, requestLegacyConversion } from './editor/module-types';
import { requestFailureReason } from './editor/admin-requests';
import { NODE_RED_HANDLER_SIGNATURES } from './declarations';
import { applyNodeCompilerOptions, registerCompilerConfigNode } from './editor/compiler-options';
import { configMonaco } from './editor/setup';
import { contextTypeStore, scheduleContextInference, cancelContextInference } from './editor/context-types';
import { CodeImportAnalysisTracker, ImportAnalysisPreSaveAction } from './editor/import-analysis';
import { EditDialogFooterStatusSource, EditDialogFooterStatusView, EditDialogPreSaveActionRunner } from './editor/edit-dialog';


declare const RED: any;
declare const window: typeof globalThis & {
    monaco: any;
    currentNodeInstance: any;
};


RED.events.on("flows:loaded", () => contextTypeStore.refresh());
RED.events.on("deploy", () => {
    contextTypeStore.refresh();
    moduleTypeLoader.forgetUntyped();
    window.currentNodeInstance?.importsTracker?.forgetImportSet();
});
if (RED.nodes.version && RED.nodes.version()) contextTypeStore.refresh();

function tr(key: string, params?: Record<string, string | number>) {
    var result = RED._("node-red:" + key);
    if (params) {
        for (var k in params) {
            result = result.replace("{" + k + "}", params[k]);
        }
    }
    return result;
}

function getLabel(this: any) {
    if (this.name) return this.name;

    let script = this.code || this.func || "";
    for (
        const [key, label] of Object.entries({
            "fetch(": "🌐 Fetch",
            "fs.": "📁 File",
            "crypto.": "🔐 Crypto",
            "setTimeout": "⏰ Timer",
            "setInterval": "🔄 Loop",
            "process.": "⚙️ Process",
            "JSON.": "📄 JSON",
            "Buffer": "🔢 Buffer",
        })
    ) {
        if (script.includes(key)) return label;
    }

    // Extract keywords, limit to 20 chars
    const e = {
        const: 1,
        let: 1,
        var: 1,
        msg: 1,
        payload: 1,
        as: 1,
        any: 1,
        string: 1,
        number: 1,
        return: 1,
        null: 1,
    };
    let s = "";
    const ws = script.toLowerCase().match(/\w\w+/g) || [];
    for (let w of ws) {
        if (!e[w]) {
            e[w] = 1;
            const n = s ? s + " " + w : w;
            if (n.length <= 20) s = n;
            else break;
        }
    }
    if (s) return s;

    return "typescript";
}

function onTsEditorReady(editor: any) {
    if (editor.type !== "monaco") {
        console.warn("[TS] configTsEditor editor type is not Monaco:", editor.type);
        return;
    }
    try {
        configMonaco(editor);
    } catch (error) {
        console.error("[TS] configTsEditor Monaco configuration error:", error);
    }
}

function configTsEditor(options: any) {
    return {
        ...options,
        mode: "ace/mode/typescript",
        language: "typescript",
        globals: {
            node: true,
            context: true,
            RED: true,
            flow: true,
            global: true,
            env: true,
            console: true,
            Buffer: true,
            process: true,
            fetch: true,
            setTimeout: true,
            clearTimeout: true,
            setInterval: true,
            clearInterval: true,
        },
        onready: onTsEditorReady,
    };
}

function setEditor(editor: any) {
    if (editor.type === "monaco") {
        // Fallback to setTimeout since onready callback isn't being triggered
        setTimeout(() => {
            onTsEditorReady(editor);
        }, 100);
    } else {
        console.warn("[TS] setEditor unknown editor type:", editor.type);
    }
}

RED.events.on("runtime-state", function (event) {
    if (event.error === "missing-modules") {
        event.modules.forEach(function (m) {
            console.error("[TS] Missing module:", m.module, "-", m.error);
        });
    }
});

var installAllowList = ["*"];
var installDenyList = [];

var settingsAllowList = RED.settings.get("externalModules.modules.allowList");
var settingsDenyList = RED.settings.get("externalModules.modules.denyList");
if (settingsAllowList || settingsDenyList) {
    installAllowList = settingsAllowList;
    installDenyList = settingsDenyList;
}
installAllowList = RED.utils.parseModuleList(installAllowList);
installDenyList = RED.utils.parseModuleList(installDenyList);

/** The expanded editor is created by Node-RED inside its own tray, so it is found among Monaco's editors once it exists. */
function configExpandedTsEditors() {
    const editors = window.monaco?.editor?.getEditors?.() || [];
    for (const editor of editors) {
        const model = editor.getModel();
        if (model && model.getLanguageId() === "typescript" && !model.uri.path.endsWith(".mts")) {
            configMonaco(editor);
        }
    }
}

/** `libs` lists what Node-RED installs on deploy, so it follows the code's runtime imports. */
function libsOf(imports: { runtime: string[] }) {
    return imports.runtime.map(module => ({ var: "", module }));
}

const TYPINGS_FOOTER_STATUS = "typings" as EditDialogFooterStatusSource;

function prepareImportsOfDialog(node: any) {
    const tray = $("#node-input-code-editor").closest(".red-ui-tray");
    const footerStatus = new EditDialogFooterStatusView(tray);
    const tracker = new CodeImportAnalysisTracker(requestCodeImports, (_imports, code) => {
        moduleTypeLoader.load(code).then(() => footerStatus.clear(TYPINGS_FOOTER_STATUS), error => {
            console.warn("[TS] Loading the typings of the node's imports failed:", error);
            footerStatus.show(TYPINGS_FOOTER_STATUS, `Could not load the typings of the imports (${requestFailureReason(error)}).`);
        });
    });
    const importAnalysis = new ImportAnalysisPreSaveAction(tracker, () => node.codeReady && node.editor ? node.editor.getValue() : undefined, footerStatus);
    node.importsTracker = tracker;
    node.importAnalysisPreSaveAction = importAnalysis;
    node.preSaveActionRunner = new EditDialogPreSaveActionRunner(tray, [importAnalysis]);
}

function disposeImportsOfDialog(node: any) {
    node.importsTracker?.dispose();
    node.preSaveActionRunner?.dispose();
    delete node.importsTracker;
    delete node.importAnalysisPreSaveAction;
    delete node.preSaveActionRunner;
}

function analyseInBackground(node: any, code: string) {
    node.importsTracker?.analyse(code).catch((error: any) => console.warn("[TS] Reading the node's imports failed:", error));
}

const CONVERTING_TEXT = "// Converting this node's code to a module...\n";
const LEGACY_FUNC_DEFAULT = "\nreturn msg;";
const NEW_NODE_CODE = `// Type onStart, onMessage or onStop and pick the suggestion to add a handler with its signature.

${NODE_RED_HANDLER_SIGNATURES.onMessage} {
    return msg;
}
`;

registerCompilerConfigNode();

RED.nodes.registerType("typescript", {
    color: "#61adff",
    category: "function",
    paletteLabel: "typescript",
    defaults: {
        name: { value: "_DEFAULT_" },
        code: { value: "" },
        func: { value: LEGACY_FUNC_DEFAULT },
        outputs: { value: 1 },
        timeout: { value: RED.settings.functionTimeout || 0 },
        useVm: { value: false },
        updated: { value: 0 },
        declare: { value: "" },
        tsconfig: { value: "", type: "typescript-config", required: false },
        noerr: {
            value: 0,
            required: true,
            validate: function (v: any, opt: any) {
                if (!v) {
                    return true;
                }
                return tr("function.error.invalid-js");
            },
        },
        initialize: { value: "" },
        finalize: { value: "" },
        libs: {
            value: [],
            validate: function (v: any, opt: any) {
                for (const m of v || []) {
                    if (!RED.utils.checkModuleAllowed(m.module, null, installAllowList, installDenyList)) {
                        return tr("function.error.moduleNotAllowed", { module: m.module });
                    }
                }
                return true;
            },
        },
    },
    inputs: 1,
    outputs: 1,
    icon: "typescript.svg",
    label: getLabel,
    labelStyle: function (this: any) {
        return this.name ? "node_label_italic" : "";
    },
    oneditprepare: function (this: any) {
        var that = this;
        window.currentNodeInstance = this;

        var tabs = RED.tabs.create({
            id: "func-tabs",
            onchange: function (tab: any) {
                $("#func-tabs-content").children().hide();
                $("#" + tab.id).show();
                if ($("#" + tab.id).find(".monaco-editor").length && that.editor) {
                    if (that.editor.type === "monaco") {
                        try {
                            configMonaco(that.editor);
                        } catch (error) {
                            console.warn("[TS] Failed to refresh Monaco TypeScript on tab change:", error);
                        }
                    }
                    RED.tray.resize();
                    that.editor.focus();
                }
            },
        });
        tabs.addTab({
            id: "func-tab-config",
            iconClass: "fa fa-cog",
            label: tr("function.label.setup"),
        });
        tabs.addTab({
            id: "func-tab-body",
            label: "Code",
        });
        tabs.activateTab("func-tab-body");

        ($("#node-input-outputs") as any).spinner({
            min: 0,
            max: 500,
            change: function (this: any, _event: any, _ui: any) {
                var value = parseInt(this.value);
                value = isNaN(value) ? 1 : value;
                value = Math.max(
                    value,
                    parseInt($(this).attr("aria-valuemin") || "0"),
                );
                value = Math.min(
                    value,
                    parseInt($(this).attr("aria-valuemax") || "500"),
                );
                if (value !== this.value) {
                    ($(this) as any).spinner("value", value);
                }
            },
        });

        // 4294967 is max in node.js timeout.
        ($("#node-input-timeout") as any).spinner({
            min: 0,
            max: 4294967,
            change: function (this: any, event: any, ui: any) {
                var value = this.value;
                if (value == "") {
                    value = 0;
                } else {
                    value = parseInt(value);
                }
                value = isNaN(value) ? 1 : value;
                value = Math.max(
                    value,
                    parseInt($(this).attr("aria-valuemin") || "0"),
                );
                value = Math.min(
                    value,
                    parseInt($(this).attr("aria-valuemax") || "4294967"),
                );
                if (value !== this.value) {
                    ($(this) as any).spinner("value", value);
                }
            },
        });

        const legacy = {
            libs: this.libs || [],
            declare: $("#node-input-declare").val(),
            initialize: $("#node-input-initialize").val(),
            func: $("#node-input-func").val(),
            finalize: $("#node-input-finalize").val(),
        };
        const isNewNode = !legacy.libs.length && !legacy.declare && !legacy.initialize && !legacy.finalize && legacy.func === LEGACY_FUNC_DEFAULT;
        const existingCode: string = $("#node-input-code").val() as string || (isNewNode ? NEW_NODE_CODE : "");
        const editor = RED.editor.createEditor(configTsEditor({
            id: "node-input-code-editor",
            value: existingCode || CONVERTING_TEXT,
            stateId: this.id + "/editor",
            focus: true,
            extraLibs: [],
        }));
        editor.__stateId = this.id + "/editor";
        setEditor(editor);
        this.editor = editor;

        // A node saved before its code became one module keeps its old fields until the converted code is saved.
        this.codeReady = !!existingCode;
        prepareImportsOfDialog(this);
        if (!existingCode) {
            requestLegacyConversion(legacy).then(code => {
                if (that.editor !== editor) return;
                editor.setValue(code, -1);
                that.codeReady = true;
                analyseInBackground(that, code);
            }, error => {
                if (that.editor !== editor) return;
                const reason = requestFailureReason(error);
                editor.setValue(`// Could not convert this node's code to a module: ${reason}\n// Saving keeps the old code.\n`, -1);
                RED.notify(`typescript: could not convert the node's code to a module: ${reason}`, "error");
            });
        } else {
            analyseInBackground(this, existingCode);
        }

        RED.library.create({
            url: "functions", // where to get the data from
            type: "function", // the type of object the library is for
            editor: this.editor, // the field name the main text body goes to
            mode: "ace/mode/nrjavascript",
            fields: ["name", "outputs", "timeout"],
            ext: "js",
        });

        $("#node-function-expand-js").on("click", function (e: any) {
            e.preventDefault();
            editor.saveView(`inside function-expandButtonClickHandler ${editor.__stateId}`);
            RED.editor.editJavaScript(configTsEditor({
                value: editor.getValue(),
                width: "Infinity",
                stateId: editor.__stateId,
                focus: true,
                cancel: function () {
                    setTimeout(function () {
                        editor.focus();
                    }, 250);
                },
                complete: function (v, _cursor) {
                    editor.setValue(v, -1);
                    setTimeout(function () {
                        editor.restoreView();
                        editor.focus();
                    }, 250);
                },
                extraLibs: [],
            }));
            for (const delayMs of [100, 500]) {
                setTimeout(configExpandedTsEditors, delayMs);
            }
        });
        RED.popover.tooltip($("#node-function-expand-js"), tr("common.label.expand"));

        contextTypeStore.checkpoint();
        $("#node-input-tsconfig").on("change", applyNodeCompilerOptions);
        applyNodeCompilerOptions();

        editor.getSession().on("change", () => {
            scheduleContextInference(that);
            if (!that.codeReady) return;
            that.importAnalysisPreSaveAction?.codeChanged();
            that.importsTracker?.schedule(editor.getValue());
        });
        scheduleContextInference(that);
    },
    oneditsave: function (this: any) {
        var node = this;
        cancelContextInference();
        contextTypeStore.commit();

        // Update timestamp to invalidate compilation cache
        $("#node-input-updated").val(Date.now());

        const editor = node.editor;
        let noerr = 0;
        for (const annotation of editor.getSession().getAnnotations()) {
            if (annotation.type === "error") noerr++;
        }
        $("#node-input-noerr").val(noerr);
        this.noerr = noerr;

        if (node.codeReady) {
            const code = editor.getValue();
            $("#node-input-code").val(code);
            for (const legacyField of ["func", "initialize", "finalize", "declare"]) $("#node-input-" + legacyField).val("");
            const imports = node.importsTracker?.importsOf(code);
            if (imports) {
                node.libs = libsOf(imports);
            } else if (!node.importAnalysisPreSaveAction?.savesWithoutImports(code)) {
                RED.notify("typescript: the node was saved before its imports were read, so its modules list was not updated.", "warning");
            }
        }

        disposeImportsOfDialog(node);
        editor.destroy();
        delete node.editor;
    },
    oneditcancel: function (this: any) {
        cancelContextInference();
        contextTypeStore.rollback();
        disposeImportsOfDialog(this);
        this.editor.destroy();
        delete this.editor;
    },
    // The Delete button of the edit dialog closes it without calling oneditcancel.
    oneditdelete: function (this: any) {
        if (this.editor) this._def.oneditcancel.call(this);
    },
    oneditresize: function (this: any, size: any) {
        var rows = $("#dialog-form>div:not(.node-text-editor-row)");
        var height = $("#dialog-form").height() || 0;
        for (var i = 0; i < rows.length; i++) {
            height -= $(rows[i]).outerHeight(true) || 0;
        }
        var editorRow = $("#dialog-form>div.node-text-editor-row");
        height -= parseInt(editorRow.css("marginTop") || "0") +
            parseInt(editorRow.css("marginBottom") || "0");
        $("#dialog-form .node-text-editor").css("height", height + "px");

        $("#node-input-code-editor").css("height", ((size.height || 0) - 75) + "px");
        if (this.editor) this.editor.resize();
    },
    onadd: function (this: any) {
        if (this.name === "_DEFAULT_") {
            this.name = "";
            RED.actions.invoke("core:generate-node-names", this, {
                generateHistory: false,
            });
        }
    },
});
