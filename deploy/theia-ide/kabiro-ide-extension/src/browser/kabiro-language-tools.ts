import * as browser from "@theia/core/lib/browser";
import * as core from "@theia/core/lib/common";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import type * as lsp from "@theia/core/shared/vscode-languageserver-protocol";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import { ProblemManager } from "@theia/markers/lib/browser";
import { ProtocolToMonacoConverter } from "@theia/monaco/lib/browser/protocol-to-monaco-converter";
import * as monaco from "@theia/monaco-editor-core";
import * as conn from "./kabiro-language-connection";
import * as rtCtx from "./kabiro-runtime-context";
import { workspaceResource, workspaceScheme } from "./kabiro-workspace-files";

const CMD_ID = "kabiro.language-tools";
const STATUS_ID = "kabiro-language-tools";
const MARKER_OWNER = "kabiro-project-language";
const ml = monaco.languages;
const conv = new ProtocolToMonacoConverter();
const SEL = ["typescript", "typescriptreact", "javascript", "javascriptreact", "python"].map(
  (language) => ({
    scheme: workspaceScheme,
    language,
  }),
);
const COMP_KINDS: readonly monaco.languages.CompletionItemKind[] = [
  18, 0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 13, 15, 17, 28, 19, 20, 21, 23, 16, 14, 6, 10, 11, 24,
];
const FMT = ["markdown", "plaintext"];
const CAPS = {
  textDocument: {
    synchronization: { didSave: false },
    publishDiagnostics: { versionSupport: true },
    completion: { completionItem: { snippetSupport: true, documentationFormat: FMT } },
    hover: { contentFormat: FMT },
    signatureHelp: { signatureInformation: { documentationFormat: FMT } },
    definition: { linkSupport: true },
    references: {},
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
  },
  workspace: { configuration: true },
};

type M = monaco.editor.ITextModel;
type P = monaco.Position;
type T = monaco.CancellationToken;
type LocRes = lsp.Location | lsp.Location[] | lsp.LocationLink[];
interface Peer {
  readonly workspaceID: string;
  readonly attemptID: string;
  readonly language: conn.KabiroLanguage;
  readonly connection: conn.LanguageConnection;
  readonly socket: WebSocket;
  readonly buffers: Map<M, monaco.IDisposable>;
  ready: boolean;
  incremental: boolean;
}

const docOf = (m: M) => ({ textDocument: { uri: m.uri.toString() } });
const posOf = (m: M, p: P) => ({
  ...docOf(m),
  position: { line: p.lineNumber - 1, character: p.column - 1 },
});
const noop = () => {};

