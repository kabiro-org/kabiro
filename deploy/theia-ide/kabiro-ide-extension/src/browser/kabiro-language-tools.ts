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
const converter = new ProtocolToMonacoConverter();
const LANGUAGES = ["typescript", "typescriptreact", "javascript", "javascriptreact", "python"];

const CK = monaco.languages.CompletionItemKind;
const COMPLETION_KINDS: readonly monaco.languages.CompletionItemKind[] = [
  CK.Text,
  CK.Method,
  CK.Function,
  CK.Constructor,
  CK.Field,
  CK.Variable,
  CK.Class,
  CK.Interface,
  CK.Module,
  CK.Property,
  CK.Unit,
  CK.Value,
  CK.Enum,
  CK.Keyword,
  CK.Snippet,
  CK.Color,
  CK.File,
  CK.Reference,
  CK.Folder,
  CK.EnumMember,
  CK.Constant,
  CK.Struct,
  CK.Event,
  CK.Operator,
  CK.TypeParameter,
];

interface ResolvedCompletionItem extends monaco.languages.CompletionItem {
  _kabiroLspItem?: lsp.CompletionItem;
  _kabiroPeer?: Peer;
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

function markdown(
  value: lsp.MarkupContent | lsp.MarkedString | undefined,
): monaco.IMarkdownString | undefined {
  if (!value) return undefined;
  if (typeof value === "string") return { value, isTrusted: false, supportHtml: false };
  if ("language" in value)
    return { value: `\`\`\`${value.language}\n${value.value}\n\`\`\``, isTrusted: false };
  return {
    value:
      value.kind === "plaintext"
        ? value.value.replace(/[\\`*_{}[\]()#+.!<>-]/g, "\\$&")
        : value.value,
    isTrusted: false,
    supportHtml: false,
  };
}

function convertSymbol(
  item: lsp.DocumentSymbol | lsp.SymbolInformation,
): monaco.languages.DocumentSymbol {
  const hierarchical = "selectionRange" in item;
  const range = converter.asRange(hierarchical ? item.range : item.location.range);
  return {
    name: item.name,
    detail: (hierarchical ? item.detail : item.containerName) ?? "",
    kind:
      item.kind >= 1 && item.kind <= 26
        ? ((item.kind - 1) as monaco.languages.SymbolKind)
        : monaco.languages.SymbolKind.Variable,
    tags: item.deprecated ? [monaco.languages.SymbolTag.Deprecated] : [],
    range,
    selectionRange: hierarchical ? converter.asRange(item.selectionRange) : range,
    ...(hierarchical ? { children: item.children?.map(convertSymbol) } : {}),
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
      if (res.scheme === "kabiro-language") {
        if (
          res.authority !== peer.workspaceID ||
          !res.path.toString().startsWith(`/${peer.attemptID}/`)
        )
          return [];
      } else if (workspaceResource(res).workspaceID !== peer.workspaceID) return [];
      return [
        {
          uri: monaco.Uri.parse(uri),
          range: converter.asRange("targetRange" in v ? v.targetSelectionRange : v.range),
        },
      ];
    } catch {
      return [];
    }
  });
}

const CLIENT_CAPABILITIES = {
  textDocument: {
    synchronization: { didSave: false },
    publishDiagnostics: { versionSupport: true },
    completion: {
      completionItem: {
        snippetSupport: true,
        documentationFormat: ["markdown", "plaintext"],
        resolveSupport: { properties: ["documentation", "detail", "additionalTextEdits"] },
      },
    },
    hover: { contentFormat: ["markdown", "plaintext"] },
    signatureHelp: { signatureInformation: { documentationFormat: ["markdown", "plaintext"] } },
    definition: { linkSupport: true },
    typeDefinition: { linkSupport: true },
    implementation: { linkSupport: true },
    references: {},
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    documentHighlight: {},
    foldingRange: {},
    inlayHint: {},
  },
  workspace: { configuration: true },
};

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
  private workspaceID: string | undefined;
  private lastReadyAttemptID: string | undefined;
  private activeLanguage: KabiroLanguage | undefined;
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
    ]);

    const doc = (m: monaco.editor.ITextModel) => ({ textDocument: { uri: m.uri.toString() } });
    const at = (m: monaco.editor.ITextModel, p: monaco.Position) => ({
      ...doc(m),
      position: { line: p.lineNumber - 1, character: p.column - 1 },
    });
    const locs = async (
      m: monaco.editor.ITextModel,
      p: monaco.Position,
      method: string,
      t: monaco.CancellationToken,
      extra?: Record<string, unknown>,
    ) => {
      const r = await this.query<lsp.Location | lsp.Location[] | lsp.LocationLink[] | null>(
        m,
        method,
        { ...at(m, p), ...extra },
        t,
      );
      return r ? mapLocations(r.peer, r.result) : undefined;
    };

    const completion: monaco.languages.CompletionItemProvider = {
      triggerCharacters: [".", '"', "'", "/", "@", "<"],
      provideCompletionItems: async (model, pos, _ctx, token) => {
        const reply = await this.query<lsp.CompletionList | lsp.CompletionItem[] | null>(
          model,
          "textDocument/completion",
          at(model, pos),
          token,
        );
        if (!reply) return undefined;
        const word = model.getWordUntilPosition(pos);
        const range = {
          startLineNumber: pos.lineNumber,
          endLineNumber: pos.lineNumber,
          startColumn: word.startColumn,
          endColumn: word.endColumn,
        };
        const items = Array.isArray(reply.result) ? reply.result : reply.result.items;
        return {
          incomplete: !Array.isArray(reply.result) && reply.result.isIncomplete,
          suggestions: items.map(
            (item): ResolvedCompletionItem => ({
              label: item.label,
              kind: COMPLETION_KINDS[(item.kind ?? 1) - 1] ?? CK.Text,
              detail: item.detail,
              documentation: markdown(item.documentation),
              sortText: item.sortText,
              filterText: item.filterText,
              insertText: item.textEdit?.newText ?? item.insertText ?? item.label,
              insertTextRules:
                item.insertTextFormat === 2
                  ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet
                  : undefined,
              range: item.textEdit
                ? converter.asRange(
                    "range" in item.textEdit ? item.textEdit.range : item.textEdit.insert,
                  )
                : range,
              additionalTextEdits: converter.asTextEdits(item.additionalTextEdits),
              _kabiroLspItem: item,
              _kabiroPeer: reply.peer,
            }),
          ),
        };
      },
      resolveCompletionItem: async (item, token) => {
        const { _kabiroPeer: peer, _kabiroLspItem: raw } = item as ResolvedCompletionItem;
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
                  converter.asTextEdits(next.additionalTextEdits) ?? item.additionalTextEdits,
              }
            : item;
        } catch {
          return item;
        }
      },
    };

    const hover: monaco.languages.HoverProvider = {
      provideHover: async (m, p, t) => {
        const r = await this.query<lsp.Hover | null>(m, "textDocument/hover", at(m, p), t);
        if (!r) return undefined;
        const list = Array.isArray(r.result.contents) ? r.result.contents : [r.result.contents];
        return {
          range: converter.asRange(r.result.range),
          contents: list.flatMap((v) => {
            const md = markdown(v);
            return md ? [md] : [];
          }),
        };
      },
    };

    const signature: monaco.languages.SignatureHelpProvider = {
      signatureHelpTriggerCharacters: ["(", ","],
      signatureHelpRetriggerCharacters: [","],
      provideSignatureHelp: async (m, p, t) => {
        const r = await this.query<lsp.SignatureHelp | null>(
          m,
          "textDocument/signatureHelp",
          at(m, p),
          t,
        );
        if (!r?.result.signatures.length) return undefined;
        return {
          value: {
            activeSignature: r.result.activeSignature ?? 0,
            activeParameter: r.result.activeParameter ?? 0,
            signatures: r.result.signatures.map((s) => ({
              label: s.label,
              documentation: markdown(s.documentation),
              activeParameter: s.activeParameter,
              parameters: (s.parameters ?? []).map((param) => ({
                label: param.label,
                documentation: markdown(param.documentation),
              })),
            })),
          },
          dispose() {},
        };
      },
    };

    const inlay: monaco.languages.InlayHintsProvider = {
      provideInlayHints: async (m, range, t) => {
        const r = await this.query<lsp.InlayHint[] | null>(
          m,
          "textDocument/inlayHint",
          {
            ...doc(m),
            range: {
              start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
              end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
            },
          },
          t,
          5_000,
        );
        return r
          ? {
              hints: r.result.map((h) => ({
                position: converter.asPosition(h.position),
                label:
                  typeof h.label === "string"
                    ? h.label
                    : h.label.map((part) => ({
                        label: part.value,
                        tooltip: markdown(part.tooltip),
                      })),
                kind: h.kind as monaco.languages.InlayHintKind | undefined,
                paddingLeft: h.paddingLeft,
                paddingRight: h.paddingRight,
                tooltip: markdown(h.tooltip),
              })),
              dispose() {},
            }
          : undefined;
      },
    };

    const symbols: monaco.languages.DocumentSymbolProvider = {
      provideDocumentSymbols: async (m, t) =>
        (
          await this.query<lsp.DocumentSymbol[] | lsp.SymbolInformation[] | null>(
            m,
            "textDocument/documentSymbol",
            doc(m),
            t,
          )
        )?.result.map(convertSymbol),
    };
    const highlights: monaco.languages.DocumentHighlightProvider = {
      provideDocumentHighlights: async (m, p, t) =>
        (
          await this.query<lsp.DocumentHighlight[] | null>(
            m,
            "textDocument/documentHighlight",
            at(m, p),
            t,
          )
        )?.result.map((e) => ({
          range: converter.asRange(e.range),
          kind: ((e.kind ?? 1) - 1) as monaco.languages.DocumentHighlightKind,
        })),
    };
    const folding: monaco.languages.FoldingRangeProvider = {
      provideFoldingRanges: async (m, _ctx, t) =>
        (
          await this.query<lsp.FoldingRange[] | null>(m, "textDocument/foldingRange", doc(m), t)
        )?.result.map((e) => ({
          start: e.startLine + 1,
          end: e.endLine + 1,
          kind: e.kind ? new monaco.languages.FoldingRangeKind(e.kind) : undefined,
        })),
    };

    for (const language of LANGUAGES) {
      const sel = { scheme: workspaceScheme, language };
      this.dispose.pushAll([
        monaco.languages.registerCompletionItemProvider(sel, completion),
        monaco.languages.registerHoverProvider(sel, hover),
        monaco.languages.registerSignatureHelpProvider(sel, signature),
        monaco.languages.registerDefinitionProvider(sel, {
          provideDefinition: (m, p, t) => locs(m, p, "textDocument/definition", t),
        }),
        monaco.languages.registerTypeDefinitionProvider(sel, {
          provideTypeDefinition: (m, p, t) => locs(m, p, "textDocument/typeDefinition", t),
        }),
        monaco.languages.registerImplementationProvider(sel, {
          provideImplementation: (m, p, t) => locs(m, p, "textDocument/implementation", t),
        }),
        monaco.languages.registerReferenceProvider(sel, {
          provideReferences: (m, p, ctx, t) =>
            locs(m, p, "textDocument/references", t, {
              context: { includeDeclaration: ctx.includeDeclaration },
            }),
        }),
        monaco.languages.registerDocumentSymbolProvider(sel, symbols),
        monaco.languages.registerDocumentHighlightProvider(sel, highlights),
        monaco.languages.registerFoldingRangeProvider(sel, folding),
        monaco.languages.registerInlayHintsProvider(sel, inlay),
      ]);
    }
    this.select();
  }

  private select() {
    const editor = this.editors.currentEditor?.editor;
    if (!editor) {
      if (this.editors.all.length === 0) this.closePeers();
      return this.renderStatus();
    }
    let workspaceID: string | undefined;
    try {
      workspaceID =
        editor.uri.scheme === "kabiro-language"
          ? editor.uri.authority
          : workspaceResource(editor.uri).workspaceID;
    } catch {}
    this.activeLanguage = languagePreset(editor.document.languageId);
    if (workspaceID !== this.workspaceID) {
      this.closePeers();
      this.workspaceID = workspaceID;
      this.lastReadyAttemptID = undefined;
      this.failures.clear();
      if (workspaceID) kabiroRuntimeContext.select(workspaceID);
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
    for (const peer of this.peers.values())
      if (peer.attemptID !== rt.attemptID) this.closePeer(peer);
    for (const model of monaco.editor.getModels()) {
      if (model.uri.scheme !== workspaceScheme || model.uri.authority !== rt.workspaceID) continue;
      const language = languagePreset(model.getLanguageId());
      if (language && !this.peers.has(language) && !this.failures.has(language))
        this.connect(rt.workspaceID, rt.attemptID, language);
      this.watch(model);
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
    const language = languagePreset(model.getLanguageId());
    const peer = language ? this.peers.get(language) : undefined;
    if (
      !language ||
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
        if (!model.isDisposed() && this.peers.get(language) === peer)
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

  private peer(model: monaco.editor.ITextModel) {
    const lang = languagePreset(model.getLanguageId());
    const p = lang && this.peers.get(lang);
    return p?.ready && p.workspaceID === model.uri.authority && model.uri.scheme === workspaceScheme
      ? p
      : undefined;
  }

  private closePeer(peer: Peer) {
    if (this.peers.get(peer.language) !== peer) return;
    this.peers.delete(peer.language);
    peer.connection.dispose();
    peer.socket.close();
    for (const [model, d] of peer.buffers) {
      d.dispose();
      if (!model.isDisposed())
        this.problems.setMarkers(new URI(model.uri.toString()), MARKER_OWNER, []);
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
    const language = this.activeLanguage;
    if (!this.workspaceID || !language) {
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
    const name = language === "python" ? "Python" : "TypeScript";
    const peer = this.peers.get(language);
    const allowed = kabiroWriteContext.allows(this.workspaceID);
    const failure = this.failures.get(language) ?? kabiroRuntimeContext.value?.failure;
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
