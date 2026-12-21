import { describe, expect, mock, test } from "bun:test";
import {
  languageConnection,
  languagePreset,
  languageRequest,
} from "../kabiro-ide-extension/src/browser/kabiro-language-connection";
import { TextmateRegistry } from "../node_modules/@theia/monaco/lib/browser/textmate/textmate-registry";
import { loadWASM, OnigScanner, OnigString } from "../node_modules/vscode-oniguruma";
import { parseRawGrammar, Registry } from "../node_modules/vscode-textmate";

const registered: Array<{ id: string; extensions: string[] }> = [];
const configurations = new Map<string, unknown>();
mock.module("../node_modules/@theia/monaco-editor-core", () => ({
  languages: {
    register: (l: { id: string; extensions: string[] }) => registered.push(l),
    setLanguageConfiguration: (id: string, cfg: unknown) => configurations.set(id, cfg),
  },
}));
const { KabiroLanguageGrammars, kabiroLanguages } = await import(
  "../kabiro-ide-extension/lib/browser/kabiro-language-grammars"
);
const registry = new TextmateRegistry();
new KabiroLanguageGrammars().registerTextmateLanguage(registry);
await loadWASM(
  await Bun.file(
    new URL("../node_modules/vscode-oniguruma/release/onig.wasm", import.meta.url),
  ).arrayBuffer(),
);

const tokenizer = new Registry({
  onigLib: Promise.resolve({
    createOnigScanner: (p) => new OnigScanner(p),
    createOnigString: (v) => new OnigString(v),
  }),
  loadGrammar: async (scope) => {
    const def = await registry.getProvider(scope)?.getGrammarDefinition();
    return def ? parseRawGrammar(JSON.stringify(def.content), "kabiro-grammar.json") : null;
  },
});

async function grammarFor(language: string) {
  const scope = registry.getScope(language);
  const grammar = scope ? await tokenizer.loadGrammar(scope) : null;
  if (!grammar) throw new Error(`Missing grammar for ${language}`);
  return grammar;
}

test("Starter grammars register upstream definitions, configurations, and embedded scopes", async () => {
  expect(registered.map((l) => l.id)).toEqual(kabiroLanguages.map((l) => l.id));
  for (const [ext, id] of [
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
  ] as const)
    expect(registered.find((l) => l.extensions.includes(ext))?.id).toBe(id);
  for (const l of kabiroLanguages) {
    const scope = registry.getScope(l.id);
    expect(scope).toBe(l.scopeName);
    expect(scope && registry.getProvider(scope)).toBeDefined();
    expect(configurations.has(l.id)).toBe(true);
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

  const tsScopes = (await grammarFor("typescript"))
    .tokenizeLine("export const title: string = 'hello'; // retained", null)
    .tokens.flatMap((t) => t.scopes);
  for (const p of ["keyword", "storage", "string", "comment"])
    expect(tsScopes.some((s) => s.startsWith(p))).toBe(true);
  const jsxScopes = (await grammarFor("typescriptreact"))
    .tokenizeLine('const view = <button title="Save">{title}</button>;', null)
    .tokens.flatMap((t) => t.scopes);
  expect(jsxScopes).toContain("entity.name.tag.tsx");

  const html = await grammarFor("html");
  let state = html.tokenizeLine("<script>", null).ruleStack;
  const js = html.tokenizeLine('const name = "Kabiro";', state);
  expect(js.tokens.flatMap((t) => t.scopes)).toContain("source.js");
  state = html.tokenizeLine("</script><style>", js.ruleStack).ruleStack;
  expect(
    html.tokenizeLine(".button { color: red; }", state).tokens.flatMap((t) => t.scopes),
  ).toContain("source.css");
});

describe("developer IDE language presets and transport", () => {
  class Socket extends EventTarget {
    readyState: number = WebSocket.OPEN;
    bufferedAmount = 0;
    readonly sent: Array<{ id?: number; method?: string; params?: unknown }> = [];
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

  test("presets, reconnect fencing, timeouts, and malformed/oversized message closing", async () => {
    for (const l of ["typescript", "typescriptreact", "javascript", "javascriptreact"])
      expect(languagePreset(l)).toBe("typescript");
    expect(languagePreset("python")).toBe("python");
    for (const l of ["json", "yaml", "go", "rust", "plaintext"])
      expect(languagePreset(l)).toBeUndefined();

    const oldSocket = new Socket();
    const old = languageConnection(oldSocket.socket);
    const rejected = old
      .sendRequest("textDocument/completion", {
        textDocument: { uri: "kabiro-workspace://workspace-a/app.ts" },
      })
      .then(
        () => false,
        (e: unknown) => e instanceof Error,
      );
    await Bun.sleep(0);
    expect(oldSocket.sent).toHaveLength(1);
    expect(oldSocket.sent[0]?.params).toEqual({
      textDocument: { uri: "kabiro-workspace://workspace-a/app.ts" },
    });
    old.dispose();
    expect(await rejected).toBe(true);
    expect(
      await languageRequest(old, oldSocket.socket, "textDocument/hover", {}, undefined, 50).then(
        () => false,
        (e: unknown) => e instanceof Error,
      ),
    ).toBe(true);

    const nextSocket = new Socket();
    const next = languageConnection(nextSocket.socket);
    try {
      let settled = false;
      const result = next
        .sendRequest<string>("textDocument/hover", {
          textDocument: { uri: "kabiro-workspace://workspace-b/app.ts" },
        })
        .then((v) => {
          settled = true;
          return v;
        });
      await Bun.sleep(0);
      oldSocket.receive({ jsonrpc: "2.0", id: oldSocket.sent[0]?.id, result: "old workspace" });
      await Bun.sleep(0);
      expect(settled).toBe(false);
      nextSocket.receive({ jsonrpc: "2.0", id: nextSocket.sent[0]?.id, result: "new workspace" });
      expect(await result).toBe("new workspace");
      expect(nextSocket.sent).toHaveLength(1);
    } finally {
      next.dispose();
    }

    const hung = new Socket();
    const hungConn = languageConnection(hung.socket);
    try {
      const err = await languageRequest(
        hungConn,
        hung.socket,
        "textDocument/completion",
        {},
        undefined,
        10,
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(Error);
      expect(hung.readyState).toBe(WebSocket.CLOSED);
      expect(hung.sent).toHaveLength(1);
    } finally {
      hungConn.dispose();
    }

    for (const body of ['{"jsonrpc":"wrong"}', "x".repeat((1 << 20) + 1)]) {
      const sock = new Socket();
      const c = languageConnection(sock.socket);
      let notes = 0;
      c.onNotification(() => void notes++);
      sock.dispatchEvent(new MessageEvent("message", { data: body }));
      await Bun.sleep(0);
      expect(sock.readyState).toBe(WebSocket.CLOSED);
      expect(notes).toBe(0);
      c.dispose();
    }
  });
});
