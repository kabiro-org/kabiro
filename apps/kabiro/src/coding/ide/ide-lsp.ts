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
export type IDEWorkspaceSymbolItem = IDESymbolItem & { readonly path: string };

type LspPos = { line: number; character: number };
type LspRange = { start: LspPos; end: LspPos };
type LspEdit = { range: LspRange; newText: string };
type LspWsEdit = {
  changes?: Record<string, LspEdit[]>;
  documentChanges?: Array<{ textDocument?: { uri?: string }; edits?: LspEdit[] }>;
};
type LspLoc = {
  uri?: string;
  targetUri?: string;
  range?: LspRange;
  targetSelectionRange?: LspRange;
};
type LspComp = {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: unknown;
  sortText?: string;
  filterText?: string;
  insertText?: string;
  insertTextFormat?: number;
  textEdit?: LspEdit;
  additionalTextEdits?: LspEdit[];
};
type RawSym = {
  name?: string;
  kind?: number;
  selectionRange?: LspRange;
  range?: LspRange;
  location?: { uri?: string; range?: LspRange };
  containerName?: string;
  children?: RawSym[];
};
type LspStatus = "connecting" | "ready" | "unavailable";
export type LspTextChange = {
  readonly range: {
    readonly startLineNumber: number;
    readonly startColumn: number;
    readonly endLineNumber: number;
    readonly endColumn: number;
  };
  readonly text: string;
};
type LspIncrementalChange = { range: LspRange; text: string };
type DocEntry = {
  version: number;
  languageId: string;
  path: string;
  opened?: boolean;
  pendingChanges?: LspIncrementalChange[] | null | undefined;
  timer?: ReturnType<typeof setTimeout> | undefined;
};

