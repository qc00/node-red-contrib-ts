# Node-RED TypeScript Node

Automatically compiles TypeScript and execute them like stock function nodes but with enhanced type checking.

## Installation

Install via Node-RED palette manager by searching for `node-red-contrib-ts`

Or via npm:
```bash
npm install node-red-contrib-ts
```

## Enhancements over Function Nodes

- **TypeScript**
  - Full TypeScript compilation with error & type checking
  - Type declarations for the Node RED APIs
  - Includes types for imported modules if correctly installed
  - Tracks types of data saved into contexts
  - Custom `tsconfig`
- **One TypeScript module per node** - Imports, your own types and the `onStart` / `onMessage` / `onStop` handlers in one editor
- **Async/Await Ready** - Handlers can be `async`, and top-level `await` works
- **Two Execution Modes** - Function mode (fast) or VM mode (secure)

![TypeScript Node](screenshots/node.png)

![Monaco Editor with IntelliSense](screenshots/intelliSense.png)

![Setup Configuration](screenshots/props2.png)

### Performance Benchmark

Benchmark results for 500,000 executions:
- **Node-RED function node**: 11,886ms
- **TypeScript node (Function mode)**: 6,177ms - **1.9x faster**
- **TypeScript node (VM mode)**: 10,222ms - **1.2x faster**

![Performance Benchmark](screenshots/benchmark.png)

### The code

A node's code is one TypeScript module on the **Code** tab.
It may export three handlers, all optional:

- `onStart()` runs when the node starts;
- `onMessage(msg, node)` runs for every message, and what it returns is sent, as in a function node; it can also return nothing and send with `node.send`;
- `onStop()` runs when the node stops.

Typing `onStart`, `onMessage` or `onStop` offers the handler with its signature.

Top-level code runs once when the node starts, before `onStart`, so module variables can hold state shared by the handlers.
`node`, `context`, `flow`, `global`, `env`, `RED` and the timers are available everywhere; the `node` passed to `onMessage` sends and completes for that message.

### Example

**API call with custom types:**
```typescript
interface ApiResponse {
    data: {
        id: number;
        name: string;
        status: 'active' | 'inactive';
    }[];
    meta: {
        total: number;
        page: number;
    };
}

interface UserQuery extends NodeMessage {
    payload: {
        userId: number;
        filter?: string;
    };
}

export async function onMessage(msg: UserQuery, node: NodeRedFunctionNode): Promise<NodeRedSendable | void> {
    try {
        const apiKey = env.get('API_KEY');
        const { userId, filter } = msg.payload;

        const response = await fetch(`https://api.example.com/users/${userId}/data`, {
            headers: { 'Authorization': `Bearer ${apiKey}` }
        });

        if (!response.ok) {
            throw new Error(`API error: ${response.status}`);
        }

        const apiData: ApiResponse = await response.json();
        return { ...msg, payload: apiData.data.filter(item => filter ? item.name.includes(filter) : true) };
    } catch (error) {
        node.error(error.message);
        return null;
    }
}
```

### Nodes from earlier versions

A node saved with the earlier On Start / On Message / On Stop, Type Declarations and Modules tabs is converted to a module when its edit dialog opens, and its old fields are replaced once it is saved.
Until then it is converted the same way each time it starts, so it keeps running unchanged.
Each old tab becomes the indented body of its handler, and empty tabs are left out; lines inside multi-line strings keep their text.
Each module becomes a default import when it has a default export, and a namespace import otherwise, which gives the value the old Modules tab injected.
A type written as `y.SomeType` for a module that became a default import has to be imported by name instead.

### Type Checking

Code is checked in the editor as you type and again on the server after every deploy.

This is because the type-checker in the Monaco Editor is part of the hosting Node RED distribution
and likely embeds an older version of TypeScript.
Checking again on the server also catches changes directly made to the flow file or after dependency upgrades.

The deploy-time check never stops a node from running: problems are reported as warnings on the node.
Exported handlers whose signatures do not fit are reported too, as are problems of the configuration itself, such as a missing `types` entry.

#### tsconfig

Add a `typescript-config` node from the **tsconfig** field on the Setup tab and write it like a `tsconfig.json` (comments and trailing commas are allowed):

```jsonc
{
    "compilerOptions": {
        "strict": true,
        "noUncheckedIndexedAccess": true
    }
}
```

Only `compilerOptions` is used, and options that control output files are ignored.

#### Imports

Imports are type-checked and loaded the way Node loads ES modules: a default import of a CommonJS package is its `module.exports`.
`import type` imports and imports used only as types need no installed JavaScript.
Modules are imported only at the top of the code; Node-RED installs them on deploy like a function node's modules.

In the editor, the types of an imported package appear once it is installed on the Node-RED server.

#### Typed context

The type of every value stored with `context.set`, `flow.set` or `global.set` under a literal key is tracked,
across all typescript nodes, and `get` returns it:

```typescript
// node A
flow.set('lastReading', { celsius: 21.5, at: Date.now() });

// node B, same flow
const reading = flow.get('lastReading');   // { celsius: number; at: number } | undefined
```

If a key is set with different types in different places, `get` returns their union,
so only the common fields can be used without a check.

Keys that are not tracked (e.g. set by other node types) are untyped, as before;
use `flow.get<MyType>('key')` to state the type explicitly.

`flow.get(['a', 'b'])` returns one tracked type per key, in order.

The editor shows the types of the last deploy and updates them for the node being edited as you type.

#### The TypeScript compiler

The node uses TypeScript 7 native `tsc`, which runs as a separate process that starts when it is first needed and is shared by all `typescript` nodes.
The type check is async.

A `typescript-config` node controls the process behaviour.

The editor checks with the TypeScript version built into Node-RED's code editor, 
so the editor and the deploy-time check can differ on newer language features.

### Editor Features

- **IntelliSense** - Auto-completion for available context variables with precise type definitions
- **TypeScript Validation** - Real-time error checking with Node-RED context awareness
- **Syntax Highlighting** - Full TypeScript syntax support
- **Template Code** - Helpful starter template for new nodes

![TypeScript Validation](screenshots/typescript-validation.png)

## License

This project is licensed under the Apache-2.0 License - see the [LICENSE](LICENSE) file for details.

You are free to use this software in commercial environments, modify it, and distribute it without requiring to share your modifications.

## Acknowledgments

Special thanks to [@sheng-ri](https://github.com/sheng-ri) for the [fork](https://github.com/sheng-ri/node-red-contrib-ts) that contributed important fixes and improvements including:
- No declare-error check on close.
- Fixed duplicate type definition issue.
