import type * as monaco from "monaco-editor";
import { normalizePath, type WorkspaceIDEClient } from "./ide-client";
import { detectLanguage } from "./ide-languages";

export type IDEDiagnostic = {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly source?: string | undefined;
};

export type IDESymbolItem = {
  readonly name: string;
  readonly kind: string;
  readonly line: number;
  readonly column: number;
  readonly container?: string | undefined;
};

const SYMBOL_KIND_LABELS: Readonly<Record<number, string>> = {
  5: "cls",
  6: "mth",
  7: "prop",
  10: "enum",
  11: "int",
  12: "fn",
  13: "var",
  14: "val",
  23: "str",
  26: "type",
};

type LspMessage = {
  jsonrpc?: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message?: string };
};

type LspRange = {
  start: { line: number; character: number };
  end: { line: number; character: number };
};

type LspTextEdit = {
  range: LspRange;
  newText: string;
};

type LspWorkspaceEdit = {
  changes?: Record<string, LspTextEdit[]>;
  documentChanges?: Array<{ textDocument?: { uri?: string }; edits?: LspTextEdit[] }>;
};

type LspCompletionItem = {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: unknown;
  sortText?: string;
  filterText?: string;
  insertText?: string;
  textEdit?: LspTextEdit;
  additionalTextEdits?: LspTextEdit[];
};

const COMPLETION_KINDS: Readonly<Record<number, number>> = {
  2: 0, // Method
  3: 1, // Function
  5: 3, // Field
  6: 4, // Variable
  7: 5, // Class
  8: 7, // Interface
  9: 8, // Module
  10: 9, // Property
  14: 17, // Keyword
  15: 27, // Snippet
};

const RETRY_COOLDOWN_MS = 15_000;

export const toWorkspaceURI = (wsID: string, path: string) => {
  const encoded = normalizePath(path)
    .split("/")
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  return `kabiro-workspace://${wsID}/${encoded}`;
};

const fromWorkspaceURI = (wsID: string, uri: string): string | undefined => {
  const prefix = `kabiro-workspace://${wsID}/`;
  if (!uri.startsWith(prefix)) return undefined;
  try {
    return normalizePath(
      uri
        .slice(prefix.length)
        .split("/")
        .map((seg) => decodeURIComponent(seg))
        .join("/"),
    );
  } catch {
    return undefined;
  }
};

class LanguageConnection {
  #ws: WebSocket | undefined;
  #nextID = 1;
  #ready: Promise<boolean> | undefined;
  #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  #docs = new Map<string, { version: number; languageId: string; text: string }>();
  #opened = new Set<string>();
  #changeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #closed = false;
  #retryAfter = 0;
  #everConnected = false;
  #bootFailures = 0;
  #permanentlyUnavailable = false;

  constructor(
    readonly lspId: string,
    private readonly wsID: string,
    private readonly socketURL: string,
    private readonly onDiagnostics: (path: string, diags: IDEDiagnostic[]) => void,
    private readonly onState: (
      lspId: string,
      state: "connecting" | "ready" | "unavailable",
    ) => void,
  ) {}

  get unavailable() {
    return this.#closed || this.#permanentlyUnavailable || Date.now() < this.#retryAfter;
  }