const SYM_KINDS: Record<number, string> = {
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
const COMP_KINDS: Record<number, number> = {
  2: 0,
  3: 1,
  5: 3,
  6: 4,
  7: 5,
  8: 7,
  9: 8,
  10: 9,
  14: 17,
  15: 27,
};
const CAPS = {
  textDocument: {
    synchronization: { didSave: true },
    completion: {
      completionItem: { snippetSupport: true, documentationFormat: ["markdown", "plaintext"] },
    },
    hover: { contentFormat: ["markdown", "plaintext"] },
    signatureHelp: { signatureInformation: { documentationFormat: ["markdown", "plaintext"] } },
    definition: { linkSupport: true },
    documentSymbol: { hierarchicalDocumentSymbolSupport: true },
    references: {},
    documentHighlight: {},
    rename: { prepareSupport: true },
    formatting: {},
    rangeFormatting: {},
    onTypeFormatting: {},
    codeAction: {
      codeActionLiteralSupport: {
        codeActionKind: { valueSet: ["quickfix", "refactor", "source"] },
      },
    },
    publishDiagnostics: {},
  },
  workspace: { symbol: {} },
};

export const toWorkspaceURI = (wsID: string, path: string) =>
  `kabiro-workspace://${wsID}/${normalizePath(path).split("/").filter(Boolean).map(encodeURIComponent).join("/")}`;

const fromWorkspaceURI = (wsID: string, uri: string) => {
  const prefix = `kabiro-workspace://${wsID}/`;
  if (!uri.startsWith(prefix)) return undefined;
  try {
    return normalizePath(uri.slice(prefix.length).split("/").map(decodeURIComponent).join("/"));
  } catch {
    return undefined;
  }
};

const toRange = (r: LspRange): monaco.IRange => ({
  startLineNumber: r.start.line + 1,
  startColumn: r.start.character + 1,
  endLineNumber: r.end.line + 1,
  endColumn: r.end.character + 1,
});
const toLspRange = (r: monaco.IRange): LspRange => ({
  start: { line: r.startLineNumber - 1, character: r.startColumn - 1 },
  end: { line: r.endLineNumber - 1, character: r.endColumn - 1 },
});
const toMarkup = (raw: unknown): string =>
  typeof raw === "string"
    ? raw
    : Array.isArray(raw)
      ? raw.map(toMarkup).filter(Boolean).join("\n\n")
      : typeof raw === "object" && raw !== null && "value" in raw
        ? String((raw as { value: unknown }).value)
        : "";

function mapWsEdit(m: typeof monaco, prefix: string, edit: LspWsEdit | null | undefined) {
  if (!edit) return null;
  const edits: monaco.languages.IWorkspaceTextEdit[] = [];
  const push = (uri: string, list?: readonly LspEdit[]) => {
    if (!uri.startsWith(prefix) || !Array.isArray(list)) return;
    const resource = m.Uri.parse(uri);
    for (const te of list)
      edits.push({
        resource,
        versionId: undefined,
        textEdit: { range: toRange(te.range), text: te.newText },
      });
  };
  for (const [u, l] of Object.entries(edit.changes ?? {})) push(u, l);
  for (const c of edit.documentChanges ?? [])
    if (c.textDocument?.uri) push(c.textDocument.uri, c.edits);
  return edits.length ? { edits } : null;
}

const mapLocs = (m: typeof monaco, prefix: string, res: LspLoc | LspLoc[] | null) =>
  (Array.isArray(res) ? res : res ? [res] : []).flatMap((l) => {
    const [uri, rng] = [l.targetUri ?? l.uri, l.targetSelectionRange ?? l.range];
    return uri?.startsWith(prefix) && rng ? [{ uri: m.Uri.parse(uri), range: toRange(rng) }] : [];
  });

export const mapCompItems = (
  m: Pick<typeof monaco, "languages">,
  items: readonly LspComp[],
  defRange: monaco.IRange,
): monaco.languages.CompletionList => ({
  suggestions: [...items]
    .sort((a, b) => (a.sortText ?? a.label).localeCompare(b.sortText ?? b.label))
    .slice(0, 200)
    .map((it): monaco.languages.CompletionItem => {
      const doc = toMarkup(it.documentation);
      return {
        label: it.label,
        kind: (COMP_KINDS[it.kind ?? 0] ?? 18) as monaco.languages.CompletionItemKind,
        insertText: it.textEdit?.newText ?? it.insertText ?? it.label,
        ...(it.insertTextFormat === 2
          ? { insertTextRules: m.languages.CompletionItemInsertTextRule.InsertAsSnippet }
          : {}),
        range: it.textEdit ? toRange(it.textEdit.range) : defRange,
        ...(it.detail !== undefined ? { detail: it.detail } : {}),
        ...(doc ? { documentation: { value: doc } } : {}),
        ...(it.sortText !== undefined ? { sortText: it.sortText } : {}),
        ...(it.filterText !== undefined ? { filterText: it.filterText } : {}),
        ...(it.additionalTextEdits?.length
          ? {
              additionalTextEdits: it.additionalTextEdits.map((te) => ({
                range: toRange(te.range),
                text: te.newText,
              })),
            }
          : {}),
      };
    }),
});

const mapCodeActions = (
  m: typeof monaco,
  prefix: string,
  res: Array<{ title?: string; kind?: string; edit?: LspWsEdit; isPreferred?: boolean }> | null,
) => ({
  actions: (Array.isArray(res) ? res : []).flatMap((it): monaco.languages.CodeAction[] => {
    const edit = it.title && it.edit ? mapWsEdit(m, prefix, it.edit) : null;
    return edit && it.title
      ? [
          {
            title: it.title,
            ...(it.kind ? { kind: it.kind } : {}),
            ...(it.isPreferred ? { isPreferred: true } : {}),
            edit,
          },
        ]
      : [];
  }),
  dispose() {},
});

function flattenSymbols(nodes: readonly RawSym[], out: IDESymbolItem[], container?: string) {
  for (const n of nodes) {
    if (out.length >= 200) return;
    if (typeof n.name === "string" && n.name.trim()) {
      const r = n.selectionRange ?? n.range ?? n.location?.range;
      out.push({
        name: n.name,
        kind: SYM_KINDS[n.kind ?? 0] ?? "sym",
        line: (r?.start.line ?? 0) + 1,
        column: (r?.start.character ?? 0) + 1,
        ...(container || n.containerName ? { container: container ?? n.containerName } : {}),
      });
    }
    if (n.children?.length) flattenSymbols(n.children, out, n.name);
  }
}

class LanguageConnection {
  ws: WebSocket | undefined;
  ready: Promise<boolean> | undefined;
  nextID = 1;
  pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  docs = new Map<string, DocEntry>();
  closed = false;
  retryAfter = 0;
  incrementalSync = false;

  constructor(
    readonly lspId: string,
    private readonly wsID: string,
    private readonly socketURL: string,
    private readonly getContent: (path: string) => string,
    private readonly onDiags: (path: string, diags: IDEDiagnostic[]) => void,
    private readonly onState: (id: string, st: LspStatus) => void,
  ) {}

  get unavailable() {
    return this.closed || Date.now() < this.retryAfter;
  }

  private rejectPending(msg: string) {
    for (const p of this.pending.values()) p.reject(new Error(msg));
    this.pending.clear();
  }

  private sendOpen(uri: string, doc: DocEntry) {
    clearTimeout(doc.timer);
    doc.timer = undefined;
    doc.opened = true;
    doc.pendingChanges = undefined;
    this.notify("textDocument/didOpen", {
      textDocument: {
        uri,
        version: doc.version,
        languageId: doc.languageId,
        text: this.getContent(doc.path),
      },
    });
  }

  private sendChange(uri: string, doc: DocEntry) {
    const changes =
      this.incrementalSync && doc.pendingChanges?.length
        ? doc.pendingChanges
        : [{ text: this.getContent(doc.path) }];
    doc.pendingChanges = undefined;
    this.notify("textDocument/didChange", {
      textDocument: { uri, version: doc.version },
      contentChanges: changes,
    });
  }

  ensureReady(): Promise<boolean> {
    if (this.unavailable) return Promise.resolve(false);
    if (this.ready) return this.ready;
    this.onState(this.lspId, "connecting");
    const { promise, resolve } = Promise.withResolvers<boolean>();
    this.ready = promise;
    const ws = new WebSocket(this.socketURL);
    this.ws = ws;
    ws.onopen = () =>
      this.ws === ws &&
      void this.request("initialize", { capabilities: CAPS })
        .then((res) => {
          if (this.ws !== ws) return;
          const sync = (
            res as { capabilities?: { textDocumentSync?: number | { change?: number } } } | null
          )?.capabilities?.textDocumentSync;
          this.incrementalSync = sync === 2 || (typeof sync === "object" && sync?.change === 2);
          this.notify("initialized", {});
          for (const [uri, doc] of this.docs) this.sendOpen(uri, doc);
          this.retryAfter = 0;
          this.onState(this.lspId, "ready");
          resolve(true);
        })
        .catch(() => {
          if (this.ws === ws) ws.close();
        });
    ws.onmessage = (ev) => this.ws === ws && typeof ev.data === "string" && this.onMsg(ev.data);
    ws.onerror = () => this.ws === ws && ws.close();
    ws.onclose = () => {
      if (this.ws !== ws) return;
      for (const doc of this.docs.values()) {
        clearTimeout(doc.timer);
        doc.timer = undefined;
        doc.opened = false;
      }
      this.rejectPending("LSP closed");
      this.ready = undefined;
      this.retryAfter = Date.now() + 15_000;
      if (!this.closed) this.onState(this.lspId, "unavailable");
      resolve(false);
    };
    return promise;
  }

  private onMsg(rawText: string) {
    let msg: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message?: string };
    };
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      return msg.error
        ? p.reject(new Error(msg.error.message ?? "LSP error"))
        : p.resolve(msg.result);
    }
    if (msg.method !== "textDocument/publishDiagnostics" || !msg.params) return;
    const path = fromWorkspaceURI(
      this.wsID,
      typeof msg.params["uri"] === "string" ? msg.params["uri"] : "",
    );
    if (!path) return;
    const raw = Array.isArray(msg.params["diagnostics"])
      ? (msg.params["diagnostics"] as Array<{
          range?: LspRange;
          severity?: number;
          message?: string;
          source?: string;
        }>)
      : [];
    this.onDiags(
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

  notify(method: string, params: Record<string, unknown>) {
    if (this.ws?.readyState === WebSocket.OPEN)
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed || this.ws?.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error("LSP not open"));
    const id = this.nextID++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(
        () => this.pending.delete(id) && reject(new Error("LSP timeout")),
        10_000,
      );
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      this.ws?.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  flushChange(uri: string) {
    const doc = this.docs.get(uri);
    if (!doc?.timer) return;
    clearTimeout(doc.timer);
    doc.timer = undefined;
    if (doc.opened) this.sendChange(uri, doc);
  }

  async syncOpen(path: string, languageId: string) {
    if (this.closed) return;
    const uri = toWorkspaceURI(this.wsID, path);
    const prev = this.docs.get(uri);
    this.docs.set(uri, {
      version: (prev?.version ?? 0) + 1,
      languageId,
      path,
      opened: Boolean(prev?.opened),
    });
    if (!(await this.ensureReady())) return;
    const cur = this.docs.get(uri);
    if (!cur) return;
    if (cur.opened) {
      if (prev) this.sendChange(uri, cur);
    } else this.sendOpen(uri, cur);
  }

  syncChange(path: string, changes?: readonly LspTextChange[]) {
    const uri = toWorkspaceURI(this.wsID, path);
    const doc = this.docs.get(uri);
    if (!doc) return;
    doc.version += 1;
    if (this.incrementalSync && changes?.length && doc.pendingChanges !== null) {
      doc.pendingChanges ??= [];
      for (const ch of changes)
        doc.pendingChanges.push({
          range: {
            start: { line: ch.range.startLineNumber - 1, character: ch.range.startColumn - 1 },
            end: { line: ch.range.endLineNumber - 1, character: ch.range.endColumn - 1 },
          },
          text: ch.text,
        });
    } else doc.pendingChanges = null;
    if (!doc.opened) return void (!this.unavailable && this.ensureReady());
    clearTimeout(doc.timer);
    doc.timer = setTimeout(() => this.flushChange(uri), 150);
  }

  syncSave(path: string) {
    const uri = toWorkspaceURI(this.wsID, path);
    this.flushChange(uri);
    if (this.docs.get(uri)?.opened) this.notify("textDocument/didSave", { textDocument: { uri } });
  }

  syncClose(path: string) {
    const uri = toWorkspaceURI(this.wsID, path);
    const doc = this.docs.get(uri);
    if (!doc) return;
    clearTimeout(doc.timer);
    this.docs.delete(uri);
    if (doc.opened) this.notify("textDocument/didClose", { textDocument: { uri } });
  }

  close() {
    this.closed = true;
    for (const doc of this.docs.values()) {
      clearTimeout(doc.timer);
      doc.opened = false;
    }
    this.ws?.close();
    this.rejectPending("LSP disposed");
  }
}

