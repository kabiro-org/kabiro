import * as browser from "@theia/core/lib/browser";
import * as core from "@theia/core/lib/common";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import type * as lsp from "@theia/core/shared/vscode-languageserver-protocol";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import { ProblemManager } from "@theia/markers/lib/browser";
import { ProtocolToMonacoConverter } from "@theia/monaco/lib/browser/protocol-to-monaco-converter";
import * as monaco from "@theia/monaco-editor-core";
import type { MessageConnection } from "#kabiro-jsonrpc";
import * as conn from "./kabiro-language-connection";
import * as rtCtx from "./kabiro-runtime-context";
import { workspaceResource, workspaceScheme } from "./kabiro-workspace-files";
import { kabiroWriteContext } from "./kabiro-write-context";

const CMD_ID = "kabiro.language-tools";
const STATUS_ID = "kabiro-language-tools";
const MARKER_OWNER = "kabiro-project-language";
const NO_ATTEMPT = "The dependency's original Runtime Attempt is not connected.";
const ml = monaco.languages;
const conv = new ProtocolToMonacoConverter();
const SEL = ["typescript", "typescriptreact", "javascript", "javascriptreact", "python"].map(
  (language) => ({ scheme: workspaceScheme, language }),
);
const COMP_KINDS: readonly monaco.languages.CompletionItemKind[] = [
  18, 0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 13, 15, 17, 28, 19, 20, 21, 23, 16, 14, 6, 10, 11, 24,
];
const FMT = ["markdown", "plaintext"];
const LINK = { linkSupport: true };
const CAPS = {
  textDocument: {
    synchronization: { didSave: false },
    publishDiagnostics: { versionSupport: true },
    completion: {
      completionItem: {
        snippetSupport: true,
        documentationFormat: FMT,
        resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] },
      },
    },
    hover: { contentFormat: FMT },
    signatureHelp: { signatureInformation: { documentationFormat: FMT } },
    definition: LINK,
    typeDefinition: LINK,
    implementation: LINK,
    references: {},
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    documentHighlight: {},
    foldingRange: {},
    inlayHint: {},
  },
  workspace: { configuration: true },
};

type M = monaco.editor.ITextModel;
type P = monaco.Position;
type T = monaco.CancellationToken;
type LocRes = lsp.Location | lsp.Location[] | lsp.LocationLink[];
type ResolvedItem = monaco.languages.CompletionItem & { _lsp?: lsp.CompletionItem; _peer?: Peer };
interface Peer {
  readonly workspaceID: string;
  readonly attemptID: string;
  readonly language: conn.KabiroLanguage;
  readonly connection: MessageConnection;
  readonly socket: WebSocket;
  readonly buffers: Map<M, monaco.IDisposable>;
  ready: boolean;
}

