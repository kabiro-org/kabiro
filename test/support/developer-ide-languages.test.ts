import { describe, expect, mock, test } from "bun:test";
import {
  languageConnection,
  languageRequest,
} from "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-language-connection";
import { languagePreset } from "../../deploy/theia-ide/kabiro-ide-extension/src/browser/kabiro-language";
import { TextmateRegistry } from "../../deploy/theia-ide/node_modules/@theia/monaco/lib/browser/textmate/textmate-registry";
import {
  loadWASM,
  OnigScanner,
  OnigString,
} from "../../deploy/theia-ide/node_modules/vscode-oniguruma";
import { parseRawGrammar, Registry } from "../../deploy/theia-ide/node_modules/vscode-textmate";

const registered: Array<{ id: string; extensions: string[] }> = [];
const configurations = new Map<string, unknown>();
mock.module("../../deploy/theia-ide/node_modules/@theia/monaco-editor-core", () => ({
  languages: {
    register: (language: { id: string; extensions: string[] }) => registered.push(language),
    setLanguageConfiguration: (id: string, configuration: unknown) =>
      configurations.set(id, configuration),
  },
}));
const { KabiroLanguageGrammars, kabiroLanguages } = await import(
  "../../deploy/theia-ide/kabiro-ide-extension/lib/browser/kabiro-language-grammars"
);
const registry = new TextmateRegistry();
new KabiroLanguageGrammars().registerTextmateLanguage(registry);
await loadWASM(
  await Bun.file(
    new URL(
      "../../deploy/theia-ide/node_modules/vscode-oniguruma/release/onig.wasm",
      import.meta.url,
    ),
  ).arrayBuffer(),
);

const tokenizer = new Registry({
  onigLib: Promise.resolve({
    createOnigScanner: (patterns) => new OnigScanner(patterns),
    createOnigString: (value) => new OnigString(value),
  }),
  loadGrammar: async (scope) => {
    const definition = await registry.getProvider(scope)?.getGrammarDefinition();
    return definition
      ? parseRawGrammar(JSON.stringify(definition.content), "kabiro-grammar.json")
      : null;
  },
});

async function grammarFor(language: string) {
  const scope = registry.getScope(language);
  if (!scope) throw new Error(`Missing grammar scope for ${language}`);
  const grammar = await tokenizer.loadGrammar(scope);
  if (!grammar) throw new Error(`Could not load grammar for ${language}`);
  return grammar;
}

test("Starter languages register actual upstream grammars and editing configuration", () => {
  expect(registered.map((language) => language.id)).toEqual(
    kabiroLanguages.map((language) => language.id),
  );
  for (const [extension, id] of [
    [".ts", "typescript"],
    [".mts", "typescript"],
    [".cts", "typescript"],
    [".tsx", "typescriptreact"],
    [".jsx", "javascriptreact"],
    [".json", "json"],
    [".css", "css"],
    [".html", "html"],
    [".md", "markdown"],
    [".yml", "yaml"],
  ] as const) {
    expect(registered.find((language) => language.extensions.includes(extension))?.id).toBe(id);
  }
  for (const language of kabiroLanguages) {
    expect(registry.getScope(language.id)).toBe(language.grammars.at(-1)?.scopeName);
    const scope = registry.getScope(language.id);
    if (!scope) throw new Error(`Missing registered scope for ${language.id}`);
    expect(registry.getProvider(scope)).toBeDefined();
    expect(configurations.has(language.id)).toBe(true);
  }
  expect(configurations.get("typescript")).toMatchObject({
    comments: { lineComment: "//", blockComment: ["/*", "*/"] },
    brackets: [
      ["{", "}"],
      ["[", "]"],
      ["(", ")"],
    ],
  });
  expect(configurations.get("json")).not.toHaveProperty("comments", expect.anything());
  expect(configurations.get("json")).toMatchObject({
    autoClosingPairs: [
      { open: "{", close: "}" },
      { open: "[", close: "]" },
      { open: '"', close: '"', notIn: ["string"] },
    ],
  });
  expect(configurations.get("jsonc")).toMatchObject({
    comments: { lineComment: "//", blockComment: ["/*", "*/"] },
    brackets: [
      ["{", "}"],
      ["[", "]"],
    ],
  });
});

test("real TypeScript and TSX grammars distinguish code, strings, comments and JSX", async () => {
  const grammar = await grammarFor("typescript");
  const tokens = grammar.tokenizeLine("export const title: string = 'hello'; // retained", null);
  const scopes = tokens.tokens.flatMap((token) => token.scopes);
  expect(scopes.some((scope) => scope.startsWith("keyword"))).toBe(true);
  expect(scopes.some((scope) => scope.startsWith("storage"))).toBe(true);
  expect(scopes.some((scope) => scope.startsWith("string"))).toBe(true);
  expect(scopes.some((scope) => scope.startsWith("comment"))).toBe(true);
  const jsxGrammar = await grammarFor("typescriptreact");
  const jsx = jsxGrammar.tokenizeLine('const view = <button title="Save">{title}</button>;', null);
  expect(jsx.tokens.flatMap((token) => token.scopes)).toContain("entity.name.tag.tsx");
});

