# Migrating `typescript` nodes to `typescript-m`

For AI agents.
Works on a project's `flows.json` while Node-RED is not writing it.
`plan/…:n` are line numbers in this repo.

## 1. What changes

A node of the original `node-red-contrib-ts` keeps its code in four fields, inline or as files listed in `_vcsOffload` (from `vcs-friendly-node-red-storage` extension), and runs them like this:

```ts
const <lib.var> = m.default || m;           // for each of node.libs, m = await import(lib.module)
/* node.declare */                          // types, only seen by the editor
(async function () { /* node.initialize */ })();
(async function (msg, node) { /* node.func */ })(msg, node);    // for each message
(async function () { /* node.finalize */ })();
```

A `typescript-m` node has one module in `node.code` (`plan/20261125-single-code-editor.md:41-55`) and package name strings in `node.libs` (`plan/20261225-module-node-type.md:29-31`).
Nodes from later builds already have `code`, and only need the new type and `libs`.

## 2. Convert

Save as `migrate.mjs` outside the project, and run it in the directory of `flows.json`:

```js
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';

// Modules without a default export: node -e 'import("<module>").then(m => console.log(!!m.default))' prints false.
// Run that where the packages are installed. CommonJS and built-in modules always have one.
const NAMESPACE_IMPORTS = [];

const source = readFileSync('flows.json', 'utf8');
const nodes = JSON.parse(source);
const offloads = nodes.some(node => node._vcsOffload);
const line = node => { const json = JSON.stringify(node, null, 2); return json.length < 200 ? json.replace(/\n\s*/g, '') : json; };
const serialize = () => offloads ? `[${nodes.map(line).join(',\n')}]` : JSON.stringify(nodes, null, source.startsWith('[\n') ? 4 : 0);
if (serialize() !== source.trimEnd()) throw new Error('Adapt serialize() to the format of flows.json, to keep the diff small');

const OLD_FIELDS = ['declare', 'initialize', 'func', 'finalize'];
const OLD_FILE = /(^|\.)(declare\.d|initialize|func|finalize)\.ts$/;
const pathOf = (node, file) => file.includes('/') ? file : `${node.id}.${file}`;

function toModule(node) {
    const [declare, initialize, func, finalize] = OLD_FIELDS.map(field => {
        const file = node._vcsOffload?.find(file => OLD_FILE.exec(file)?.[2].startsWith(field));
        return (file ? readFileSync(pathOf(node, file), 'utf8') : node[field] || '').replace(/^\s*\n|\s+$/g, '');
    });
    const imports = (node.libs ?? []).filter(lib => lib.var)
        .map(lib => `import ${NAMESPACE_IMPORTS.includes(lib.module) ? '* as ' : ''}${lib.var} from ${JSON.stringify(lib.module)};`);
    // Indenting would change multi-line template literals.
    const handler = (signature, body) => body && `export async function ${signature} {\n${body.includes('`') ? body : body.replace(/^(?=.)/gm, '    ')}\n}`;
    return [
        imports.join('\n'),
        declare,
        handler('onStart()', initialize),
        handler('onMessage(msg: NodeMessage, node: NodeRedFunctionNode): Promise<NodeRedSendable | void>', func),
        handler('onStop()', finalize),
    ].filter(Boolean).join('\n\n') + '\n';
}

for (const node of nodes.filter(node => node.type === 'typescript')) {
    if (!node.code && !node._vcsOffload?.some(file => file.endsWith('code.ts'))) {
        const code = toModule(node);
        const oldFiles = node._vcsOffload?.filter(file => OLD_FILE.test(file)) ?? [];
        if (oldFiles.length) {
            const file = oldFiles[0].replace(OLD_FILE, '$1code.ts');
            writeFileSync(pathOf(node, file), code);
            oldFiles.forEach(old => unlinkSync(pathOf(node, old)));
            node._vcsOffload = [file];
        } else {
            node.code = code;
        }
        console.log(`Review ${node.id} ${node.name}`);
    }
    node.type = 'typescript-m';
    node.libs = (node.libs ?? []).map(lib => lib.module ?? lib).filter(Boolean);
    for (const field of OLD_FIELDS) delete node[field];
}
writeFileSync('flows.json', serialize());
```

Leave everything else alone: `typescript-config` keeps its type, and the next deploy renames `_vcsOffload` files where needed.

## 3. Review each node the script lists

Fix by hand:

```ts
count = 0;                      // undeclared, so shared by all nodes: add `let count: number;` at the top of the module, or use `global` if other nodes need it
msg.x                           // in onStart or onStop: throws now; msg was always {} there
const o: lib.Options            // type error when lib is a default import: `import lib, { type Options } from "lib"`
```

Leave functions that use `msg` or `node` inside their handler.
Indent bodies the script left alone, except inside template literals.
`timeout` only applies with `useVm`; it ran as milliseconds and now runs as seconds, as its dialog always said, so ask the user if one is set.

## 4. Check

- `git diff`: in nodes that had `code`, only `type`, `libs` and the four old fields changed.
- No `"type": "typescript"` is left, and every file in `_vcsOffload` exists.
- Types are only checked after the deploy; problems show as warnings on the nodes.