const md = (v?: lsp.MarkupContent | lsp.MarkedString): monaco.IMarkdownString | undefined => {
  if (!v) return undefined;
  if (typeof v === "string") return { value: v, isTrusted: false, supportHtml: false };
  if ("language" in v)
    return { value: `\`\`\`${v.language}\n${v.value}\n\`\`\``, isTrusted: false };
  return {
    value: v.kind === "plaintext" ? v.value.replace(/[\\`*_{}[\]()#+.!<>-]/g, "\\$&") : v.value,
    isTrusted: false,
    supportHtml: false,
  };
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

const mapLocs = (peer: Peer, res: LocRes) => {
  const prefix = `${workspaceScheme}://${peer.workspaceID}/`;
  return (Array.isArray(res) ? res : [res]).flatMap((v) => {
    const uri = "targetUri" in v ? v.targetUri : v.uri;
    return uri.startsWith(prefix)
      ? [
          {
            uri: monaco.Uri.parse(uri),
            range: conv.asRange("targetRange" in v ? v.targetSelectionRange : v.range),
          },
        ]
      : [];
  });
};

@injectable()
export class KabiroLanguageTools implements browser.FrontendApplicationContribution {
  @inject(EditorManager) private readonly editors!: EditorManager;
  @inject(ProblemManager) private readonly problems!: ProblemManager;
  @inject(browser.StatusBar) private readonly status!: browser.StatusBar;
  @inject(core.CommandRegistry) private readonly commands!: core.CommandRegistry;
  readonly #dispose = new core.DisposableCollection();
  readonly #peers = new Map<conn.KabiroLanguage, Peer>();
  readonly #failures = new Map<conn.KabiroLanguage, string>();
  #workspaceID?: string;
  #attemptID?: string;
  #activeLanguage?: conn.KabiroLanguage;

  onStart() {
    const ask = async <L, R>(
      m: M,
      method: string,
      params: unknown,
      t: T,
      map: (res: L, peer: Peer) => R,
    ) => {
      const p = this.#peerFor(m);
      if (!p) return undefined;
      const res = await conn.languageRequest<L | null>(
        p.connection,
        p.socket,
        `textDocument/${method}`,
        params,
        t,
      );
      return res != null && this.#peerFor(m) === p ? map(res, p) : undefined;
    };
    const pos =
      <L, R>(method: string, map: (r: L, peer: Peer) => R) =>
      (m: M, p: P, t: T) =>
        ask(m, method, posOf(m, p), t, map);

    this.#dispose.pushAll([
      this.commands.registerCommand(
        { id: CMD_ID, label: "Start or retry project language tools" },
        { execute: () => this.#startOrRetry() },
      ),
      this.editors.onCurrentEditorChanged(() => this.#select()),
      rtCtx.kabiroRuntimeContext.subscribe((s) => {
        if (
          s &&
          s.workspaceID === this.#workspaceID &&
          s.state === "ready" &&
          s.attemptID !== this.#attemptID
        ) {
          this.#attemptID = s.attemptID ?? undefined;
          this.#failures.clear();
        }
        this.#reconcile();
      }),
      monaco.editor.onDidCreateModel((m) => this.#watch(m)),
      ml.registerDefinitionProvider(SEL, {
        provideDefinition: pos<LocRes, ReturnType<typeof mapLocs>>("definition", (r, p) =>
          mapLocs(p, r),
        ),
      }),
      ml.registerReferenceProvider(SEL, {
        provideReferences: (m, p, context, t) =>
          ask(m, "references", { ...posOf(m, p), context }, t, (r: LocRes, peer) =>
            mapLocs(peer, r),
          ),
      }),
      ml.registerDocumentSymbolProvider(SEL, {
        provideDocumentSymbols: (m, t) =>
          ask(
            m,
            "documentSymbol",
            docOf(m),
            t,
            (r: (lsp.DocumentSymbol | lsp.SymbolInformation)[]) => r.map(asSymbol),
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
      ml.registerCompletionItemProvider(SEL, {
        triggerCharacters: [".", '"', "'", "/", "@", "<"],
        provideCompletionItems: (m, p, _, t) =>
          ask(m, "completion", posOf(m, p), t, (res: lsp.CompletionList | lsp.CompletionItem[]) => {
            const { startColumn, endColumn } = m.getWordUntilPosition(p);
            const fallback = {
              startLineNumber: p.lineNumber,
              endLineNumber: p.lineNumber,
              startColumn,
              endColumn,
            };
            return {
              incomplete: !Array.isArray(res) && res.isIncomplete,
              suggestions: (Array.isArray(res) ? res : res.items).map((i) => ({
                label: i.label,
                kind: COMP_KINDS[(i.kind ?? 1) - 1] ?? ml.CompletionItemKind.Text,
                detail: i.detail,
                documentation: md(i.documentation),
                sortText: i.sortText,
                filterText: i.filterText,
                insertText: i.textEdit?.newText ?? i.insertText ?? i.label,
                insertTextRules:
                  i.insertTextFormat === 2
                    ? ml.CompletionItemInsertTextRule.InsertAsSnippet
                    : undefined,
                range: i.textEdit
                  ? conv.asRange("range" in i.textEdit ? i.textEdit.range : i.textEdit.insert)
                  : fallback,
                additionalTextEdits: conv.asTextEdits(i.additionalTextEdits),
              })),
            };
          }),
      }),
    ]);
    this.#select();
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
      ws = workspaceResource(editor.uri).workspaceID;
    } catch {}
    this.#activeLanguage = conn.languagePreset(editor.document.languageId);
    if (ws !== this.#workspaceID) {
      this.#closeAll();
      this.#workspaceID = ws;
      this.#attemptID = undefined;
      this.#failures.clear();
      if (ws && rtCtx.kabiroRuntimeContext.value?.workspaceID !== ws)
        rtCtx.kabiroRuntimeContext.select(ws);
    }
    this.#reconcile();
  }

  async #startOrRetry() {
    const ws = this.#workspaceID;
    if (!ws || !this.#activeLanguage) return;
    this.#failures.clear();
    await rtCtx.kabiroRuntimeContext.prepare();
    if (ws !== this.#workspaceID) return;
    const stale = this.#peers.get(this.#activeLanguage);
    if (stale && !stale.ready) this.#closePeer(stale);
    this.#reconcile();
  }

  #reconcile() {
    const [rt, ws] = [rtCtx.readyRuntime(rtCtx.kabiroRuntimeContext.value), this.#workspaceID];
    if (!rt || !ws || rt.workspaceID !== ws || !rtCtx.kabiroRuntimeContext.allowsWrite(ws)) {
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
    const url = new URL(
      rtCtx.kabiroRuntimePath({ workspaceID, attemptID }, `language/${language}`),
      window.location.href,
    );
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
      incremental: false,
    };
    this.#peers.set(language, peer);
    const fail = (message: string) => {
      if (!this.#isLive(peer)) return;
      this.#failures.set(language, message);
      this.#closePeer(peer);
      this.#renderStatus();
    };
    const deadline = window.setTimeout(
      () => fail("Language tools did not connect. Retry."),
      20_000,
    );
    connection.onClose(() => fail("Language tools disconnected. Click to reconnect."));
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
        const init = await connection.sendRequest<lsp.InitializeResult>("initialize", {
          processId: null,
          rootUri: `${workspaceScheme}://${workspaceID}/`,
          capabilities: CAPS,
        });
        if (!this.#isLive(peer)) return;
        const sync = init?.capabilities?.textDocumentSync;
        const syncKind = typeof sync === "number" ? sync : sync?.change;
        peer.incremental = syncKind === 2;
        await connection.sendNotification("initialized", {});
        window.clearTimeout(deadline);
        peer.ready = true;
        for (const m of monaco.editor.getModels()) this.#watch(m);
        this.#renderStatus();
      })().catch(() => fail("Language tools could not start. Check dependencies and retry."));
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
    const pendingChanges: lsp.TextDocumentContentChangeEvent[] = [];
    const changes = model.onDidChangeContent((ev) => {
      if (peer.incremental) {
        for (const c of ev.changes) {
          pendingChanges.push({
            range: {
              start: { line: c.range.startLineNumber - 1, character: c.range.startColumn - 1 },
              end: { line: c.range.endLineNumber - 1, character: c.range.endColumn - 1 },
            },
            text: c.text,
          });
        }
      }
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (!model.isDisposed() && this.#isLive(peer)) {
          const contentChanges =
            peer.incremental && pendingChanges.length > 0
              ? pendingChanges.splice(0, pendingChanges.length)
              : [{ text: model.getValue() }];
          send("textDocument/didChange", {
            textDocument: { uri, version: model.getVersionId() },
            contentChanges,
          });
        } else {
          pendingChanges.length = 0;
        }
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

  #renderStatus() {
    const lang = this.#activeLanguage;
    const base = { alignment: browser.StatusBarAlignment.RIGHT, priority: 1 } as const;
    if (!this.#workspaceID || !lang) {
      if (!this.editors.currentEditor) return void this.status.removeElement(STATUS_ID);
      return void this.status.setElement(STATUS_ID, {
        ...base,
        name: "Language support",
        text: "Syntax highlighting",
        tooltip: "Project language tools are provided for TypeScript, JavaScript and Python.",
      });
    }
    const [name, peer, rt] = [
      lang === "python" ? "Python" : "TypeScript",
      this.#peers.get(lang),
      rtCtx.kabiroRuntimeContext.value,
    ];
    const [allowed, failure, working] = [
      rtCtx.kabiroRuntimeContext.allowsWrite(this.#workspaceID),
      this.#failures.get(lang) ?? rt?.failure,
      rt?.state === "starting" || Boolean(peer && !peer.ready),
    ];
    void this.status.setElement(STATUS_ID, {
      ...base,
      name: "Project language tools",
      text: peer?.ready
        ? `${name} tools`
        : working
          ? `$(loading~spin) Preparing ${name} tools`
          : `${name} · ${failure ? "Retry tools" : "Start tools"}`,
      ...(!working && !peer?.ready && allowed ? { command: CMD_ID } : {}),
      tooltip:
        failure ??
        (peer?.ready ? `${name} language tools active.` : "Start project language tools."),
    });
  }

  onStop() {
    this.#closeAll();
    this.#dispose.dispose();
    void this.status.removeElement(STATUS_ID);
  }
}
