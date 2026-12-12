import { NODE_RED_HANDLER_SIGNATURES } from '../declarations';

declare const window: any;

type HandlerName = keyof typeof NODE_RED_HANDLER_SIGNATURES;

const HANDLER_DESCRIPTIONS: Record<HandlerName, string> = {
    onStart: 'Runs once when the node starts',
    onMessage: 'Runs for each message; the returned message(s) are sent',
    onStop: 'Runs when the node stops or is redeployed',
};

function handlerSnippet(name: HandlerName): string {
    return `${NODE_RED_HANDLER_SIGNATURES[name]} {\n\t$0\n}\n`;
}

let registered = false;

/** Offers each handler with its signature as a completion in the nodes' code models. */
export function registerHandlerSnippets(isNodeCodeModel: (model: any) => boolean) {
    if (registered) return;
    registered = true;
    const monaco = window.monaco;
    monaco.languages.registerCompletionItemProvider('typescript', {
        provideCompletionItems(model: any, position: any) {
            if (!isNodeCodeModel(model)) return { suggestions: [] };
            const word = model.getWordUntilPosition(position);
            const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
            return {
                suggestions: (Object.keys(NODE_RED_HANDLER_SIGNATURES) as HandlerName[]).map(name => ({
                    label: name,
                    kind: monaco.languages.CompletionItemKind.Snippet,
                    detail: NODE_RED_HANDLER_SIGNATURES[name],
                    documentation: HANDLER_DESCRIPTIONS[name],
                    insertText: handlerSnippet(name),
                    insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                    range,
                })),
            };
        },
    });
}

