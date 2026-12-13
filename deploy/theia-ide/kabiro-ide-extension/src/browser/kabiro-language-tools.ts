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

const commandID = "kabiro.language-tools";
const statusID = "kabiro-language-tools";
const markerOwner = "kabiro-project-language";
const CHANGE_DEBOUNCE_MS = 180;
const converter = new ProtocolToMonacoConverter();

const CK = monaco.languages.CompletionItemKind;
// LSP CompletionItemKind (1-based) maps to Monaco's non-sequential enum values.
const completionKinds: readonly monaco.languages.CompletionItemKind[] = [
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
  // LSP SymbolKind (1..26) matches Monaco SymbolKind (0..25) 1:1.
  const kind =
    item.kind >= 1 && item.kind <= 26
      ? ((item.kind - 1) as monaco.languages.SymbolKind)
      : monaco.languages.SymbolKind.Variable;
  return {
    name: item.name,
    detail: (hierarchical ? item.detail : item.containerName) ?? "",
    kind,
    tags: item.deprecated ? [monaco.languages.SymbolTag.Deprecated] : [],
    range,
    selectionRange: hierarchical ? converter.asRange(item.selectionRange) : range,
    ...(hierarchical ? { children: item.children?.map(convertSymbol) } : {}),
  };
}

function mapLocationResults(
  peer: Peer,
  result: lsp.Location | lsp.Location[] | lsp.LocationLink[] | null,
): monaco.languages.Location[] {
  if (!result) return [];
  return (Array.isArray(result) ? result : [result]).flatMap((value) => {
    const uri = "targetUri" in value ? value.targetUri : value.uri;
    try {
      const resource = new URI(uri);
      if (resource.scheme === "kabiro-language") {
        if (
          resource.authority !== peer.workspaceID ||
          !resource.path.toString().startsWith(`/${peer.attemptID}/`)
        )
          return [];
      } else if (workspaceResource(resource).workspaceID !== peer.workspaceID) return [];
      return [
        {
          uri: monaco.Uri.parse(uri),
          range: converter.asRange(
            "targetRange" in value ? value.targetSelectionRange : value.range,
          ),
        },
      ];
    } catch {
      return [];
    }
  });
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
        { id: commandID, label: "Start or stop project language tools" },
        { execute: () => this.toggle() },
      ),
      this.editors.onCurrentEditorChanged(() => this.select()),
      kabiroRuntimeContext.subscribe((state) => {
        if (state && state.workspaceID === this.workspaceID) {
          if (["pausing", "paused", "pause-uncertain"].includes(state.state)) {
            // A compute Pause must not be undone by an already-enabled language connection.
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
      monaco.editor.onDidCreateModel((model) => this.watch(model)),
    ]);
    const locations = async (
      model: monaco.editor.ITextModel,
      position: monaco.Position,
      method: string,
      token: monaco.CancellationToken,
      extra?: Record<string, unknown>,
    ) => {
      const reply = await this.query<lsp.Location | lsp.Location[] | lsp.LocationLink[] | null>(
        model,
        method,
        { ...this.at(model, position), ...extra },
        token,
      );
      return reply ? mapLocationResults(reply.peer, reply.result) : undefined;
    };

    for (const language of [
      "typescript",
      "typescriptreact",
      "javascript",
      "javascriptreact",
      "python",
    ]) {
      const selector = { scheme: workspaceScheme, language };
      this.dispose.pushAll([
        monaco.languages.registerCompletionItemProvider(selector, {
          triggerCharacters: [".", '"', "'", "/", "@", "<"],
          provideCompletionItems: async (model, position, _context, token) => {
            const reply = await this.query<lsp.CompletionList | lsp.CompletionItem[] | null>(
              model,
              "textDocument/completion",
              this.at(model, position),
              token,
            );
            if (!reply) return undefined;
            const { peer, result } = reply;
            const word = model.getWordUntilPosition(position);
            const range = {
              startLineNumber: position.lineNumber,
              endLineNumber: position.lineNumber,
              startColumn: word.startColumn,
              endColumn: word.endColumn,
            };
            return {
              incomplete: !Array.isArray(result) && result.isIncomplete,
              suggestions: (Array.isArray(result) ? result : result.items).map(
                (item): ResolvedCompletionItem => ({
                  label: item.label,
                  kind: completionKinds[(item.kind ?? 1) - 1] ?? CK.Text,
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
                  _kabiroPeer: peer,
                  // Server commands are deliberately not forwarded.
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
              if (!next) return item;
              return {
                ...item,
                detail: next.detail ?? item.detail,
                documentation: markdown(next.documentation) ?? item.documentation,
                additionalTextEdits:
                  converter.asTextEdits(next.additionalTextEdits) ?? item.additionalTextEdits,
              };
            } catch {
              return item;
            }
          },
        }),
        monaco.languages.registerHoverProvider(selector, {
          provideHover: async (model, position, token) => {
            const reply = await this.query<lsp.Hover | null>(
              model,
              "textDocument/hover",
              this.at(model, position),
              token,
            );
            if (!reply) return undefined;
            const content = Array.isArray(reply.result.contents)
              ? reply.result.contents
              : [reply.result.contents];
            return {
              range: converter.asRange(reply.result.range),
              contents: content.flatMap((value) => {
                const converted = markdown(value);
                return converted ? [converted] : [];
              }),
            };
          },
        }),
        monaco.languages.registerSignatureHelpProvider(selector, {
          signatureHelpTriggerCharacters: ["(", ","],
          signatureHelpRetriggerCharacters: [","],
          provideSignatureHelp: async (model, position, token) => {
            const reply = await this.query<lsp.SignatureHelp | null>(
              model,
              "textDocument/signatureHelp",
              this.at(model, position),
              token,
            );
            if (!reply?.result.signatures.length) return undefined;
            const { result } = reply;
            return {
              value: {
                activeSignature: result.activeSignature ?? 0,
                activeParameter: result.activeParameter ?? 0,
                signatures: result.signatures.map((sig) => ({
                  label: sig.label,
                  documentation: markdown(sig.documentation),
                  activeParameter: sig.activeParameter,
                  parameters: (sig.parameters ?? []).map((param) => ({
                    label: param.label,
                    documentation: markdown(param.documentation),
                  })),
                })),
              },
              dispose() {},
            };
          },
        }),
        monaco.languages.registerDefinitionProvider(selector, {
          provideDefinition: (m, p, t) => locations(m, p, "textDocument/definition", t),
        }),
        monaco.languages.registerTypeDefinitionProvider(selector, {
          provideTypeDefinition: (m, p, t) => locations(m, p, "textDocument/typeDefinition", t),
        }),
        monaco.languages.registerImplementationProvider(selector, {
          provideImplementation: (m, p, t) => locations(m, p, "textDocument/implementation", t),
        }),
        monaco.languages.registerReferenceProvider(selector, {
          provideReferences: (m, p, ctx, t) =>
            locations(m, p, "textDocument/references", t, {
              context: { includeDeclaration: ctx.includeDeclaration },
            }),
        }),
        monaco.languages.registerDocumentSymbolProvider(selector, {
          provideDocumentSymbols: async (model, token) => {
            const reply = await this.query<lsp.DocumentSymbol[] | lsp.SymbolInformation[] | null>(
              model,
              "textDocument/documentSymbol",
              { textDocument: { uri: model.uri.toString() } },
              token,
            );
            return reply?.result.map(convertSymbol);
          },
        }),
        monaco.languages.registerDocumentHighlightProvider(selector, {
          provideDocumentHighlights: async (model, position, token) => {
            const reply = await this.query<lsp.DocumentHighlight[] | null>(
              model,
              "textDocument/documentHighlight",
              this.at(model, position),
              token,
            );
            return reply?.result.map((entry) => ({
              range: converter.asRange(entry.range),
              kind: ((entry.kind ?? 1) - 1) as monaco.languages.DocumentHighlightKind,
            }));
          },
        }),
        monaco.languages.registerFoldingRangeProvider(selector, {
          provideFoldingRanges: async (model, _context, token) => {
            const reply = await this.query<lsp.FoldingRange[] | null>(
              model,
              "textDocument/foldingRange",
              { textDocument: { uri: model.uri.toString() } },
              token,
            );
            return reply?.result.map((entry) => ({
              start: entry.startLine + 1,
              end: entry.endLine + 1,
              kind: entry.kind ? new monaco.languages.FoldingRangeKind(entry.kind) : undefined,
            }));
          },
        }),
        monaco.languages.registerInlayHintsProvider(selector, {
          provideInlayHints: async (model, range, token) => {
            const reply = await this.query<lsp.InlayHint[] | null>(
              model,
              "textDocument/inlayHint",
              {
                textDocument: { uri: model.uri.toString() },
                range: {
                  start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
                  end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
                },
              },
              token,
              5_000,
            );
            if (!reply) return undefined;
            return {
              hints: reply.result.map((hint) => ({
                position: converter.asPosition(hint.position),
                label:
                  typeof hint.label === "string"
                    ? hint.label
                    : hint.label.map((part) => ({
                        label: part.value,
                        tooltip: markdown(part.tooltip),
                      })),
                kind: hint.kind as monaco.languages.InlayHintKind | undefined,
                paddingLeft: hint.paddingLeft,
                paddingRight: hint.paddingRight,
                tooltip: markdown(hint.tooltip),
              })),
              dispose() {},
            };
          },
        }),
      ]);
    }
    this.select();
  }

  private select() {
    const editor = this.editors.currentEditor?.editor;
    if (!editor) {
      if (this.editors.all.length === 0) this.closePeers();
      this.renderStatus();
      return;
    }
    let workspaceID: string | undefined;
    try {
      workspaceID =
        editor &&
        (editor.uri.scheme === "kabiro-language"
          ? editor.uri.authority
          : workspaceResource(editor.uri).workspaceID);
    } catch {}
    this.activeLanguage = editor ? languagePreset(editor.document.languageId) : undefined;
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
    const workspaceID = this.workspaceID;
    if (!workspaceID || !this.activeLanguage || this.busy) return;
    if (this.peers.get(this.activeLanguage)?.ready) {
      this.enabled.delete(workspaceID);
      this.manuallyDisabled.add(workspaceID);
      this.closePeers();
      this.renderStatus();
      return;
    }
    this.manuallyDisabled.delete(workspaceID);
    this.enabled.add(workspaceID);
    this.failures.clear();
    this.busy = true;
    this.renderStatus();
    try {
      // This is the only path which may start compute, and the action names it.
      await kabiroRuntimeContext.prepare();
      if (workspaceID === this.workspaceID) {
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
    const runtime = readyRuntime(kabiroRuntimeContext.value);
    // Auto-attach when Workspace compute is already ready (never waking paused compute),
    // unless the user explicitly paused language tools for this Workspace.
    if (
      runtime &&
      this.workspaceID &&
      runtime.workspaceID === this.workspaceID &&
      kabiroWriteContext.allows(this.workspaceID) &&
      !this.manuallyDisabled.has(this.workspaceID)
    ) {
      this.enabled.add(this.workspaceID);
    }
    if (
      !runtime ||
      runtime.workspaceID !== this.workspaceID ||
      !this.workspaceID ||
      !kabiroWriteContext.allows(this.workspaceID) ||
      !this.enabled.has(this.workspaceID)
    ) {
      this.closePeers();
      this.renderStatus();
      return;
    }
    for (const peer of this.peers.values())
      if (peer.attemptID !== runtime.attemptID) this.closePeer(peer);
    for (const model of monaco.editor.getModels()) {
      if (model.uri.scheme !== workspaceScheme || model.uri.authority !== runtime.workspaceID)
        continue;
      const language = languagePreset(model.getLanguageId());
      if (language && !this.peers.has(language) && !this.failures.has(language))
        this.connect(runtime.workspaceID, runtime.attemptID, language);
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
      (value: lsp.PublishDiagnosticsParams) => {
        if (!peer.ready || this.peers.get(language) !== peer) return;
        const model = monaco.editor.getModel(monaco.Uri.parse(value.uri));
        if (
          !model ||
          !peer.buffers.has(model) ||
          (value.version !== undefined && model.getVersionId() !== value.version)
        )
          return;
        this.problems.setMarkers(new URI(value.uri), markerOwner, value.diagnostics);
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
            capabilities: {
              textDocument: {
                synchronization: { didSave: false },
                publishDiagnostics: { versionSupport: true },
                completion: {
                  completionItem: {
                    snippetSupport: true,
                    documentationFormat: ["markdown", "plaintext"],
                    resolveSupport: {
                      properties: ["documentation", "detail", "additionalTextEdits"],
                    },
                  },
                },
                hover: { contentFormat: ["markdown", "plaintext"] },
                signatureHelp: {
                  signatureInformation: { documentationFormat: ["markdown", "plaintext"] },
                },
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
            },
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
    void peer.connection
      .sendNotification("textDocument/didOpen", {
        textDocument: {
          uri,
          languageId: model.getLanguageId(),
          version: model.getVersionId(),
          text: model.getValue(),
        },
      })
      .catch(() => {});
    let changeTimer: ReturnType<typeof setTimeout> | undefined;
    const flushChange = () => {
      changeTimer = undefined;
      if (model.isDisposed() || this.peers.get(language) !== peer) return;
      void peer.connection
        .sendNotification("textDocument/didChange", {
          textDocument: { uri, version: model.getVersionId() },
          contentChanges: [{ text: model.getValue() }],
        })
        .catch(() => {});
    };
    const changes = model.onDidChangeContent(() => {
      if (changeTimer) clearTimeout(changeTimer);
      changeTimer = setTimeout(flushChange, CHANGE_DEBOUNCE_MS);
    });
    const close = model.onWillDispose(() => {
      if (changeTimer) clearTimeout(changeTimer);
      changes.dispose();
      peer.buffers.delete(model);
      this.problems.setMarkers(new URI(uri), markerOwner, []);
      void peer.connection
        .sendNotification("textDocument/didClose", { textDocument: { uri } })
        .catch(() => {});
    });
    peer.buffers.set(model, {
      dispose: () => {
        if (changeTimer) clearTimeout(changeTimer);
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
  ): Promise<{ peer: Peer; result: NonNullable<T> } | undefined> {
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
    const language = languagePreset(model.getLanguageId());
    const peer = language && this.peers.get(language);
    return peer?.ready &&
      peer.workspaceID === model.uri.authority &&
      model.uri.scheme === workspaceScheme
      ? peer
      : undefined;
  }

  private at(model: monaco.editor.ITextModel, position: monaco.Position) {
    return {
      textDocument: { uri: model.uri.toString() },
      position: { line: position.lineNumber - 1, character: position.column - 1 },
    };
  }

  private closePeer(peer: Peer) {
    if (this.peers.get(peer.language) !== peer) return;
    this.peers.delete(peer.language);
    peer.connection.dispose();
    peer.socket.close();
    for (const [model, disposable] of peer.buffers) {
      disposable.dispose();
      if (!model.isDisposed())
        this.problems.setMarkers(new URI(model.uri.toString()), markerOwner, []);
    }
    peer.buffers.clear();
  }

  private closePeers() {
    for (const peer of this.peers.values()) this.closePeer(peer);
  }

  resolve(uri: URI): Resource {
    if (uri.scheme !== "kabiro-language") throw new Error("Not a project dependency document");
    const peer = [...this.peers.values()].find(
      (peer) =>
        peer.ready &&
        peer.workspaceID === uri.authority &&
        uri.path.toString().startsWith(`/${peer.attemptID}/${peer.language}/`),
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
          {
            uri: uri.toString(),
          },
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
        void this.status.setElement(statusID, {
          name: "Language support",
          text: "Syntax highlighting",
          alignment: StatusBarAlignment.RIGHT,
          priority: 1,
          tooltip:
            "Project-aware completion, diagnostics, outline, references and signature help are provided for TypeScript, JavaScript and Python. This language has TextMate syntax highlighting.",
        });
      else void this.status.removeElement(statusID);
      return;
    }
    const name = language === "python" ? "Python" : "TypeScript";
    const peer = this.peers.get(language);
    const allowed = kabiroWriteContext.allows(this.workspaceID);
    const failure = this.failures.get(language) ?? kabiroRuntimeContext.value?.failure;
    const working = this.busy || Boolean(peer && !peer.ready);
    void this.status.setElement(statusID, {
      name: "Project language tools",
      text: peer?.ready
        ? `${name} tools`
        : working
          ? `$(loading~spin) Preparing ${name} tools`
          : `${name} · ${failure ? "Retry tools" : "Start tools"}`,
      alignment: StatusBarAlignment.RIGHT,
      priority: 1,
      ...(!working && allowed ? { command: commandID } : {}),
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
    void this.status.removeElement(statusID);
  }
}