  ensureReady(): Promise<boolean> {
    if (this.unavailable) return Promise.resolve(false);
    if (this.#ready) return this.#ready;
    this.onState(this.lspId, "connecting");
    this.#ready = new Promise<boolean>((resolve) => {
      const ws = new WebSocket(this.socketURL);
      this.#ws = ws;
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (!ok) {
          this.#ready = undefined;
          if (!this.#everConnected && ++this.#bootFailures >= 2) {
            this.#permanentlyUnavailable = true;
            this.#docs.clear();
          } else {
            this.#retryAfter = Date.now() + RETRY_COOLDOWN_MS;
          }
          this.onState(this.lspId, "unavailable");
        } else {
          this.#everConnected = true;
          this.#bootFailures = 0;
          this.#retryAfter = 0;
          this.onState(this.lspId, "ready");
        }
        resolve(ok);
      };
      ws.onopen = () => {
        if (this.#ws !== ws) return;
        void this.request("initialize", {
          capabilities: {
            textDocument: {
              synchronization: { didSave: true },
              completion: {
                completionItem: {
                  snippetSupport: false,
                  documentationFormat: ["markdown", "plaintext"],
                },
              },
              hover: { contentFormat: ["markdown", "plaintext"] },
              signatureHelp: {
                signatureInformation: { documentationFormat: ["markdown", "plaintext"] },
              },
              definition: { linkSupport: true },
              documentSymbol: { hierarchicalDocumentSymbolSupport: true },
              references: {},
              rename: { prepareSupport: true },
              formatting: {},
              codeAction: {
                codeActionLiteralSupport: {
                  codeActionKind: { valueSet: ["quickfix", "refactor", "source"] },
                },
              },
              publishDiagnostics: {},
            },
          },
        })
          .then(() => {
            if (this.#ws !== ws) return;
            this.notify("initialized", {});
            for (const [uri, doc] of this.#docs) {
              this.#opened.add(uri);
              this.notify("textDocument/didOpen", {
                textDocument: {
                  uri,
                  languageId: doc.languageId,
                  version: doc.version,
                  text: doc.text,
                },
              });
            }
            done(true);
          })
          .catch(() => {
            if (this.#ws === ws) ws.close();
            done(false);
          });
      };
      ws.onmessage = (ev) => {
        if (this.#ws === ws && typeof ev.data === "string") this.handleMessage(ev.data);
      };
      ws.onerror = () => {
        if (this.#ws === ws) done(false);
      };
      ws.onclose = () => {
        if (this.#ws !== ws) return;
        this.#opened.clear();
        for (const p of this.#pending.values()) p.reject(new Error("LSP closed"));
        this.#pending.clear();
        if (!settled) done(false);
        else if (!this.#closed) {
          this.#ready = undefined;
          this.#retryAfter = Date.now() + RETRY_COOLDOWN_MS;
          this.onState(this.lspId, "unavailable");
        }
      };
    });
    return this.#ready;
  }

  private handleMessage(rawText: string) {
    let msg: LspMessage;
    try {
      msg = JSON.parse(rawText) as LspMessage;
    } catch {
      return;
    }
    if (typeof msg.id === "number" && this.#pending.has(msg.id)) {
      const p = this.#pending.get(msg.id);
      this.#pending.delete(msg.id);
      if (msg.error) p?.reject(new Error(msg.error.message ?? "LSP error"));
      else p?.resolve(msg.result);
      return;
    }
    if (msg.method !== "textDocument/publishDiagnostics" || !msg.params) return;
    const uri = typeof msg.params["uri"] === "string" ? msg.params["uri"] : "";
    const path = fromWorkspaceURI(this.wsID, uri);
    if (!path) return;
    const raw = Array.isArray(msg.params["diagnostics"])
      ? (msg.params["diagnostics"] as Array<{
          range: LspRange;
          severity?: number;
          message?: string;
          source?: string;
        }>)
      : [];
    this.onDiagnostics(
      path,
      raw.map((d) => ({
        path,
        line: (d.range?.start?.line ?? 0) + 1,
        column: (d.range?.start?.character ?? 0) + 1,
        endLine: (d.range?.end?.line ?? d.range?.start?.line ?? 0) + 1,
        endColumn: (d.range?.end?.character ?? d.range?.start?.character ?? 0) + 1,
        severity: d.severity === 1 ? "error" : d.severity === 2 ? "warning" : "info",
        message: d.message ?? "",
        source: d.source,
      })),
    );
  }

  private send(payload: Record<string, unknown>) {
    if (this.#ws?.readyState === WebSocket.OPEN) {
      this.#ws.send(JSON.stringify({ jsonrpc: "2.0", ...payload }));
    }
  }

  notify(method: string, params: Record<string, unknown>) {
    this.send({ method, params });
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.#ws?.readyState !== WebSocket.OPEN) return Promise.reject(new Error("LSP not open"));
    const id = this.#nextID++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending.delete(id)) reject(new Error("LSP request timed out"));
      }, 10_000);
      this.#pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.send({ id, method, params });
    });
  }

  async syncOpen(path: string, languageId: string, text: string) {
    if (this.#closed || this.#permanentlyUnavailable) return;
    const uri = toWorkspaceURI(this.wsID, path);
    const prev = this.#docs.get(uri);
    const version = (prev?.version ?? 0) + 1;
    this.#docs.set(uri, { version, languageId, text });
    if (!(await this.ensureReady())) return;
    const current = this.#docs.get(uri);
    if (!current) return;
    if (this.#opened.has(uri)) {
      if (prev) {
        this.notify("textDocument/didChange", {
          textDocument: { uri, version: current.version },
          contentChanges: [{ text: current.text }],
        });
      }
      return;
    }
    this.#opened.add(uri);
    this.notify("textDocument/didOpen", {
      textDocument: {
        uri,
        languageId: current.languageId,
        version: current.version,
        text: current.text,
      },
    });
  }

  flushChange(uri: string) {
    const timer = this.#changeTimers.get(uri);
    if (!timer) return;
    clearTimeout(timer);
    this.#changeTimers.delete(uri);
    const doc = this.#docs.get(uri);
    if (!doc || !this.#opened.has(uri)) return;
    this.notify("textDocument/didChange", {
      textDocument: { uri, version: doc.version },
      contentChanges: [{ text: doc.text }],
    });
  }

  syncChange(path: string, text: string) {
    const uri = toWorkspaceURI(this.wsID, path);
    const prev = this.#docs.get(uri);
    if (!prev) return;
    prev.version += 1;
    prev.text = text;
    if (!this.#opened.has(uri)) {
      if (!this.unavailable) void this.ensureReady();
      return;
    }
    clearTimeout(this.#changeTimers.get(uri));
    this.#changeTimers.set(
      uri,
      setTimeout(() => this.flushChange(uri), 150),
    );
  }

  syncSave(path: string) {
    const uri = toWorkspaceURI(this.wsID, path);
    this.flushChange(uri);
    if (this.#opened.has(uri)) this.notify("textDocument/didSave", { textDocument: { uri } });
  }

  syncClose(path: string) {
    const uri = toWorkspaceURI(this.wsID, path);
    clearTimeout(this.#changeTimers.get(uri));
    this.#changeTimers.delete(uri);
    this.#docs.delete(uri);
    if (!this.#opened.delete(uri)) return;
    this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  close() {
    this.#closed = true;
    for (const timer of this.#changeTimers.values()) clearTimeout(timer);
    this.#changeTimers.clear();
    this.#opened.clear();
    this.#ws?.close();
    this.#ws = undefined;
    for (const p of this.#pending.values()) p.reject(new Error("LSP disposed"));
    this.#pending.clear();
  }
}

function formatHoverContents(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((c) => (typeof c === "string" ? c : String((c as { value?: unknown }).value ?? "")))
      .filter(Boolean)
      .join("\n\n");
  }
  if (typeof raw === "object" && raw !== null && "value" in raw) {
    return String((raw as { value: unknown }).value);
  }
  return "";
}

function toMonacoRange(rng: LspRange): monaco.IRange {
  return {
    startLineNumber: rng.start.line + 1,
    startColumn: rng.start.character + 1,
    endLineNumber: rng.end.line + 1,
    endColumn: rng.end.character + 1,
  };
}

function mapWorkspaceEdit(
  m: typeof monaco,
  workspaceID: string,
  edit: LspWorkspaceEdit | null | undefined,
): monaco.languages.WorkspaceEdit | null {
  if (!edit) return null;
  const edits: monaco.languages.IWorkspaceTextEdit[] = [];
  const pushEdits = (uriStr: string, list: readonly LspTextEdit[]) => {
    const path = fromWorkspaceURI(workspaceID, uriStr);
    if (!path) return;
    const resource = m.Uri.parse(toWorkspaceURI(workspaceID, path));
    for (const te of list) {
      edits.push({
        resource,
        versionId: undefined,
        textEdit: { range: toMonacoRange(te.range), text: te.newText },
      });
    }
  };
  if (edit.changes) {
    for (const [uriStr, list] of Object.entries(edit.changes)) {
      if (Array.isArray(list)) pushEdits(uriStr, list);
    }
  }
  if (Array.isArray(edit.documentChanges)) {
    for (const change of edit.documentChanges) {
      if (change.textDocument?.uri && Array.isArray(change.edits)) {
        pushEdits(change.textDocument.uri, change.edits);
      }
    }
  }
  return edits.length > 0 ? { edits } : null;
}

function mapCodeActions(
  m: typeof monaco,
  workspaceID: string,
  res: Array<{
    title?: string;
    kind?: string;
    edit?: LspWorkspaceEdit;
    isPreferred?: boolean;
  }> | null,
): monaco.languages.CodeAction[] {
  const actions: monaco.languages.CodeAction[] = [];
  for (const item of Array.isArray(res) ? res : []) {
    if (!item.title || !item.edit) continue;
    const mapped = mapWorkspaceEdit(m, workspaceID, item.edit);
    if (!mapped) continue;
    actions.push({
      title: item.title,
      ...(item.kind ? { kind: item.kind } : {}),
      ...(item.isPreferred ? { isPreferred: true } : {}),
      edit: mapped,
    });
  }
  return actions;
}

function mapCompletionItems(
  items: readonly LspCompletionItem[],
  defaultRange: monaco.IRange,
): monaco.languages.CompletionItem[] {
  const sorted = [...items].sort((a, b) =>
    (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label),
  );
  return sorted.slice(0, 200).map((it) => {
    const doc = formatHoverContents(it.documentation);
    return {
      label: it.label,
      kind: (COMPLETION_KINDS[it.kind ?? 0] ?? 18) as monaco.languages.CompletionItemKind,
      insertText: it.textEdit?.newText ?? it.insertText ?? it.label,
      range: it.textEdit ? toMonacoRange(it.textEdit.range) : defaultRange,
      ...(it.detail !== undefined ? { detail: it.detail } : {}),
      ...(doc ? { documentation: { value: doc } } : {}),
      ...(it.sortText !== undefined ? { sortText: it.sortText } : {}),
      ...(it.filterText !== undefined ? { filterText: it.filterText } : {}),
      ...(it.additionalTextEdits?.length
        ? {
            additionalTextEdits: it.additionalTextEdits.map((te) => ({
              range: toMonacoRange(te.range),
              text: te.newText,
            })),
          }
        : {}),
    };
  });
}

type RawLspSymbol = {
  name?: string;
  kind?: number;
  selectionRange?: LspRange;
  range?: LspRange;
  location?: { range?: LspRange };
  containerName?: string;
  children?: RawLspSymbol[];
};

function flattenSymbols(nodes: readonly RawLspSymbol[], out: IDESymbolItem[], container?: string) {
  for (const node of nodes) {
    if (out.length >= 200) return;
    if (typeof node.name === "string" && node.name.trim()) {
      const rng = node.selectionRange ?? node.range ?? node.location?.range;
      out.push({
        name: node.name,
        kind: SYMBOL_KIND_LABELS[node.kind ?? 0] ?? "sym",
        line: (rng?.start.line ?? 0) + 1,
        column: (rng?.start.character ?? 0) + 1,
        ...(container || node.containerName ? { container: container ?? node.containerName } : {}),
      });
    }
    if (Array.isArray(node.children) && node.children.length > 0) {
      flattenSymbols(node.children, out, node.name);
    }
  }
}

function mapDefinitionLocations(
  m: typeof monaco,
  workspaceID: string,
  res:
    | { uri?: string; targetUri?: string; range?: LspRange; targetSelectionRange?: LspRange }
    | Array<{ uri?: string; targetUri?: string; range?: LspRange; targetSelectionRange?: LspRange }>
    | null,
): monaco.languages.Location[] {
  const list = Array.isArray(res) ? res : res ? [res] : [];
  const out: monaco.languages.Location[] = [];
  for (const loc of list) {
    const uriStr = loc.targetUri ?? loc.uri;
    const rng = loc.targetSelectionRange ?? loc.range;
    const targetPath = uriStr ? fromWorkspaceURI(workspaceID, uriStr) : undefined;
    if (!uriStr || !rng || !targetPath) continue;
    out.push({
      uri: m.Uri.parse(toWorkspaceURI(workspaceID, targetPath)),
      range: toMonacoRange(rng),
    });
  }
  return out;
}

export function createIDELspManager(options: {
  monaco: typeof monaco;
  client: WorkspaceIDEClient;
  getAttemptID: () => string | null;
  onDiagnosticsChange: (all: IDEDiagnostic[]) => void;
  onStatusChange: (statuses: Record<string, "connecting" | "ready" | "unavailable">) => void;
  onOpenLocation: (path: string, line: number, column: number) => void;
}) {
  const { monaco: m, client } = options;
  const connections = new Map<string, LanguageConnection>();
  const diagnosticsByPath = new Map<string, IDEDiagnostic[]>();
  const statuses: Record<string, "connecting" | "ready" | "unavailable"> = {};
  const disposables: monaco.IDisposable[] = [];
  const registeredMonacoLangs = new Set<string>();

  const ownsModel = (model: monaco.editor.ITextModel): string | undefined => {
    if (model.uri.scheme !== "kabiro-workspace" || model.uri.authority !== client.workspaceID)
      return undefined;
    const path = fromWorkspaceURI(client.workspaceID, model.uri.toString());
    return path ? toWorkspaceURI(client.workspaceID, path) : undefined;
  };

  // Handle Cmd+Click / F12 Go-to-Definition into another workspace file cleanly
  disposables.push(
    m.editor.registerEditorOpener({
      openCodeEditor(_source, resource, selectionOrPosition) {
        if (resource.scheme !== "kabiro-workspace" || resource.authority !== client.workspaceID)
          return false;
        const targetPath = fromWorkspaceURI(client.workspaceID, resource.toString());
        if (!targetPath) return false;
        const line =
          selectionOrPosition && "startLineNumber" in selectionOrPosition
            ? selectionOrPosition.startLineNumber
            : selectionOrPosition && "lineNumber" in selectionOrPosition
              ? selectionOrPosition.lineNumber
              : 1;
        const column =
          selectionOrPosition && "startColumn" in selectionOrPosition
            ? selectionOrPosition.startColumn
            : selectionOrPosition && "column" in selectionOrPosition
              ? selectionOrPosition.column
              : 1;
        options.onOpenLocation(targetPath, line, column);
        return true;
      },
    }),
  );

  const emitDiagnostics = () => {
    const all: IDEDiagnostic[] = [];
    for (const list of diagnosticsByPath.values()) all.push(...list);
    options.onDiagnosticsChange(all);
  };

  const applyMarkers = (path: string, diags: IDEDiagnostic[]) => {
    diagnosticsByPath.set(path, diags);
    emitDiagnostics();
    const uri = m.Uri.parse(toWorkspaceURI(client.workspaceID, path));
    const model = m.editor.getModel(uri);
    if (!model) return;
    m.editor.setModelMarkers(
      model,
      "kabiro-lsp",
      diags.map((d) => ({
        startLineNumber: d.line,
        startColumn: d.column,
        endLineNumber: d.endLine,
        endColumn: d.endLine === d.line ? Math.max(d.endColumn, d.column + 1) : d.endColumn,
        message: d.source ? `[${d.source}] ${d.message}` : d.message,
        severity:
          d.severity === "error"
            ? m.MarkerSeverity.Error
            : d.severity === "warning"
              ? m.MarkerSeverity.Warning
              : m.MarkerSeverity.Info,
      })),
    );
  };

  const getConnection = (lspId: string): LanguageConnection | undefined => {
    const attemptID = options.getAttemptID();
    if (!attemptID) return undefined;
    let conn = connections.get(lspId);
    if (!conn) {
      conn = new LanguageConnection(
        lspId,
        client.workspaceID,
        client.languageSocketURL(attemptID, lspId),
        applyMarkers,
        (id, state) => {
          statuses[id] = state;
          options.onStatusChange({ ...statuses });
        },
      );
      connections.set(lspId, conn);
    }
    return conn;
  };

  const readyConnection = async (lspId: string): Promise<LanguageConnection | undefined> => {
    const conn = connections.get(lspId);
    if (!conn || conn.unavailable) return undefined;
    return (await conn.ensureReady()) ? conn : undefined;
  };

  const lspModelRequest = async <T>(
    lspId: string,
    model: monaco.editor.ITextModel,
    method: string,
    params: Record<string, unknown>,
  ): Promise<T | null> => {
    const uri = ownsModel(model);
    if (!uri) return null;
    const conn = await readyConnection(lspId);
    if (!conn) return null;
    conn.flushChange(uri);
    return (await conn
      .request(method, { textDocument: { uri }, ...params })
      .catch(() => null)) as T | null;
  };

  const lspPosRequest = <T>(
    lspId: string,
    model: monaco.editor.ITextModel,
    pos: monaco.Position,
    method: string,
    extra?: Record<string, unknown>,
  ) =>
    lspModelRequest<T>(lspId, model, method, {
      position: { line: pos.lineNumber - 1, character: pos.column - 1 },
      ...extra,
    });

  const ensureProviders = (monacoId: string, lspId: string) => {
    const key = `${monacoId}:${lspId}`;
    if (registeredMonacoLangs.has(key)) return;
    registeredMonacoLangs.add(key);

    disposables.push(
      m.languages.registerHoverProvider(monacoId, {
        provideHover: async (model, pos) => {
          const res = await lspPosRequest<{ contents?: unknown }>(
            lspId,
            model,
            pos,
            "textDocument/hover",
          );
          const value = res?.contents ? formatHoverContents(res.contents) : "";
          return value ? { contents: [{ value }] } : null;
        },
      }),
      m.languages.registerCompletionItemProvider(monacoId, {
        triggerCharacters: [".", "/", ":", "<", '"', "'", "@"],
        provideCompletionItems: async (model, pos) => {
          const res = await lspPosRequest<{ items?: LspCompletionItem[] } | LspCompletionItem[]>(
            lspId,
            model,
            pos,
            "textDocument/completion",
          );
          if (!res) return { suggestions: [] };
          const items = Array.isArray(res) ? res : (res.items ?? []);
          const word = model.getWordUntilPosition(pos);
          return {
            suggestions: mapCompletionItems(items, {
              startLineNumber: pos.lineNumber,
              endLineNumber: pos.lineNumber,
              startColumn: word.startColumn,
              endColumn: word.endColumn,
            }),
          };
        },
      }),
      m.languages.registerSignatureHelpProvider(monacoId, {
        signatureHelpTriggerCharacters: ["(", ","],
        provideSignatureHelp: async (model, pos) => {
          const res = await lspPosRequest<{
            signatures?: Array<{
              label: string;
              documentation?: unknown;
              parameters?: Array<{ label: string | [number, number]; documentation?: unknown }>;
            }>;
            activeSignature?: number;
            activeParameter?: number;
          }>(lspId, model, pos, "textDocument/signatureHelp");
          if (!res?.signatures?.length) return null;
          return {
            value: {
              signatures: res.signatures.map((s) => ({
                label: s.label,
                documentation: formatHoverContents(s.documentation),
                parameters: (s.parameters ?? []).map((p) => ({
                  label: p.label,
                  documentation: formatHoverContents(p.documentation),
                })),
              })),
              activeSignature: res.activeSignature ?? 0,
              activeParameter: res.activeParameter ?? 0,
            },
            dispose() {},
          };
        },
      }),
      m.languages.registerDefinitionProvider(monacoId, {
        provideDefinition: async (model, pos) => {
          const res = await lspPosRequest<
            | {
                uri?: string;
                targetUri?: string;
                range?: LspRange;
                targetSelectionRange?: LspRange;
              }
            | Array<{
                uri?: string;
                targetUri?: string;
                range?: LspRange;
                targetSelectionRange?: LspRange;
              }>
          >(lspId, model, pos, "textDocument/definition");
          return res ? mapDefinitionLocations(m, client.workspaceID, res) : null;
        },
      }),
      m.languages.registerReferenceProvider(monacoId, {
        provideReferences: async (model, pos, ctx) => {
          const res = await lspPosRequest<Array<{ uri?: string; range?: LspRange }>>(
            lspId,
            model,
            pos,
            "textDocument/references",
            { context: { includeDeclaration: ctx.includeDeclaration } },
          );
          return res ? mapDefinitionLocations(m, client.workspaceID, res) : [];
        },
      }),
      m.languages.registerRenameProvider(monacoId, {
        resolveRenameLocation: async (model, pos) => {
          const res = await lspPosRequest<{
            range?: LspRange;
            placeholder?: string;
            start?: { line: number; character: number };
            end?: { line: number; character: number };
          }>(lspId, model, pos, "textDocument/prepareRename");
          const rng =
            res?.range ?? (res?.start && res?.end ? { start: res.start, end: res.end } : null);
          if (!rng) return null;
          const monacoRng = toMonacoRange(rng);
          return { range: monacoRng, text: res?.placeholder ?? model.getValueInRange(monacoRng) };
        },
        provideRenameEdits: async (model, pos, newName) =>
          mapWorkspaceEdit(
            m,
            client.workspaceID,
            await lspPosRequest<LspWorkspaceEdit>(lspId, model, pos, "textDocument/rename", {
              newName,
            }),
          ),
      }),
      m.languages.registerDocumentFormattingEditProvider(monacoId, {
        provideDocumentFormattingEdits: async (model, opts) => {
          const res = await lspModelRequest<LspTextEdit[]>(
            lspId,
            model,
            "textDocument/formatting",
            { options: { tabSize: opts.tabSize, insertSpaces: opts.insertSpaces } },
          );
          return Array.isArray(res)
            ? res.map((te) => ({ range: toMonacoRange(te.range), text: te.newText }))
            : [];
        },
      }),
      m.languages.registerCodeActionProvider(monacoId, {
        provideCodeActions: async (model, range, ctx) => {
          const res = await lspModelRequest<
            Array<{
              title?: string;
              kind?: string;
              edit?: LspWorkspaceEdit;
              isPreferred?: boolean;
            }>
          >(lspId, model, "textDocument/codeAction", {
            range: {
              start: { line: range.startLineNumber - 1, character: range.startColumn - 1 },
              end: { line: range.endLineNumber - 1, character: range.endColumn - 1 },
            },
            context: {
              diagnostics: ctx.markers.map((mk) => ({
                range: {
                  start: { line: mk.startLineNumber - 1, character: mk.startColumn - 1 },
                  end: { line: mk.endLineNumber - 1, character: mk.endColumn - 1 },
                },
                message: mk.message,
              })),
            },
          });
          return { actions: mapCodeActions(m, client.workspaceID, res), dispose() {} };
        },
      }),
    );
  };

  return {
    openDocument(
      path: string,
      monacoId: string,
      lspId: string | undefined,
      content: string,
      lspLanguageId?: string,
    ) {
      if (!lspId) return;
      ensureProviders(monacoId, lspId);
      const conn = getConnection(lspId);
      void conn?.syncOpen(path, lspLanguageId ?? monacoId, content);
      const existing = diagnosticsByPath.get(path);
      if (existing) applyMarkers(path, existing);
    },

    changeDocument(path: string, lspId: string | undefined, content: string) {
      if (!lspId) return;
      connections.get(lspId)?.syncChange(path, content);
    },

    saveDocument(path: string, lspId: string | undefined) {
      if (!lspId) return;
      connections.get(lspId)?.syncSave(path);
    },

    closeDocument(path: string, lspId: string | undefined) {
      if (!lspId) return;
      connections.get(lspId)?.syncClose(path);
      if (diagnosticsByPath.delete(path)) emitDiagnostics();
    },

    async getDocumentSymbols(path: string, lspId: string | undefined): Promise<IDESymbolItem[]> {
      if (!lspId) return [];
      const conn = await readyConnection(lspId);
      if (!conn) return [];
      const uri = toWorkspaceURI(client.workspaceID, path);
      conn.flushChange(uri);
      const raw = (await conn
        .request("textDocument/documentSymbol", { textDocument: { uri } })
        .catch(() => null)) as RawLspSymbol[] | null;
      if (!Array.isArray(raw)) return [];
      const out: IDESymbolItem[] = [];
      flattenSymbols(raw, out);
      return out;
    },

    reset() {
      for (const conn of connections.values()) conn.close();
      connections.clear();
      diagnosticsByPath.clear();
      for (const k of Object.keys(statuses)) delete statuses[k];
      options.onStatusChange({});
      for (const model of m.editor.getModels()) {
        if (model.uri.scheme === "kabiro-workspace" && model.uri.authority === client.workspaceID) {
          m.editor.setModelMarkers(model, "kabiro-lsp", []);
        }
      }
      emitDiagnostics();
    },

    restart(lspId?: string) {
      const targets = lspId ? [lspId] : Array.from(connections.keys());
      const targetSet = new Set(targets);
      for (const id of targets) {
        const conn = connections.get(id);
        if (conn) {
          conn.close();
          connections.delete(id);
        }
        delete statuses[id];
      }
      for (const path of Array.from(diagnosticsByPath.keys())) {
        if (!lspId || targetSet.has(detectLanguage(path).lspId ?? "")) {
          diagnosticsByPath.delete(path);
          const uri = m.Uri.parse(toWorkspaceURI(client.workspaceID, path));
          const model = m.editor.getModel(uri);
          if (model) m.editor.setModelMarkers(model, "kabiro-lsp", []);
        }
      }
      emitDiagnostics();
      options.onStatusChange({ ...statuses });
    },

    dispose() {
      this.reset();
      for (const d of disposables) d.dispose();
      disposables.length = 0;
    },
  };
}

export type IDELspManager = ReturnType<typeof createIDELspManager>;