test("HTML embedded styles and scripts resolve registered dependency grammars", async () => {
  const grammar = await grammarFor("html");
  let state = grammar.tokenizeLine("<script>", null).ruleStack;
  const code = grammar.tokenizeLine('const name = "Kabiro";', state);
  expect(code.tokens.flatMap((token) => token.scopes)).toContain("source.js");
  state = grammar.tokenizeLine("</script><style>", code.ruleStack).ruleStack;
  const style = grammar.tokenizeLine(".button { color: red; }", state);
  expect(style.tokens.flatMap((token) => token.scopes)).toContain("source.css");
});

describe("developer IDE language presets and transport", () => {
  test("language preset names its supported languages without implying support for syntax-only files", () => {
    for (const language of ["typescript", "typescriptreact", "javascript", "javascriptreact"])
      expect(languagePreset(language)).toBe("typescript");
    expect(languagePreset("python")).toBe("python");
    for (const language of ["json", "yaml", "go", "rust", "plaintext"])
      expect(languagePreset(language)).toBeUndefined();
  });

  class Socket extends EventTarget {
    readyState: number = WebSocket.OPEN;
    bufferedAmount = 0;
    readonly sent: Array<{ id?: number; method?: string }> = [];
    send(body: string) {
      this.sent.push(JSON.parse(body));
    }
    close() {
      if (this.readyState !== WebSocket.OPEN) return;
      this.readyState = WebSocket.CLOSED;
      this.dispatchEvent(new Event("close"));
    }
    receive(body: unknown) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(body) }));
    }
    get socket() {
      return this as unknown as WebSocket;
    }
  }

  test("language reconnect rejects old requests and never repeats them or accepts an old connection's result", async () => {
    const oldSocket = new Socket();
    const old = languageConnection(oldSocket.socket);
    const pending = old.sendRequest("textDocument/completion", {
      textDocument: { uri: "kabiro-workspace://workspace-a/app.ts" },
    });
    const rejected = pending.then(
      () => ({ rejected: false, error: undefined }),
      (error: unknown) => ({ rejected: true, error }),
    );
    await Bun.sleep(0);
    expect(oldSocket.sent).toHaveLength(1);
    old.dispose();
    expect(await rejected).toMatchObject({ rejected: true, error: expect.any(Error) });
    const nextSocket = new Socket();
    const next = languageConnection(nextSocket.socket);
    try {
      expect(nextSocket.sent).toHaveLength(0);
      let settled = false;
      const result = next
        .sendRequest<string>("textDocument/hover", {
          textDocument: { uri: "kabiro-workspace://workspace-b/app.ts" },
        })
        .then((value) => {
          settled = true;
          return value;
        });
      await Bun.sleep(0);
      oldSocket.receive({ jsonrpc: "2.0", id: oldSocket.sent[0]?.id, result: "old workspace" });
      await Bun.sleep(0);
      expect(settled).toBe(false);
      nextSocket.receive({ jsonrpc: "2.0", id: nextSocket.sent[0]?.id, result: "new workspace" });
      expect(await result).toBe("new workspace");
      expect(nextSocket.sent).toHaveLength(1);
      expect(oldSocket.sent).toHaveLength(1);
    } finally {
      next.dispose();
    }
  });

  test("an initialized language server with an unresponsive worker cannot leave reads hanging or replay them", async () => {
    const socket = new Socket();
    const connection = languageConnection(socket.socket);
    try {
      const result = await languageRequest(
        connection,
        socket.socket,
        "textDocument/completion",
        {},
        undefined,
        10,
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(result).toBeInstanceOf(Error);
      expect(socket.readyState).toBe(WebSocket.CLOSED);
      expect(socket.sent).toHaveLength(1);
    } finally {
      connection.dispose();
    }
  });

  test("language transport closes malformed or oversized messages without dispatching them", async () => {
    for (const body of ['{"jsonrpc":"wrong"}', "x".repeat((1 << 20) + 1)]) {
      const socket = new Socket();
      const connection = languageConnection(socket.socket);
      let notifications = 0;
      connection.onNotification(() => {
        notifications++;
      });
      socket.dispatchEvent(new MessageEvent("message", { data: body }));
      await Bun.sleep(0);
      expect(socket.readyState).toBe(WebSocket.CLOSED);
      expect(notifications).toBe(0);
      connection.dispose();
    }
  });
});
