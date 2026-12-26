import type { WithMissing } from '../node-definitions';

export type MonacoTypeScriptApi = typeof Monaco.languages.typescript;

type MonacoLanguages = typeof Monaco.languages;

/** Monaco moved some APIs from `monaco.languages.<prop>` to `monaco.<prop>` */
export function monacoVersionCompatProp<K extends Exclude<keyof MonacoLanguages, keyof typeof Monaco>>(prop: K): MonacoLanguages[K] | undefined {
    const newPlace = window.monaco as Partial<MonacoLanguages> | undefined;
    return newPlace?.[prop] || window.monaco?.languages?.[prop];
}

export function monacoTypeScriptApi(): MonacoTypeScriptApi {
    const api = monacoVersionCompatProp('typescript');
    if (!api) throw new Error(`Monaco TypeScript support is required (${describeMissingMonacoTypeScriptApi()})`);
    return api;
}

export function describeMissingMonacoTypeScriptApi(): string {
    const monaco = window.monaco as WithMissing<typeof window.monaco, 'version'>;
    const configuredEditor = (RED.editor as WithMissing<typeof RED.editor, 'codeEditor'>).codeEditor?.settings?.lib;
    return monaco
        ? `Monaco ${monaco.version || 'of unknown version'} is loaded without its TypeScript language service`
        : `Monaco is not loaded in this page; Node-RED's code editor setting is '${configuredEditor}'`;
}

/** Adds or replaces an extra lib, unless it already has this content: a changed lib re-validates every open model. */
export function setExtraLib(content: string, filePath: string) {
    const tsDefaults = monacoTypeScriptApi().typescriptDefaults;
    if (tsDefaults.getExtraLibs()[filePath]?.content !== content) tsDefaults.addExtraLib(content, filePath);
}

/** Removes extra libs by path; Monaco only offers replacing the whole set. */
export function removeExtraLibsWhere(shouldRemove: (filePath: string) => boolean) {
    const tsDefaults = monacoTypeScriptApi().typescriptDefaults;
    const current = tsDefaults.getExtraLibs();
    const paths = Object.keys(current);
    const kept = paths.filter(filePath => !shouldRemove(filePath));
    if (kept.length === paths.length) return;
    tsDefaults.setExtraLibs(kept.map(filePath => ({ filePath, content: current[filePath].content })));
}
