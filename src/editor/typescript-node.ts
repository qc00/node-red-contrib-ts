import { NODE_RED_HANDLER_SIGNATURES } from '../shared/declarations';
import { TYPESCRIPT_CONFIG_NODE_TYPE, TYPESCRIPT_NODE_TYPE, type WithMissing } from '../shared/node-definitions';
import { applyNodeCompilerOptions } from './compiler-options';
import { TypeScriptNodeEditDialogSession } from './dialog-sessions';

function translation(key: string, params?: Record<string, string>): string {
    return RED._(`node-red:${key}`, params);
}

function getLabel(this: any) {
    if (this.name) return this.name;

    let script = this.code || "";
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

    return TYPESCRIPT_NODE_TYPE;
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
    };
}

const NEW_NODE_CODE = `// Type onStart, onMessage or onStop and pick the suggestion to add a handler with its signature.

${NODE_RED_HANDLER_SIGNATURES.onMessage} {
    return msg;
}
`;

export function registerTypeScriptNode() {
    var installAllowList: string[] = ["*"];
    var installDenyList: string[] = [];

    var settingsAllowList = RED.settings.get("externalModules.modules.allowList");
    var settingsDenyList = RED.settings.get("externalModules.modules.denyList");
    if (settingsAllowList || settingsDenyList) {
        installAllowList = settingsAllowList;
        installDenyList = settingsDenyList;
    }
    const parsedInstallAllowList = RED.utils.parseModuleList(installAllowList);
    const parsedInstallDenyList = RED.utils.parseModuleList(installDenyList);

    RED.nodes.registerType(TYPESCRIPT_NODE_TYPE, {
        color: "#61adff",
        category: "function",
        paletteLabel: TYPESCRIPT_NODE_TYPE,
        defaults: {
            name: { value: "_DEFAULT_" },
            code: { value: NEW_NODE_CODE },
            outputs: { value: 1 },
            timeout: { value: (RED.settings as WithMissing<typeof RED.settings, 'functionTimeout'>).functionTimeout || 0 },
            useVm: { value: false },
            updated: { value: 0 },
            tsconfig: { value: "", type: TYPESCRIPT_CONFIG_NODE_TYPE, required: false },
            noerr: {
                value: 0,
                required: true,
                validate: function (v: any, opt: any) {
                    if (!v) {
                        return true;
                    }
                    return translation("function.error.invalid-js");
                },
            },
            libs: {
                value: [],
                validate: function (v: any, opt: any) {
                    for (const module of v || []) {
                        // @ts-expect-error The published types want a version and unparsed lists.
                        const allowed: boolean = RED.utils.checkModuleAllowed(module, null, parsedInstallAllowList, parsedInstallDenyList);
                        if (!allowed) {
                            return translation("function.error.moduleNotAllowed", { module });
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

            var tabs = RED.tabs.create({
                id: "func-tabs",
                onchange: function (tab: any) {
                    $("#func-tabs-content").children().hide();
                    $("#" + tab.id).show();
                    const session: TypeScriptNodeEditDialogSession | undefined = that.dialogSession;
                    if ($("#" + tab.id).find(".monaco-editor").length && session) {
                        session.configureCodeEditor();
                        RED.tray.resize();
                        session.editor.focus();
                    }
                },
            });
            tabs.addTab({
                id: "func-tab-config",
                iconClass: "fa fa-cog",
                label: translation("function.label.setup"),
            });
            tabs.addTab({
                id: "func-tab-body",
                label: "Code",
            });
            tabs.activateTab("func-tab-body");

            const tray = $("#node-input-code-editor").closest(".red-ui-tray");
            // The browser cannot show what is wrong with an input on a hidden tab.
            $("#func-tab-config input").on("invalid", function () {
                tray.find("a[href='#editor-tab-properties']").trigger("mousedown").trigger("mouseup");
                tabs.activateTab("func-tab-config");
            });

            const editor = RED.editor.createEditor(configTsEditor({
                id: "node-input-code-editor",
                value: $("#node-input-code").val(),
                stateId: this.id + "/editor",
                focus: true,
                extraLibs: [],
            })) as WithMissing<AceAjax.Editor, '__stateId' | 'saveView' | 'restoreView'>;
            editor.__stateId = this.id + "/editor";
            const session = new TypeScriptNodeEditDialogSession(this, editor, tray);
            this.dialogSession = session;
            session.open();

            RED.library.create({
                url: "functions", // where to get the data from
                type: "function", // the type of object the library is for
                editor, // the field name the main text body goes to
                mode: "ace/mode/nrjavascript",
                fields: ["name", "outputs", "timeout"],
                ext: "js",
            });

            $("#node-function-expand-js").on("click", function (e: any) {
                e.preventDefault();
                editor.saveView(`inside function-expandButtonClickHandler ${editor.__stateId}`);
                session.watchExpandedEditor();
                RED.editor.editJavaScript(configTsEditor({
                    value: editor.getValue(),
                    width: "Infinity",
                    stateId: editor.__stateId,
                    focus: true,
                    cancel: function () {
                        session.stopWatchingExpandedEditor();
                        setTimeout(function () {
                            editor.focus();
                        }, 250);
                    },
                    complete: function (v, _cursor) {
                        session.stopWatchingExpandedEditor();
                        editor.setValue(v, -1);
                        setTimeout(function () {
                            editor.restoreView();
                            editor.focus();
                        }, 250);
                    },
                    extraLibs: [],
                }));
            });
            RED.popover.tooltip($("#node-function-expand-js"), translation("common.label.expand"));

            $("#node-input-tsconfig").on("change", applyNodeCompilerOptions);
            applyNodeCompilerOptions();
        },
        oneditsave: function (this: any) {
            this.dialogSession.save();
        },
        oneditcancel: function (this: any) {
            this.dialogSession.cancel();
        },
        // The Delete button of the edit dialog closes it without calling oneditcancel.
        oneditdelete: function (this: any) {
            if (this.dialogSession) this._def.oneditcancel.call(this);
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
            this.dialogSession?.editor.resize();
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
}
