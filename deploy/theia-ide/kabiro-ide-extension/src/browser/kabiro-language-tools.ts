import type { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { StatusBar, StatusBarAlignment } from "@theia/core/lib/browser/status-bar/status-bar";
import { CommandRegistry } from "@theia/core/lib/common/command";
import { DisposableCollection } from "@theia/core/lib/common/disposable";
import type { Resource, ResourceResolver } from "@theia/core/lib/common/resource";
import URI from "@theia/core/lib/common/uri";
import { inject, injectable } from "@theia/core/shared/inversify";
import type * as lsp from "@theia/core/shared/vscode-languageserver-protocol";
import { EditorManager } from "@theia/editor/lib/browser/editor-manager";
import { ProblemManager } from "@theia/markers/lib/browser";
import { ProtocolToMonacoConverter } from "@theia/monaco/lib/browser/protocol-to-monaco-converter";
import * as monaco from "@theia/monaco-editor-core";
import type { MessageConnection } from "#kabiro-jsonrpc";
import {
  type KabiroLanguage,
  languageConnection,
  languagePreset,
  languageRequest,
} from "./kabiro-language-connection";
import { kabiroRuntimeContext, kabiroRuntimePath, readyRuntime } from "./kabiro-runtime-context";
import { workspaceResource, workspaceScheme } from "./kabiro-workspace-files";
import { kabiroWriteContext } from "./kabiro-write-context";

const CMD_ID = "kabiro.language-tools";
const STATUS_ID = "kabiro-language-tools";
const MARKER_OWNER = "kabiro-project-language";
const CHANGE_DEBOUNCE_MS = 180;
const conv = new ProtocolToMonacoConverter();
const SELECTORS = ["typescript", "typescriptreact", "javascript", "javascriptreact", "python"].map(
  (language) => ({ scheme: workspaceScheme, language }),
);
// LSP CompletionItemKind (1..25) -> Monaco CompletionItemKind enum values.
const COMPLETION_KINDS: readonly monaco.languages.CompletionItemKind[] = [
  18, 0, 1, 2, 3, 4, 5, 7, 8, 9, 12, 13, 15, 17, 28, 19, 20, 21, 23, 16, 14, 6, 10, 11, 24,
];
const DOC_FMT = ["markdown", "plaintext"];
const LINK = { linkSupport: true };
const CLIENT_CAPABILITIES = {
  textDocument: {
    synchronization: { didSave: false },
    publishDiagnostics: { versionSupport: true },
    completion: {
      completionItem: {
        snippetSupport: true,
        documentationFormat: DOC_FMT,
        resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] },
      },
    },
    hover: { contentFormat: DOC_FMT },
    signatureHelp: { signatureInformation: { documentationFormat: DOC_FMT } },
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

interface ResolvedCompletionItem extends monaco.languages.CompletionItem {
  _lsp?: lsp.CompletionItem;
  _peer?: Peer;
}
interface Peer {
  readonly workspaceID: string;
  readonly attemptID: string;
  readonly language: KabiroLanguage;
  readonly connection: MessageConnection;
  readonly socket: WebSocket;
  readonly buffers: Map<monaco.editor.ITextModel, monaco.IDisposable>;
  ready: boolean;
}

const docOf = (m: monaco.editor.ITextModel) => ({ textDocument: { uri: m.uri.toString() } });
const posOf = (m: monaco.editor.ITextModel, p: monaco.Position) => ({
  ...docOf(m),
  position: { line: p.lineNumber - 1, character: p.column - 1 },
});

function markdown(
  v: lsp.MarkupContent | lsp.MarkedString | undefined,
): monaco.IMarkdownString | undefined {
  if (!v) return undefined;
  if (typeof v === "string") return { value: v, isTrusted: false, supportHtml: false };
  if ("language" in v)
    return { value: `\`\`\`${v.language}\n${v.value}\n\`\`\``, isTrusted: false };
  return {
    value: v.kind === "plaintext" ? v.value.replace(/[\\`*_{}[\]()#+.!<>-]/g, "\\$&") : v.value,
    isTrusted: false,
    supportHtml: false,
  };
}

function asSymbol(
  item: lsp.DocumentSymbol | lsp.SymbolInformation,
): monaco.languages.DocumentSymbol {
  const tree = "selectionRange" in item;
  const range = conv.asRange(tree ? item.range : item.location.range);
  return {
    name: item.name,
    detail: (tree ? item.detail : item.containerName) ?? "",
    kind: (item.kind >= 1 && item.kind <= 26 ? item.kind - 1 : 12) as monaco.languages.SymbolKind,
    tags: item.deprecated ? [monaco.languages.SymbolTag.Deprecated] : [],
    range,
    selectionRange: tree ? conv.asRange(item.selectionRange) : range,
    ...(tree ? { children: item.children?.map(asSymbol) } : {}),
  };
}

function mapLocations(
  peer: Peer,
  result: lsp.Location | lsp.Location[] | lsp.LocationLink[] | null,
): monaco.languages.Location[] {
  if (!result) return [];
  return (Array.isArray(result) ? result : [result]).flatMap((v) => {
    const uri = "targetUri" in v ? v.targetUri : v.uri;
    try {
      const res = new URI(uri);
      const ok =
        res.scheme === "kabiro-language"
          ? res.authority === peer.workspaceID &&
            res.path.toString().startsWith(`/${peer.attemptID}/`)
          : workspaceResource(res).workspaceID === peer.workspaceID;
      return ok
        ? [
            {
              uri: monaco.Uri.parse(uri),
              range: conv.asRange("targetRange" in v ? v.targetSelectionRange : v.range),
            },
          ]
        : [];
    } catch {
      return [];
    }
  });
}

@injectable()
export class KabiroLanguageTools implements FrontendApplicationContribution, ResourceResolver {
  @inject(EditorManager) private readonly editors!: EditorManager;
  @inject(ProblemManager) private readonly problems!: ProblemManager;
  @inject(StatusBar) private readonly status!: StatusBar;
  @inject(CommandRegistry) private readonly commands!: CommandRegistry;
  private readonly dispose = new DisposableCollection();
  private readonly enabled = new Set<string>();
  private readonly manuallyDisabled = new Set<string>();
  private readonly peers = new Map<KabiroLanguage, Peer>();
  private readonly failures = new Map<KabiroLanguage, string>();
  private workspaceID?: string;
  private lastReadyAttemptID?: string;
  private activeLanguage?: KabiroLanguage;
  private busy = false;

  onStart() {
    this.dispose.pushAll([
      this.commands.registerCommand(
        { id: CMD_ID, label: "Start or stop project language tools" },
        { execute: () => this.toggle() },
      ),
      this.editors.onCurrentEditorChanged(() => this.select()),
      kabiroRuntimeContext.subscribe((state) => {
        if (state && state.workspaceID === this.workspaceID) {
          if (["pausing", "paused", "pause-uncertain"].includes(state.state)) {
            this.enabled.delete(state.workspaceID);
            this.lastReadyAttemptID = undefined;
            this.closePeers();
          } else if (
            state.state === "ready" &&
            (state.attemptID ?? undefined) !== this.lastReadyAttemptID
          ) {
            this.lastReadyAttemptID = state.attemptID ?? undefined;
            this.failures.clear();
          }
        }
        this.reconcile();
      }),
      kabiroWriteContext.subscribe(() => this.reconcile()),
      monaco.editor.onDidCreateModel((m) => this.watch(m)),
      ...this.registerProviders(),
    ]);
    this.select();
  }

  private registerProviders(): monaco.IDisposable[] {
    const ml = monaco.languages;
    const ask = <T, R>(
      m: monaco.editor.ITextModel,
      method: string,
      params: unknown,
      t: monaco.CancellationToken,
      map: (res: NonNullable<T>, peer: Peer) => R,
      timeout?: number,
    ) =>
      this.query<T>(m, `textDocument/${method}`, params, t, timeout).then((r) =>
        r ? map(r.result, r.peer) : undefined,
      );
    const loc =
      (method: string, extra?: (ctx: { includeDeclaration: boolean }) => Record<string, unknown>) =>
      (m: monaco.editor.ITextModel, p: monaco.Position, a: unknown, b?: unknown) => {
        const token = (extra ? b : a) as monaco.CancellationToken;
        const params = {
          ...posOf(m, p),
          ...(extra ? extra(a as { includeDeclaration: boolean }) : undefined),
        };
        return ask<
          lsp.Location | lsp.Location[] | lsp.LocationLink[] | null,
          monaco.languages.Location[]
        >(m, method, params, token, (res, peer) => mapLocations(peer, res));
      };

    return [
      ml.registerDefinitionProvider(SELECTORS, { provideDefinition: loc("definition") }),
      ml.registerTypeDefinitionProvider(SELECTORS, {
        provideTypeDefinition: loc("typeDefinition"),
      }),
      ml.registerImplementationProvider(SELECTORS, {
        provideImplementation: loc("implementation"),
      }),
      ml.registerReferenceProvider(SELECTORS, {
        provideReferences: loc("references", (ctx) => ({
          context: { includeDeclaration: ctx.includeDeclaration },
        })),
      }),
      ml.registerDocumentSymbolProvider(SELECTORS, {
        provideDocumentSymbols: (m, t) =>
          ask<
            lsp.DocumentSymbol[] | lsp.SymbolInformation[] | null,
            monaco.languages.DocumentSymbol[]
          >(m, "documentSymbol", docOf(m), t, (res) => res.map(asSymbol)),
      }),
      ml.registerDocumentHighlightProvider(SELECTORS, {
        provideDocumentHighlights: (m, p, t) =>
          ask<lsp.DocumentHighlight[] | null, monaco.languages.DocumentHighlight[]>(
            m,
            "documentHighlight",
            posOf(m, p),
            t,
            (res) =>
              res.map((e) => ({
                range: conv.asRange(e.range),
                kind: ((e.kind ?? 1) - 1) as monaco.languages.DocumentHighlightKind,
              })),
          ),
      }),
      ml.registerFoldingRangeProvider(SELECTORS, {
        provideFoldingRanges: (m, _ctx, t) =>
          ask<lsp.FoldingRange[] | null, monaco.languages.FoldingRange[]>(
            m,
            "foldingRange",
            docOf(m),
            t,
            (res) =>
              res.map((e) => ({
                start: e.startLine + 1,
                end: e.endLine + 1,
                kind: e.kind ? new ml.FoldingRangeKind(e.kind) : undefined,
              })),
          ),
      }),
      ml.registerHoverProvider(SELECTORS, {
        provideHover: (m, p, t) =>
          ask<lsp.Hover | null, monaco.languages.Hover>(m, "hover", posOf(m, p), t, (res) => ({
            range: conv.asRange(res.range),
            contents: (Array.isArray(res.contents) ? res.contents : [res.contents])
              .map(markdown)
              .filter((v): v is monaco.IMarkdownString => Boolean(v)),
          })),
      }),
      ml.registerSignatureHelpProvider(SELECTORS, {
        signatureHelpTriggerCharacters: ["(", ","],
        signatureHelpRetriggerCharacters: [","],
        provideSignatureHelp: (m, p, t) =>
          ask<lsp.SignatureHelp | null, monaco.languages.SignatureHelpResult | undefined>(
            m,
            "signatureHelp",
            posOf(m, p),
            t,
            (res) =>
              res.signatures.length
                ? {
                    value: {
                      activeSignature: res.activeSignature ?? 0,
                      activeParameter: res.activeParameter ?? 0,
                      signatures: res.signatures.map((s) => ({
                        label: s.label,
                        documentation: markdown(s.documentation),
                        activeParameter: s.activeParameter,
                        parameters: (s.parameters ?? []).map((x) => ({
                          label: x.label,
                          documentation: markdown(x.documentation),
                        })),
                      })),
                    },
                    dispose() {},
                  }
                : undefined,
          ),
      }),
      ml.registerInlayHintsProvider(SELECTORS, {
        provideInlayHints: (m, r, t) =>
          ask<lsp.InlayHint[] | null, monaco.languages.InlayHintList>(
            m,
            "inlayHint",
            {
              ...docOf(m),
              range: {
                start: { line: r.startLineNumber - 1, character: r.startColumn - 1 },
                end: { line: r.endLineNumber - 1, character: r.endColumn - 1 },
              },
            },
            t,
            (res) => ({
              hints: res.map((h) => ({
                position: conv.asPosition(h.position),
                label:
                  typeof h.label === "string"
                    ? h.label
                    : h.label.map((pt) => ({ label: pt.value, tooltip: markdown(pt.tooltip) })),
                kind: h.kind as monaco.languages.InlayHintKind | undefined,
                paddingLeft: h.paddingLeft,
                paddingRight: h.paddingRight,
                tooltip: markdown(h.tooltip),
              })),
              dispose() {},
            }),
            5_000,
          ),
      }),
      ml.registerCompletionItemProvider(SELECTORS, {
        triggerCharacters: [".", '"', "'", "/", "@", "<"],
        provideCompletionItems: (model, pos, _ctx, token) =>
          ask<lsp.CompletionList | lsp.CompletionItem[] | null, monaco.languages.CompletionList>(
            model,
            "completion",
            posOf(model, pos),
            token,
            (res, peer) => {
              const word = model.getWordUntilPosition(pos);
              const fallbackRange = {
                startLineNumber: pos.lineNumber,
                endLineNumber: pos.lineNumber,
                startColumn: word.startColumn,
                endColumn: word.endColumn,
              };
              const items = Array.isArray(res) ? res : res.items;
              return {
                incomplete: !Array.isArray(res) && res.isIncomplete,
                suggestions: items.map(
                  (item): ResolvedCompletionItem => ({
                    label: item.label,
                    kind: COMPLETION_KINDS[(item.kind ?? 1) - 1] ?? ml.CompletionItemKind.Text,
                    detail: item.detail,
                    documentation: markdown(item.documentation),
                    sortText: item.sortText,
                    filterText: item.filterText,
                    insertText: item.textEdit?.newText ?? item.insertText ?? item.label,
                    insertTextRules:
                      item.insertTextFormat === 2
                        ? ml.CompletionItemInsertTextRule.InsertAsSnippet
                        : undefined,
                    range: item.textEdit
                      ? conv.asRange(
                          "range" in item.textEdit ? item.textEdit.range : item.textEdit.insert,
                        )
                      : fallbackRange,
                    additionalTextEdits: conv.asTextEdits(item.additionalTextEdits),
                    _lsp: item,
                    _peer: peer,
                  }),
                ),
              };
            },
          ),
        resolveCompletionItem: async (item, token) => {
          const { _peer: peer, _lsp: raw } = item as ResolvedCompletionItem;
          if (!peer || !raw || this.peers.get(peer.language) !== peer) return item;
          try {
            const next = await languageRequest<lsp.CompletionItem | null>(
              peer.connection,
              peer.socket,
              "completionItem/resolve",
              raw,
              token,
              5_000,
            );
            return next
              ? {
                  ...item,
                  detail: next.detail ?? item.detail,
                  documentation: markdown(next.documentation) ?? item.documentation,
                  additionalTextEdits:
                    conv.asTextEdits(next.additionalTextEdits) ?? item.additionalTextEdits,
                }
              : item;
          } catch {
            return item;
          }
        },
      }),
    ];
  }

  private select() {
    const editor = this.editors.currentEditor?.editor;
    if (!editor) {
      if (this.editors.all.length === 0) this.closePeers();
      return this.renderStatus();
    }
    let ws: string | undefined;
    try {
      ws =
        editor.uri.scheme === "kabiro-language"
          ? editor.uri.authority
          : workspaceResource(editor.uri).workspaceID;
    } catch {}
    this.activeLanguage = languagePreset(editor.document.languageId);
    if (ws !== this.workspaceID) {
      this.closePeers();
      this.workspaceID = ws;
      this.lastReadyAttemptID = undefined;
      this.failures.clear();
      if (ws) kabiroRuntimeContext.select(ws);
    }
    this.reconcile();
  }

  private async toggle() {
    const ws = this.workspaceID;
    if (!ws || !this.activeLanguage || this.busy) return;
    if (this.peers.get(this.activeLanguage)?.ready) {
      this.enabled.delete(ws);
      this.manuallyDisabled.add(ws);
      this.closePeers();
      return this.renderStatus();
    }
    this.manuallyDisabled.delete(ws);
    this.enabled.add(ws);
    this.failures.clear();
    this.busy = true;
    this.renderStatus();
    try {
      await kabiroRuntimeContext.prepare();
      if (ws === this.workspaceID) {
        const stale = this.peers.get(this.activeLanguage);
        if (stale && !stale.ready) this.closePeer(stale);
        this.reconcile();
      }
    } finally {
      this.busy = false;
      this.renderStatus();
    }
  }

  private reconcile() {
    const rt = readyRuntime(kabiroRuntimeContext.value);
    const ws = this.workspaceID;
    const allowed = Boolean(ws && kabiroWriteContext.allows(ws));
    if (rt && ws && rt.workspaceID === ws && allowed && !this.manuallyDisabled.has(ws))
      this.enabled.add(ws);
    if (!rt || !ws || rt.workspaceID !== ws || !allowed || !this.enabled.has(ws)) {
      this.closePeers();
      return this.renderStatus();
    }
    for (const p of this.peers.values()) if (p.attemptID !== rt.attemptID) this.closePeer(p);
    for (const m of monaco.editor.getModels()) {
      if (m.uri.scheme !== workspaceScheme || m.uri.authority !== rt.workspaceID) continue;
      const lang = languagePreset(m.getLanguageId());
      if (lang && !this.peers.has(lang) && !this.failures.has(lang))
        this.connect(rt.workspaceID, rt.attemptID, lang);
      this.watch(m);
    }
    this.renderStatus();
  }

  private connect(workspaceID: string, attemptID: string, language: KabiroLanguage) {
    const url = new URL(
      kabiroRuntimePath({ workspaceID, attemptID }, `language/${language}`),
      window.location.href,
    );
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    const connection = languageConnection(socket);
    const peer: Peer = {
      workspaceID,
      attemptID,
      language,
      socket,
      connection,
      buffers: new Map(),
      ready: false,
    };
    this.peers.set(language, peer);
    const fail = (message: string) => {
      if (this.peers.get(language) !== peer) return;
      this.failures.set(language, message);
      this.closePeer(peer);
      this.renderStatus();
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
        if (!peer.ready || this.peers.get(language) !== peer) return;
        const model = monaco.editor.getModel(monaco.Uri.parse(v.uri));
        if (
          !model ||
          !peer.buffers.has(model) ||
          (v.version !== undefined && model.getVersionId() !== v.version)
        )
          return;
        this.problems.setMarkers(new URI(v.uri), MARKER_OWNER, v.diagnostics);
      },
    );
    socket.addEventListener("close", () => window.clearTimeout(deadline), { once: true });
    socket.addEventListener(
      "open",
      () => {
        void (async () => {
          await connection.sendRequest<lsp.InitializeResult>("initialize", {
            processId: null,
            rootUri: `${workspaceScheme}://${workspaceID}/`,
            capabilities: CLIENT_CAPABILITIES,
          });
          if (this.peers.get(language) !== peer) return;
          await connection.sendNotification("initialized", {});
          window.clearTimeout(deadline);
          peer.ready = true;
          for (const model of monaco.editor.getModels()) this.watch(model);
          this.renderStatus();
        })().catch(() =>
          fail(
            "Language tools could not start. Install the project's TypeScript or Python environment, then retry.",
          ),
        );
      },
      { once: true },
    );
  }

  private watch(model: monaco.editor.ITextModel) {
    const lang = languagePreset(model.getLanguageId());
    const peer = lang ? this.peers.get(lang) : undefined;
    if (
      !lang ||
      !peer?.ready ||
      model.uri.scheme !== workspaceScheme ||
      model.uri.authority !== peer.workspaceID ||
      peer.buffers.has(model)
    )
      return;
    const uri = model.uri.toString();
    const notify = (method: string, params: unknown) =>
      void peer.connection.sendNotification(method, params).catch(() => {});
    notify("textDocument/didOpen", {
      textDocument: {
        uri,
        languageId: model.getLanguageId(),
        version: model.getVersionId(),
        text: model.getValue(),
      },
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changes = model.onDidChangeContent(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        if (!model.isDisposed() && this.peers.get(lang) === peer)
          notify("textDocument/didChange", {
            textDocument: { uri, version: model.getVersionId() },
            contentChanges: [{ text: model.getValue() }],
          });
      }, CHANGE_DEBOUNCE_MS);
    });
    const close = model.onWillDispose(() => {
      if (timer) clearTimeout(timer);
      changes.dispose();
      peer.buffers.delete(model);
      this.problems.setMarkers(new URI(uri), MARKER_OWNER, []);
      notify("textDocument/didClose", { textDocument: { uri } });
    });
    peer.buffers.set(model, {
      dispose: () => {
        if (timer) clearTimeout(timer);
        changes.dispose();
        close.dispose();
      },
    });
  }

  private async query<T>(
    model: monaco.editor.ITextModel,
    method: string,
    params: unknown,
    token: monaco.CancellationToken,
    timeout?: number,
  ) {
    const peer = this.peer(model);
    if (!peer) return undefined;
    const result = await languageRequest<T>(
      peer.connection,
      peer.socket,
      method,
      params,
      token,
      timeout,
    );
    return result != null && this.peer(model) === peer
      ? { peer, result: result as NonNullable<T> }
      : undefined;
  }

  private peer(m: monaco.editor.ITextModel) {
    const lang = languagePreset(m.getLanguageId());
    const p = lang && this.peers.get(lang);
    return p?.ready && p.workspaceID === m.uri.authority && m.uri.scheme === workspaceScheme
      ? p
      : undefined;
  }

  private closePeer(peer: Peer) {
    if (this.peers.get(peer.language) !== peer) return;
    this.peers.delete(peer.language);
    peer.connection.dispose();
    peer.socket.close();
    for (const [m, d] of peer.buffers) {
      d.dispose();
      if (!m.isDisposed()) this.problems.setMarkers(new URI(m.uri.toString()), MARKER_OWNER, []);
    }
    peer.buffers.clear();
  }

  private closePeers() {
    for (const peer of this.peers.values()) this.closePeer(peer);
  }

  resolve(uri: URI): Resource {
    if (uri.scheme !== "kabiro-language") throw new Error("Not a project dependency document");
    const peer = [...this.peers.values()].find(
      (p) =>
        p.ready &&
        p.workspaceID === uri.authority &&
        uri.path.toString().startsWith(`/${p.attemptID}/${p.language}/`),
    );
    if (!peer) throw new Error("The dependency's original Runtime Attempt is not connected.");
    return {
      uri,
      readOnly: true,
      autosaveable: false,
      dispose() {},
      readContents: async () => {
        if (this.peers.get(peer.language) !== peer)
          throw new Error("The dependency's original Runtime Attempt is not connected.");
        const result = await languageRequest<{ text: string }>(
          peer.connection,
          peer.socket,
          "kabiro/readDocument",
          { uri: uri.toString() },
        );
        if (this.peers.get(peer.language) !== peer || typeof result.text !== "string")
          throw new Error("Dependency document is unavailable.");
        return result.text;
      },
    };
  }

  private renderStatus() {
    const lang = this.activeLanguage;
    if (!this.workspaceID || !lang) {
      if (this.editors.currentEditor)
        void this.status.setElement(STATUS_ID, {
          name: "Language support",
          text: "Syntax highlighting",
          alignment: StatusBarAlignment.RIGHT,
          priority: 1,
          tooltip:
            "Project-aware completion, diagnostics, outline, references and signature help are provided for TypeScript, JavaScript and Python. This language has TextMate syntax highlighting.",
        });
      else void this.status.removeElement(STATUS_ID);
      return;
    }
    const name = lang === "python" ? "Python" : "TypeScript";
    const peer = this.peers.get(lang);
    const allowed = kabiroWriteContext.allows(this.workspaceID);
    const failure = this.failures.get(lang) ?? kabiroRuntimeContext.value?.failure;
    const working = this.busy || Boolean(peer && !peer.ready);
    void this.status.setElement(STATUS_ID, {
      name: "Project language tools",
      text: peer?.ready
        ? `${name} tools`
        : working
          ? `$(loading~spin) Preparing ${name} tools`
          : `${name} · ${failure ? "Retry tools" : "Start tools"}`,
      alignment: StatusBarAlignment.RIGHT,
      priority: 1,
      ...(!working && allowed ? { command: CMD_ID } : {}),
      tooltip:
        failure ??
        (peer?.ready
          ? "Completion, diagnostics, outline, references, signature help and Go to Definition use this Workspace's environment. Click to stop language tools without pausing compute."
          : allowed
            ? "Start project language tools. This may start or resume Workspace compute and run Project preparation. Your unsaved buffers stay in the editor."
            : "Language tools require editing control. Source files and syntax highlighting remain available."),
    });
  }

  onStop() {
    this.closePeers();
    this.dispose.dispose();
    void this.status.removeElement(STATUS_ID);
  }
}
