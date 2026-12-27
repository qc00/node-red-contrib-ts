import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

/** Runs the built editor script like Node-RED does when it loads the package, without Monaco being open. */
export function loadEditorBundle() {
    const html = readFileSync(join(__dirname, '../dist/main.html'), 'utf8');
    const script = /<script type="text\/javascript">([\s\S]*?)<\/script>/.exec(html)![1];
    const nodes = new Map<string, any>();
    const events: string[] = [];
    const RED = {
        nodes: { registerType: (name: string, definition: any) => nodes.set(name, definition), version: () => undefined },
        events: { on: (name: string) => events.push(name) },
        settings: { get: () => undefined },
        utils: { parseModuleList: (list: string[]) => list },
    };
    const page = { RED, window: {}, console, setTimeout, clearTimeout, AbortController };
    const namesBefore = Object.keys(page);
    runInNewContext(script, page);
    const addedGlobals = Object.keys(page).filter(name => !namesBefore.includes(name));
    return { html, nodes, events, addedGlobals };
}