export function createIDELspManager(options: {
  availableLanguages?: readonly string[] | undefined;
  languageServerExtensions?: Readonly<Record<string, readonly string[]>> | undefined;
  monaco: typeof monaco;
  client: WorkspaceIDEClient;
  getContent: (path: string) => string;
  onDiagnosticsChange: (all: IDEDiagnostic[]) => void;
  onStatusChange: (statuses: Record<string, LspStatus>) => void;
  onOpenLocation: (path: string, line: number, column: number) => void;
}) {
  const { monaco: m, client } = options;
  const wsPrefix = `kabiro-workspace://${client.workspaceID}/`;
  const connections = new Map<string, LanguageConnection>();
  const documentServers = new Map<string, string>();
  const diagsByPath = new Map<string, IDEDiagnostic[]>();
  const statuses: Record<string, LspStatus> = {};
  const disposables: monaco.IDisposable[] = [];
  const registered = new Set<string>();

  const ownsModel = (model: monaco.editor.ITextModel) =>
    model.uri.scheme === "kabiro-workspace" && model.uri.authority === client.workspaceID
      ? model.uri.toString()
      : undefined;
  const emitDiags = () => options.onDiagnosticsChange(Array.from(diagsByPath.values()).flat());
  const setMarkers = (path: string, diags: IDEDiagnostic[]) => {
    const model = m.editor.getModel(m.Uri.parse(toWorkspaceURI(client.workspaceID, path)));
    if (model)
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
  const applyMarkers = (path: string, diags: IDEDiagnostic[]) => {
    diagsByPath.set(path, diags);
    emitDiags();
    setMarkers(path, diags);
  };

  disposables.push(
    m.editor.registerEditorOpener({
      openCodeEditor(_src, res, sel) {
        const target =
          res.scheme === "kabiro-workspace" && res.authority === client.workspaceID
            ? fromWorkspaceURI(client.workspaceID, res.toString())
            : undefined;
        if (!target) return false;
        const line =
          sel && "startLineNumber" in sel
            ? sel.startLineNumber
            : sel && "lineNumber" in sel
              ? sel.lineNumber
              : 1;
        const col =
          sel && "startColumn" in sel ? sel.startColumn : sel && "column" in sel ? sel.column : 1;
        options.onOpenLocation(target, line, col);
        return true;
      },
    }),
  );

  const readyConn = async (lspId: string) => {
    const conn = connections.get(lspId);
    return conn && !conn.unavailable && (await conn.ensureReady()) ? conn : undefined;
  };
  const req = async <T>(
    lspId: string,
    model: monaco.editor.ITextModel,
    method: string,
    params: Record<string, unknown>,
  ) => {
    const uri = ownsModel(model);
    if (!uri || documentServers.get(uri) !== lspId) return null;
    const conn = uri ? await readyConn(lspId) : undefined;
    if (!uri || !conn) return null;
    conn.flushChange(uri);
    return (await conn
      .request(method, { textDocument: { uri }, ...params })
      .catch(() => null)) as T | null;
  };
  const posReq = <T>(
    lspId: string,
    model: monaco.editor.ITextModel,
    pos: monaco.Position,
    method: string,
    extra?: Record<string, unknown>,
  ) =>
    req<T>(lspId, model, method, {
      position: { line: pos.lineNumber - 1, character: pos.column - 1 },
      ...extra,
    });

  const ensureProviders = (monacoId: string, lspId: string) => {
    const key = `${monacoId}:${lspId}`;
    if (registered.has(key)) return;
    registered.add(key);
    const L = m.languages;
    disposables.push(
      L.registerHoverProvider(monacoId, {
        provideHover: async (model, pos) => {
          const v = toMarkup(
            (await posReq<{ contents?: unknown }>(lspId, model, pos, "textDocument/hover"))
              ?.contents,
          );
          return v ? { contents: [{ value: v }] } : null;
        },
      }),
      L.registerCompletionItemProvider(monacoId, {
        triggerCharacters: [".", "/", ":", "<", '"', "'", "@"],
        provideCompletionItems: async (model, pos) => {
          const res = await posReq<{ items?: LspComp[] } | LspComp[]>(
            lspId,
            model,
            pos,
            "textDocument/completion",
          );
          const w = model.getWordUntilPosition(pos);
          return mapCompItems(m, !res ? [] : Array.isArray(res) ? res : (res.items ?? []), {
            startLineNumber: pos.lineNumber,
            endLineNumber: pos.lineNumber,
            startColumn: w.startColumn,
            endColumn: w.endColumn,
          });
        },
      }),
      L.registerSignatureHelpProvider(monacoId, {
        signatureHelpTriggerCharacters: ["(", ","],
        provideSignatureHelp: async (model, pos) => {
          const res = await posReq<{
            signatures?: Array<{
              label: string;
              documentation?: unknown;
              parameters?: Array<{ label: string | [number, number]; documentation?: unknown }>;
            }>;
            activeSignature?: number;
            activeParameter?: number;
          }>(lspId, model, pos, "textDocument/signatureHelp");
          return res?.signatures?.length
            ? {
                value: {
                  signatures: res.signatures.map((s) => ({
                    label: s.label,
                    documentation: toMarkup(s.documentation),
                    parameters: (s.parameters ?? []).map((p) => ({
                      label: p.label,
                      documentation: toMarkup(p.documentation),
                    })),
                  })),
                  activeSignature: res.activeSignature ?? 0,
                  activeParameter: res.activeParameter ?? 0,
                },
                dispose() {},
              }
            : null;
        },
      }),
      L.registerDefinitionProvider(monacoId, {
        provideDefinition: async (model, pos) =>
          mapLocs(
            m,
            wsPrefix,
            await posReq<LspLoc | LspLoc[]>(lspId, model, pos, "textDocument/definition"),
          ),
      }),
      L.registerReferenceProvider(monacoId, {
        provideReferences: async (model, pos, ctx) =>
          mapLocs(
            m,
            wsPrefix,
            await posReq<LspLoc[]>(lspId, model, pos, "textDocument/references", {
              context: { includeDeclaration: ctx.includeDeclaration },
            }),
          ),
      }),
      L.registerDocumentHighlightProvider(monacoId, {
        provideDocumentHighlights: async (model, pos) =>
          (
            await posReq<Array<{ range: LspRange; kind?: number }>>(
              lspId,
              model,
              pos,
              "textDocument/documentHighlight",
            )
          )?.map((item) => ({ range: toRange(item.range), kind: item.kind ?? 1 })) ?? [],
      }),
      L.registerDocumentSymbolProvider(monacoId, {
        provideDocumentSymbols: async (model) => {
          const symbols =
            (await req<RawSym[]>(lspId, model, "textDocument/documentSymbol", {})) ?? [];
          const map = (nodes: RawSym[]): monaco.languages.DocumentSymbol[] =>
            nodes.flatMap((node) => {
              const range = node.range ?? node.location?.range;
              return node.name && range
                ? [
                    {
                      name: node.name,
                      detail: node.containerName ?? "",
                      kind: (node.kind ?? 13) - 1,
                      tags: [],
                      range: toRange(range),
                      selectionRange: toRange(node.selectionRange ?? range),
                      children: map(node.children ?? []),
                    },
                  ]
                : [];
            });
          return map(symbols);
        },
      }),
      L.registerRenameProvider(monacoId, {
        resolveRenameLocation: async (model, pos) => {
          const res = await posReq<{
            range?: LspRange;
            placeholder?: string;
            start?: LspPos;
            end?: LspPos;
          }>(lspId, model, pos, "textDocument/prepareRename");
          const rng =
            res?.range ?? (res?.start && res?.end ? { start: res.start, end: res.end } : null);
          if (!rng) return null;
          const mr = toRange(rng);
          return { range: mr, text: res?.placeholder ?? model.getValueInRange(mr) };
        },
        provideRenameEdits: async (model, pos, newName) =>
          mapWsEdit(
            m,
            wsPrefix,
            await posReq<LspWsEdit>(lspId, model, pos, "textDocument/rename", { newName }),
          ),
      }),
      L.registerDocumentFormattingEditProvider(monacoId, {
        provideDocumentFormattingEdits: async (model, opts) => {
          const res = await req<LspEdit[]>(lspId, model, "textDocument/formatting", {
            options: { tabSize: opts.tabSize, insertSpaces: opts.insertSpaces },
          });
          return Array.isArray(res)
            ? res.map((te) => ({ range: toRange(te.range), text: te.newText }))
            : [];
        },
      }),
      L.registerDocumentRangeFormattingEditProvider(monacoId, {
        provideDocumentRangeFormattingEdits: async (model, range, options) =>
          (
            await req<LspEdit[]>(lspId, model, "textDocument/rangeFormatting", {
              range: toLspRange(range),
              options,
            })
          )?.map((edit) => ({ range: toRange(edit.range), text: edit.newText })) ?? [],
      }),
      L.registerOnTypeFormattingEditProvider(monacoId, {
        autoFormatTriggerCharacters: [";", "}", "\n"],
        provideOnTypeFormattingEdits: async (model, pos, ch, options) =>
          (
            await posReq<LspEdit[]>(lspId, model, pos, "textDocument/onTypeFormatting", {
              ch,
              options,
            })
          )?.map((edit) => ({ range: toRange(edit.range), text: edit.newText })) ?? [],
      }),
      L.registerCodeActionProvider(monacoId, {
        provideCodeActions: async (model, range, ctx) =>
          mapCodeActions(
            m,
            wsPrefix,
            await req(lspId, model, "textDocument/codeAction", {
              range: toLspRange(range),
              context: {
                diagnostics: ctx.markers.map((mk) => ({
                  range: toLspRange(mk),
                  message: mk.message,
                })),
              },
            }),
          ),
      }),
    );
  };

  const closeConns = (lspId?: string) => {
    const targets = lspId ? [lspId] : Array.from(connections.keys());
    const set = new Set(targets);
    for (const id of targets) {
      connections.get(id)?.close();
      connections.delete(id);
      delete statuses[id];
    }
    for (const path of Array.from(diagsByPath.keys())) {
      if (!lspId || set.has(detectLanguage(path, options.languageServerExtensions).lspId ?? "")) {
        diagsByPath.delete(path);
        setMarkers(path, []);
      }
    }
    if (!lspId)
      for (const model of m.editor.getModels())
        if (ownsModel(model)) m.editor.setModelMarkers(model, "kabiro-lsp", []);
    emitDiags();
    options.onStatusChange({ ...statuses });
  };

  return {
    openDocument(path: string, monacoId: string, lspId: string | undefined, lspLang?: string) {
      if (!lspId || (options.availableLanguages && !options.availableLanguages.includes(lspId)))
        return;
      ensureProviders(monacoId, lspId);
      documentServers.set(toWorkspaceURI(client.workspaceID, path), lspId);
      let conn = connections.get(lspId);
      if (!conn) {
        conn = new LanguageConnection(
          lspId,
          client.workspaceID,
          client.languageSocketURL(lspId),
          options.getContent,
          applyMarkers,
          (id, st) => {
            statuses[id] = st;
            options.onStatusChange({ ...statuses });
          },
        );
        connections.set(lspId, conn);
      }
      void conn.syncOpen(path, lspLang ?? monacoId);
      const existing = diagsByPath.get(path);
      if (existing) applyMarkers(path, existing);
    },
    changeDocument: (path: string, lspId: string | undefined, changes?: readonly LspTextChange[]) =>
      lspId && connections.get(lspId)?.syncChange(path, changes),
    saveDocument: (path: string, lspId: string | undefined) =>
      lspId && connections.get(lspId)?.syncSave(path),
    closeDocument(path: string, lspId: string | undefined) {
      if (!lspId) return;
      connections.get(lspId)?.syncClose(path);
      documentServers.delete(toWorkspaceURI(client.workspaceID, path));
      if (diagsByPath.delete(path)) emitDiags();
    },
    async getDocumentSymbols(path: string, lspId: string | undefined): Promise<IDESymbolItem[]> {
      const conn = lspId ? await readyConn(lspId) : undefined;
      if (!conn) return [];
      const uri = toWorkspaceURI(client.workspaceID, path);
      conn.flushChange(uri);
      const raw = (await conn
        .request("textDocument/documentSymbol", { textDocument: { uri } })
        .catch(() => null)) as RawSym[] | null;
      const out: IDESymbolItem[] = [];
      if (Array.isArray(raw)) flattenSymbols(raw, out);
      return out;
    },
    async workspaceSymbols(query: string): Promise<IDEWorkspaceSymbolItem[]> {
      const results = await Promise.all(
        Array.from(connections.entries())
          .filter(([id, conn]) => statuses[id] === "ready" && !conn.unavailable)
          .map(([, conn]) => conn.request("workspace/symbol", { query }).catch(() => [])),
      );
      return mapWorkspaceSymbols(
        client.workspaceID,
        results.flatMap((r) => (Array.isArray(r) ? r : [])),
      );
    },
    restart: (lspId?: string) => closeConns(lspId),
    dispose() {
      documentServers.clear();
      closeConns();
      for (const d of disposables) d.dispose();
      disposables.length = 0;
    },
  };
}

export type IDELspManager = ReturnType<typeof createIDELspManager>;

export function mapWorkspaceSymbols(
  wsID: string,
  raw: readonly RawSym[],
): IDEWorkspaceSymbolItem[] {
  const out: IDEWorkspaceSymbolItem[] = [];
  const seen = new Set<string>();
  for (const symbol of raw) {
    const path = symbol.location?.uri ? fromWorkspaceURI(wsID, symbol.location.uri) : undefined;
    if (
      !path ||
      !symbol.name?.trim() ||
      path.split("/").some((part) => part === ".." || part === ".git")
    )
      continue;
    const start = symbol.location?.range?.start;
    const item: IDEWorkspaceSymbolItem = {
      name: symbol.name,
      path,
      kind: SYM_KINDS[symbol.kind ?? 0] ?? "sym",
      line: (start?.line ?? 0) + 1,
      column: (start?.character ?? 0) + 1,
      ...(symbol.containerName ? { container: symbol.containerName } : {}),
    };
    const key = JSON.stringify([item.path, item.name, item.kind, item.line, item.column]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length === 80) break;
  }
  return out;
}