const pt = (line: number, col: number) => ({ line: line - 1, character: col - 1 });
const docOf = (m: M) => ({ textDocument: { uri: m.uri.toString() } });
const posOf = (m: M, p: P) => ({ ...docOf(m), position: pt(p.lineNumber, p.column) });
const noop = () => {};
const md = (v?: lsp.MarkupContent | lsp.MarkedString): monaco.IMarkdownString | undefined => {
  if (!v) return undefined;
  if (typeof v === "string") return { value: v, isTrusted: false, supportHtml: false };
  if ("language" in v)
    return { value: `\`\`\`${v.language}\n${v.value}\n\`\`\``, isTrusted: false };
  const esc = v.kind === "plaintext" ? v.value.replace(/[\\`*_{}[\]()#+.!<>-]/g, "\\$&") : v.value;
  return { value: esc, isTrusted: false, supportHtml: false };
};
const asSymbol = (
  item: lsp.DocumentSymbol | lsp.SymbolInformation,
): monaco.languages.DocumentSymbol => {
  const tree = "selectionRange" in item;
  const range = conv.asRange(tree ? item.range : item.location.range);
  return {
    name: item.name,
    detail: (tree ? item.detail : item.containerName) ?? "",
    kind: (item.kind >= 1 && item.kind <= 26 ? item.kind - 1 : 12) as monaco.languages.SymbolKind,
    tags: item.deprecated ? [ml.SymbolTag.Deprecated] : [],
    range,
    selectionRange: tree ? conv.asRange(item.selectionRange) : range,
    ...(tree ? { children: item.children?.map(asSymbol) } : {}),
  };
};
const mapLocs = (peer: Peer, res: LocRes) =>
  (Array.isArray(res) ? res : [res]).flatMap((v) => {
    const uri = "targetUri" in v ? v.targetUri : v.uri;
    try {
      const r = new URI(uri);
      const ok =
        r.scheme === "kabiro-language"
          ? r.authority === peer.workspaceID && r.path.toString().startsWith(`/${peer.attemptID}/`)
          : workspaceResource(r).workspaceID === peer.workspaceID;
      if (!ok) return [];
      const rng = conv.asRange("targetRange" in v ? v.targetSelectionRange : v.range);
      return [{ uri: monaco.Uri.parse(uri), range: rng }];
    } catch {
      return [];
    }
  });
const asCompletions = (
  m: M,
  p: P,
  res: lsp.CompletionList | lsp.CompletionItem[],
  peer: Peer,
): monaco.languages.CompletionList => {
  const { startColumn, endColumn } = m.getWordUntilPosition(p);
  const fallback = {
    startLineNumber: p.lineNumber,
    endLineNumber: p.lineNumber,
    startColumn,
    endColumn,
  };
  const items = Array.isArray(res) ? res : res.items;
  return {
    incomplete: !Array.isArray(res) && res.isIncomplete,
    suggestions: items.map(
      (i): ResolvedItem => ({
        label: i.label,
        kind: COMP_KINDS[(i.kind ?? 1) - 1] ?? ml.CompletionItemKind.Text,
        detail: i.detail,
        documentation: md(i.documentation),
        sortText: i.sortText,
        filterText: i.filterText,
        insertText: i.textEdit?.newText ?? i.insertText ?? i.label,
        insertTextRules:
          i.insertTextFormat === 2 ? ml.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
        range: i.textEdit
          ? conv.asRange("range" in i.textEdit ? i.textEdit.range : i.textEdit.insert)
          : fallback,
        additionalTextEdits: conv.asTextEdits(i.additionalTextEdits),
        _lsp: i,
        _peer: peer,
      }),
    ),
  };
};

@injectable()
export class KabiroLanguageTools
  implements browser.FrontendApplicationContribution, core.ResourceResolver
{
  @inject(EditorManager) private readonly editors!: EditorManager;
  @inject(ProblemManager) private readonly problems!: ProblemManager;
  @inject(browser.StatusBar) private readonly status!: browser.StatusBar;
  @inject(core.CommandRegistry) private readonly commands!: core.CommandRegistry;
  readonly #dispose = new core.DisposableCollection();
  readonly #enabled = new Set<string>();
  readonly #manuallyDisabled = new Set<string>();
  readonly #peers = new Map<conn.KabiroLanguage, Peer>();
  readonly #failures = new Map<conn.KabiroLanguage, string>();
  #workspaceID?: string;
  #lastReadyAttemptID?: string;
  #activeLanguage?: conn.KabiroLanguage;
  #busy = false;

  onStart() {
    this.#dispose.pushAll([
      this.commands.registerCommand(
        { id: CMD_ID, label: "Start or stop project language tools" },
        { execute: () => this.#toggle() },
      ),
      this.editors.onCurrentEditorChanged(() => this.#select()),
      rtCtx.kabiroRuntimeContext.subscribe((s) => {
        if (s && s.workspaceID === this.#workspaceID) {
          if (["pausing", "paused", "pause-uncertain"].includes(s.state)) {
            this.#enabled.delete(s.workspaceID);
            this.#lastReadyAttemptID = undefined;
            this.#closeAll();
          } else if (
            s.state === "ready" &&
            (s.attemptID ?? undefined) !== this.#lastReadyAttemptID
          ) {
            this.#lastReadyAttemptID = s.attemptID ?? undefined;
            this.#failures.clear();
          }
        }
        this.#reconcile();
      }),
      kabiroWriteContext.subscribe(() => this.#reconcile()),
      monaco.editor.onDidCreateModel((m) => this.#watch(m)),
      ...this.#registerProviders(),
    ]);
    this.#select();
  }

  #registerProviders(): monaco.IDisposable[] {
    const ask = async <L, R>(
      m: M,
      method: string,
      params: unknown,
      t: T,
      map: (res: L, peer: Peer) => R,
      timeout?: number,
    ) => {
      const p = this.#peerFor(m);
      if (!p) return undefined;
      const res = await conn.languageRequest<L | null>(
        p.connection,
        p.socket,
        `textDocument/${method}`,
        params,
        t,
        timeout,
      );
      return res != null && this.#peerFor(m) === p ? map(res, p) : undefined;
    };
    const pos =
      <L, R>(method: string, map: (r: L, peer: Peer) => R) =>
      (m: M, p: P, t: T) =>
        ask(m, method, posOf(m, p), t, map);
    const loc = (method: string, refs?: boolean) => (m: M, p: P, a: unknown, b?: unknown) => {
      const inc = (a as { includeDeclaration: boolean }).includeDeclaration;
      const params = refs ? { ...posOf(m, p), context: { includeDeclaration: inc } } : posOf(m, p);
      return ask(m, method, params, (refs ? b : a) as T, (r: LocRes, peer) => mapLocs(peer, r));
    };

    return [
      ml.registerDefinitionProvider(SEL, { provideDefinition: loc("definition") }),
      ml.registerTypeDefinitionProvider(SEL, { provideTypeDefinition: loc("typeDefinition") }),
      ml.registerImplementationProvider(SEL, { provideImplementation: loc("implementation") }),
      ml.registerReferenceProvider(SEL, { provideReferences: loc("references", true) }),
      ml.registerDocumentSymbolProvider(SEL, {
        provideDocumentSymbols: (m, t) =>
          ask(
            m,
            "documentSymbol",
            docOf(m),
            t,
            (r: lsp.DocumentSymbol[] | lsp.SymbolInformation[]) => r.map(asSymbol),
          ),
      }),
      ml.registerDocumentHighlightProvider(SEL, {
        provideDocumentHighlights: pos("documentHighlight", (r: lsp.DocumentHighlight[]) =>
          r.map((e) => ({
            range: conv.asRange(e.range),
            kind: ((e.kind ?? 1) - 1) as monaco.languages.DocumentHighlightKind,
          })),
        ),
      }),
      ml.registerFoldingRangeProvider(SEL, {
        provideFoldingRanges: (m, _, t) =>
          ask(m, "foldingRange", docOf(m), t, (r: lsp.FoldingRange[]) =>
            r.map(({ startLine, endLine, kind }) => ({
              start: startLine + 1,
              end: endLine + 1,
              kind: kind ? new ml.FoldingRangeKind(kind) : undefined,
            })),
          ),
      }),
      ml.registerHoverProvider(SEL, {
        provideHover: pos("hover", (r: lsp.Hover) => ({
          range: conv.asRange(r.range),
          contents: (Array.isArray(r.contents) ? r.contents : [r.contents])
            .map(md)
            .filter((v): v is monaco.IMarkdownString => Boolean(v)),
        })),
      }),
      ml.registerSignatureHelpProvider(SEL, {
        signatureHelpTriggerCharacters: ["(", ","],
        signatureHelpRetriggerCharacters: [","],
        provideSignatureHelp: pos("signatureHelp", (r: lsp.SignatureHelp) =>
          r.signatures.length
            ? {
                value: {
                  activeSignature: r.activeSignature ?? 0,
                  activeParameter: r.activeParameter ?? 0,
                  signatures: r.signatures.map((s) => ({
                    label: s.label,
                    documentation: md(s.documentation),
                    activeParameter: s.activeParameter,
                    parameters: (s.parameters ?? []).map((x) => ({
                      label: x.label,
                      documentation: md(x.documentation),
                    })),
                  })),
                },
                dispose: noop,
              }
            : undefined,
        ),
      }),
      ml.registerInlayHintsProvider(SEL, {
        provideInlayHints: (m, r, t) =>
          ask(
            m,
            "inlayHint",
            {
              ...docOf(m),
              range: {
                start: pt(r.startLineNumber, r.startColumn),
                end: pt(r.endLineNumber, r.endColumn),
              },
            },
            t,
            (res: lsp.InlayHint[]) => ({
              hints: res.map((h) => ({
                position: conv.asPosition(h.position),
                label:
                  typeof h.label === "string"
                    ? h.label
                    : h.label.map((q) => ({ label: q.value, tooltip: md(q.tooltip) })),
                kind: h.kind as monaco.languages.InlayHintKind | undefined,
                paddingLeft: h.paddingLeft,
                paddingRight: h.paddingRight,
                tooltip: md(h.tooltip),
              })),
              dispose: noop,
            }),
            5_000,
          ),
      }),
      ml.registerCompletionItemProvider(SEL, {
        triggerCharacters: [".", '"', "'", "/", "@", "<"],
        provideCompletionItems: (m, p, _, t) =>
          ask(
            m,
            "completion",
            posOf(m, p),
            t,
            (res: lsp.CompletionList | lsp.CompletionItem[], peer) =>
              asCompletions(m, p, res, peer),
          ),
        resolveCompletionItem: async (item, token) => {
          const { _peer: p, _lsp: raw } = item as ResolvedItem;
          if (!p || !raw || !this.#isLive(p)) return item;
          try {
            const n = await conn.languageRequest<lsp.CompletionItem | null>(
              p.connection,
              p.socket,
              "completionItem/resolve",
              raw,
              token,
              5_000,
            );
            if (!n) return item;
            return {
              ...item,
              detail: n.detail ?? item.detail,
              documentation: md(n.documentation) ?? item.documentation,
              additionalTextEdits:
                conv.asTextEdits(n.additionalTextEdits) ?? item.additionalTextEdits,
            };
          } catch {
            return item;
          }
        },
      }),
    ];
  }

  #isLive = (p: Peer) => this.#peers.get(p.language) === p;

  #select() {
    const editor = this.editors.currentEditor?.editor;
    if (!editor) {
      if (this.editors.all.length === 0) this.#closeAll();
      return this.#renderStatus();
    }
    let ws: string | undefined;
    try {
      const u = editor.uri;
      ws = u.scheme === "kabiro-language" ? u.authority : workspaceResource(u).workspaceID;
    } catch {}
    this.#activeLanguage = conn.languagePreset(editor.document.languageId);
    if (ws !== this.#workspaceID) {
      this.#closeAll();
      this.#workspaceID = ws;
      this.#lastReadyAttemptID = undefined;
      this.#failures.clear();
      if (ws) rtCtx.kabiroRuntimeContext.select(ws);
    }
    this.#reconcile();
  }

  async #toggle() {
    const ws = this.#workspaceID;
    if (!ws || !this.#activeLanguage || this.#busy) return;
    if (this.#peers.get(this.#activeLanguage)?.ready) {
      this.#enabled.delete(ws);
      this.#manuallyDisabled.add(ws);
      this.#closeAll();
      return this.#renderStatus();
    }
    this.#manuallyDisabled.delete(ws);
    this.#enabled.add(ws);
    this.#failures.clear();
    this.#busy = true;
    this.#renderStatus();
    try {
      await rtCtx.kabiroRuntimeContext.prepare();
      if (ws === this.#workspaceID) {
        const stale = this.#peers.get(this.#activeLanguage);
        if (stale && !stale.ready) this.#closePeer(stale);
        this.#reconcile();
      }
    } finally {
      this.#busy = false;
      this.#renderStatus();
    }
  }

  #reconcile() {
    const rt = rtCtx.readyRuntime(rtCtx.kabiroRuntimeContext.value);
    const ws = this.#workspaceID;
    const allowed = Boolean(ws && kabiroWriteContext.allows(ws));
    if (rt && ws && rt.workspaceID === ws && allowed && !this.#manuallyDisabled.has(ws))
      this.#enabled.add(ws);
    if (!rt || !ws || rt.workspaceID !== ws || !allowed || !this.#enabled.has(ws)) {
      this.#closeAll();
      return this.#renderStatus();
    }
    for (const p of this.#peers.values()) if (p.attemptID !== rt.attemptID) this.#closePeer(p);
    for (const m of monaco.editor.getModels()) {
      if (m.uri.scheme !== workspaceScheme || m.uri.authority !== rt.workspaceID) continue;
      const lang = conn.languagePreset(m.getLanguageId());
      if (lang && !this.#peers.has(lang) && !this.#failures.has(lang))
        this.#connect(rt.workspaceID, rt.attemptID, lang);
      this.#watch(m);
    }
    this.#renderStatus();
  }

  #connect(workspaceID: string, attemptID: string, language: conn.KabiroLanguage) {
    const path = rtCtx.kabiroRuntimePath({ workspaceID, attemptID }, `language/${language}`);
    const url = new URL(path, window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    const connection = conn.languageConnection(socket);
    const peer: Peer = {
      workspaceID,
      attemptID,
      language,
      socket,
      connection,
      buffers: new Map(),
      ready: false,
    };
    this.#peers.set(language, peer);
    const fail = (message: string) => {
      if (!this.#isLive(peer)) return;
      this.#failures.set(language, message);
      this.#closePeer(peer);
      this.#renderStatus();
    };
    const deadline = window.setTimeout(
      () =>
        fail(
          "Language tools did not connect. Check that the project's dependencies are installed, then retry.",
        ),
      20_000,
    );
    connection.onClose(() =>
      fail("Language tools disconnected. Click to reconnect using your retained buffers."),
    );
    connection.onNotification(
      "textDocument/publishDiagnostics",
      (v: lsp.PublishDiagnosticsParams) => {
        if (!peer.ready || !this.#isLive(peer)) return;
        const m = monaco.editor.getModel(monaco.Uri.parse(v.uri));
        if (m && peer.buffers.has(m) && (v.version === undefined || m.getVersionId() === v.version))
          this.problems.setMarkers(new URI(v.uri), MARKER_OWNER, v.diagnostics);
      },
    );
    socket.onclose = () => window.clearTimeout(deadline);
    socket.onopen = () => {
      void (async () => {
        await connection.sendRequest<lsp.InitializeResult>("initialize", {
          processId: null,
          rootUri: `${workspaceScheme}://${workspaceID}/`,
          capabilities: CAPS,
        });
        if (!this.#isLive(peer)) return;
        await connection.sendNotification("initialized", {});
        window.clearTimeout(deadline);
        peer.ready = true;
        for (const m of monaco.editor.getModels()) this.#watch(m);
        this.#renderStatus();
      })().catch(() =>
        fail(
          "Language tools could not start. Install the project's TypeScript or Python environment, then retry.",
        ),
      );
    };
  }

  #watch(model: M) {
    const peer = this.#peerFor(model);
    if (!peer || peer.buffers.has(model)) return;
    const uri = model.uri.toString();
    const send = (method: string, params: unknown) =>
      void peer.connection.sendNotification(method, params).catch(noop);
    send("textDocument/didOpen", {
      textDocument: {
        uri,
        languageId: model.getLanguageId(),
        version: model.getVersionId(),
        text: model.getValue(),
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changes = model.onDidChangeContent(() => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (!model.isDisposed() && this.#isLive(peer))
          send("textDocument/didChange", {
            textDocument: { uri, version: model.getVersionId() },
            contentChanges: [{ text: model.getValue() }],
          });
      }, 180);
    });
    const close = model.onWillDispose(() => {
      clearTimeout(timer);
      changes.dispose();
      peer.buffers.delete(model);
      this.problems.setMarkers(new URI(uri), MARKER_OWNER, []);
      send("textDocument/didClose", { textDocument: { uri } });
    });
    peer.buffers.set(model, {
      dispose() {
        clearTimeout(timer);
        changes.dispose();
        close.dispose();
      },
    });
  }

  #peerFor(m: M) {
    const lang = conn.languagePreset(m.getLanguageId());
    const p = lang && this.#peers.get(lang);
    return p?.ready && p.workspaceID === m.uri.authority && m.uri.scheme === workspaceScheme
      ? p
      : undefined;
  }

  #closePeer(peer: Peer) {
    if (!this.#isLive(peer)) return;
    this.#peers.delete(peer.language);
    peer.connection.dispose();
    peer.socket.close();
    for (const [m, d] of peer.buffers) {
      d.dispose();
      if (!m.isDisposed()) this.problems.setMarkers(new URI(m.uri.toString()), MARKER_OWNER, []);
    }
    peer.buffers.clear();
  }

  #closeAll() {
    for (const p of this.#peers.values()) this.#closePeer(p);
  }

  resolve(uri: URI): core.Resource {
    if (uri.scheme !== "kabiro-language") throw new Error("Not a project dependency document");
    const path = uri.path.toString();
    const p = [...this.#peers.values()].find(
      (x) =>
        x.ready &&
        x.workspaceID === uri.authority &&
        path.startsWith(`/${x.attemptID}/${x.language}/`),
    );
    if (!p) throw new Error(NO_ATTEMPT);
    return {
      uri,
      readOnly: true,
      autosaveable: false,
      dispose: noop,
      readContents: async () => {
        if (!this.#isLive(p)) throw new Error(NO_ATTEMPT);
        const res = await conn.languageRequest<{ text: string }>(
          p.connection,
          p.socket,
          "kabiro/readDocument",
          {
            uri: uri.toString(),
          },
        );
        if (!this.#isLive(p) || typeof res.text !== "string")
          throw new Error("Dependency document is unavailable.");
        return res.text;
      },
    };
  }

  #renderStatus() {
    const lang = this.#activeLanguage;
    const base = { alignment: browser.StatusBarAlignment.RIGHT, priority: 1 } as const;
    if (!this.#workspaceID || !lang) {
      if (!this.editors.currentEditor) return void this.status.removeElement(STATUS_ID);
      return void this.status.setElement(STATUS_ID, {
        ...base,
        name: "Language support",
        text: "Syntax highlighting",
        tooltip:
          "Project-aware completion, diagnostics, outline, references and signature help are provided for TypeScript, JavaScript and Python. This language has TextMate syntax highlighting.",
      });
    }
    const name = lang === "python" ? "Python" : "TypeScript";
    const peer = this.#peers.get(lang);
    const allowed = kabiroWriteContext.allows(this.#workspaceID);
    const failure = this.#failures.get(lang) ?? rtCtx.kabiroRuntimeContext.value?.failure;
    const working = this.#busy || Boolean(peer && !peer.ready);
    const text = peer?.ready
      ? `${name} tools`
      : working
        ? `$(loading~spin) Preparing ${name} tools`
        : `${name} · ${failure ? "Retry tools" : "Start tools"}`;
    const fallbackTip = peer?.ready
      ? "Completion, diagnostics, outline, references, signature help and Go to Definition use this Workspace's environment. Click to stop language tools without pausing compute."
      : allowed
        ? "Start project language tools. This may start or resume Workspace compute and run Project preparation. Your unsaved buffers stay in the editor."
        : "Language tools require editing control. Source files and syntax highlighting remain available.";
    void this.status.setElement(STATUS_ID, {
      ...base,
      name: "Project language tools",
      text,
      ...(!working && allowed ? { command: CMD_ID } : {}),
      tooltip: failure ?? fallbackTip,
    });
  }

  onStop() {
    this.#closeAll();
    this.#dispose.dispose();
    void this.status.removeElement(STATUS_ID);
  }
}
