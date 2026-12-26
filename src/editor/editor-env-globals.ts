import type * as MonacoTypes from '@qc00/monaco-editor-types';
import type { EditorRED } from 'node-red';

declare global {
    // @ts-expect-error TS1380: with a plain import, using `Monaco` as a value would compile, but only `window.monaco` exists.
    export import Monaco = MonacoTypes;

    interface Window {
        monaco?: typeof Monaco;
    }

    const RED: EditorRED;
}
