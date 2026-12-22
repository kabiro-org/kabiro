import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import type * as MonacoNS from "monaco-editor";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "../../app/ui/menu";
import { MarkdownReader } from "../../planning/editor/markdown-reader";
import { createChangeEffect } from "../../shared/change-effect";
import {
  baseName,
  downloadWorkspaceFile,
  joinPath,
  normalizePath,
  parentDir,
  type SourceEntry,
  type WorkspaceIDEClient,
} from "./ide-client";
import type { GitGutterHunks } from "./ide-git-graph";
import { detectLanguage, imageMimeType, isMarkdownPath, isSvgPath } from "./ide-languages";
import { toWorkspaceURI } from "./ide-lsp";
import { defineKabiroMonacoThemes, type IDEThemeMode, monacoThemeName } from "./ide-theme";

// Shared set of URIs currently receiving an external/disk reload edit so split panes never echo edits back.
const applyingExternalURIs = new Set<string>();
const modelListenerAttached = new WeakSet<MonacoNS.editor.ITextModel>();
const activeDiffEditors = new Set<MonacoNS.editor.IStandaloneDiffEditor>();

function detachModelFromDiffEditors(model: MonacoNS.editor.ITextModel) {
  for (const diff of activeDiffEditors) {
    const pair = diff.getModel();
    if (pair && (pair.original === model || pair.modified === model)) {
      diff.setModel(null);
    }
  }
}

export function disposeWorkspaceModel(
  m: typeof MonacoNS | undefined,
  workspaceID: string,
  path: string,
) {
  if (!m) return;
  const uri = m.Uri.parse(toWorkspaceURI(workspaceID, path));
  const model = m.editor.getModel(uri);
  if (!model) return;
  detachModelFromDiffEditors(model);
  model.dispose();
}

export function disposeAllWorkspaceModels(m: typeof MonacoNS | undefined, workspaceID: string) {
  if (!m) return;
  for (const model of m.editor.getModels()) {
    if (model.uri.scheme === "kabiro-workspace" && model.uri.authority === workspaceID) {
      detachModelFromDiffEditors(model);
      model.dispose();
    }
  }
}

export type OpenEditorTab = {
  readonly id: string;
  readonly kind: "file" | "diff";
  readonly path: string;
  readonly version: string;
  readonly dirty: boolean;
  readonly binary: boolean;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly conflict: boolean;
  readonly contentRevision: number;
  readonly error?: string | undefined;
  readonly diffOriginal?: string | undefined;
  readonly diffModified?: string | undefined;
  readonly diffReadOnly?: boolean | undefined;
  readonly diffLabel?: string | undefined;
  readonly diffMode?: boolean | undefined;
};

export type EditorHandle = {
  readonly format: () => Promise<void>;
  readonly goToLine: () => void;
  readonly jumpTo: (tabId: string, line: number, column?: number) => void;
  readonly navigateDiff: (dir: "next" | "previous") => void;
  readonly getCursor: () => { line: number; column: number } | undefined;
  readonly evictViewState: (tabId: string) => void;
};

export type EditorCursor = {
  readonly line: number;
  readonly column: number;
  readonly selectionStart?: number | undefined;
  readonly selectionEnd?: number | undefined;
};

const TAB_DRAG_MIME = "application/x-kabiro-ide-tab";

const BASE_EDITOR_OPTIONS: MonacoNS.editor.IStandaloneEditorConstructionOptions = {
  automaticLayout: true,
  fontFamily: "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
  fontSize: 13,
  lineHeight: 20,
  fontLigatures: true,
  minimap: { enabled: false },
  tabSize: 2,
  insertSpaces: true,
  bracketPairColorization: { enabled: true },
  guides: { bracketPairs: "active", indentation: true },
  stickyScroll: { enabled: true },
  smoothScrolling: true,
  cursorBlinking: "smooth",
  cursorSmoothCaretAnimation: "on",
  renderWhitespace: "selection",
  scrollBeyondLastLine: true,
  padding: { top: 8, bottom: 16 },
};

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function ImagePreviewSurface(props: {
  client: WorkspaceIDEClient;
  path: string;
  mime: string;
  inlineText?: string | undefined;
}) {
  const [src, setSrc] = createSignal<string | null>(null);
  const [byteSize, setByteSize] = createSignal(0);
  const [dims, setDims] = createSignal<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = createSignal(false);

  const revoke = (url: string | null) => {
    if (url) URL.revokeObjectURL(url);
  };

  createChangeEffect(
    () => `${props.client.workspaceID}:${props.path}:${props.inlineText ?? ""}`,
    () => {
      setDims(null);
      setFailed(false);
      if (props.inlineText !== undefined) {
        const bytes = new TextEncoder().encode(props.inlineText);
        setByteSize(bytes.byteLength);
        const url = URL.createObjectURL(new Blob([bytes], { type: props.mime }));
        setSrc((prev) => {
          revoke(prev);
          return url;
        });
        return () => {
          setSrc((prev) => {
            revoke(prev);
            return null;
          });
        };
      }
      const ac = new AbortController();
      void props.client
        .readFileBytes(props.path, ac.signal)
        .then(({ buffer }) => {
          if (ac.signal.aborted) return;
          setByteSize(buffer.byteLength);
          const url = URL.createObjectURL(new Blob([buffer], { type: props.mime }));
          setSrc((prev) => {
            revoke(prev);
            return url;
          });
        })
        .catch(() => {
          if (!ac.signal.aborted) setFailed(true);
        });
      return () => {
        ac.abort();
        setSrc((prev) => {
          revoke(prev);
          return null;
        });
      };
    },
  );

  onCleanup(() => revoke(src()));

  return (
    <div class="flex size-full flex-col items-center justify-center gap-3 overflow-auto p-6">
      <Show
        when={!failed() && src()}
        fallback={
          <p class="m-0 text-xs text-ink-muted">
            {failed() ? `Could not load image preview (${props.path}).` : "Loading image…"}
          </p>
        }
      >
        {(url) => (
          <>
            <div class="flex max-h-[75%] max-w-[90%] items-center justify-center overflow-hidden rounded-md border border-line-subtle bg-[repeating-conic-gradient(color-mix(in_srgb,var(--color-ink)_6%,transparent)_0%_25%,transparent_0%_50%)_50%/16px_16px] p-4">
              <img
                src={url()}
                alt={baseName(props.path)}
                class="max-h-[60vh] max-w-full object-contain"
                onLoad={(e) =>
                  setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
                }
              />
            </div>
            <div class="flex items-center gap-3 font-mono text-[11px] tabular-nums text-ink-muted">
              <span>{baseName(props.path)}</span>
              <Show when={dims()}>
                {(d) => (
                  <span>
                    {d().w} × {d().h}
                  </span>
                )}
              </Show>
              <span>{formatBytes(byteSize())}</span>
              <a
                href={url()}
                download={baseName(props.path)}
                class="inline-flex items-center gap-1 text-river-deep hover:underline [&_svg]:size-3"
              >
                <Icon name="download" />
                <span>{t("workspace.ideDownloadFile")}</span>
              </a>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}

function BinaryFileSurface(props: { client: WorkspaceIDEClient; path: string }) {
  const [downloading, setDownloading] = createSignal(false);
  async function download() {
    if (downloading()) return;
    setDownloading(true);
    try {
      await downloadWorkspaceFile(props.client, props.path);
    } finally {
      setDownloading(false);
    }
  }
  return (
    <div class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-xs text-ink-muted">
      <p class="m-0">Binary file cannot be edited as text ({props.path}).</p>
      <Button variant="pill" size="xs" disabled={downloading()} onClick={() => void download()}>
        <Icon name="download" />
        <span>{t("workspace.ideDownloadFile")}</span>
      </Button>
    </div>
  );
}

function BreadcrumbSegmentMenu(props: {
  client: WorkspaceIDEClient;
  dirPath: string;
  label: string;
  onOpenFile: (path: string) => void;
}) {
  const [browseDir, setBrowseDir] = createSignal(props.dirPath);
  const [entries, setEntries] = createSignal<SourceEntry[]>([]);
  const [loading, setLoading] = createSignal(false);
  let reqID = 0;

  const load = (dir: string) => {
    setBrowseDir(dir);
    setEntries([]);
    const id = ++reqID;
    setLoading(true);
    void props.client
      .list(dir)
      .then((list) => {
        if (id === reqID) setEntries(list.slice(0, 60));
      })
      .catch(() => {
        if (id === reqID) setEntries([]);
      })
      .finally(() => {
        if (id === reqID) setLoading(false);
      });
  };

  return (
    <Menu
      onOpenChange={(open) => {
        if (open) load(props.dirPath);
      }}
    >
      <MenuTrigger class="cursor-pointer truncate rounded-xs border-0 bg-transparent px-1 py-0.5 font-mono text-[11px] text-ink-faint transition-colors hover:bg-row-hover hover:text-ink">
        {props.label}
      </MenuTrigger>
      <MenuContent align="start" class="max-h-72 min-w-[13rem]">
        <Show when={browseDir() !== props.dirPath}>
          <button
            type="button"
            class="flex w-full cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 py-1 text-left font-mono text-[11px] text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3"
            onClick={(e) => {
              e.stopPropagation();
              load(parentDir(browseDir()) || props.dirPath);
            }}
          >
            <Icon name="chevron-left" />
            <span class="truncate">{baseName(browseDir())}</span>
          </button>
          <MenuSeparator />
        </Show>
        <Show
          when={entries().length > 0}
          fallback={
            <p class="m-0 px-2 py-1.5 font-mono text-[11px] text-ink-faint">
              {loading() ? "Loading…" : "Empty folder"}
            </p>
          }
        >
          <For each={entries()} keyed={(e) => `${browseDir()}/${e.name}`}>
            {(entry) => {
              const isDir = () => entry().kind === "directory";
              const lang = () => detectLanguage(entry().name);
              const full = () => joinPath(browseDir(), entry().name);
              return (
                <Show
                  when={!isDir()}
                  fallback={
                    <button
                      type="button"
                      class="flex w-full cursor-pointer items-center gap-2 rounded-xs border-0 bg-transparent px-2 py-1 text-left font-mono text-xs text-ink-soft hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
                      onClick={(e) => {
                        e.stopPropagation();
                        load(full());
                      }}
                    >
                      <Icon name="folder" />
                      <span class="min-w-0 flex-1 truncate">{entry().name}</span>
                      <Icon name="chevron-right" />
                    </button>
                  }
                >
                  <MenuItem onSelect={() => props.onOpenFile(full())}>
                    <span
                      class={`w-4 flex-none text-center font-mono text-[9.5px] font-semibold ${lang().badgeClass}`}
                    >
                      {lang().badge}
                    </span>
                    <span class="truncate font-mono text-xs">{entry().name}</span>
                  </MenuItem>
                </Show>
              );
            }}
          </For>
        </Show>
      </MenuContent>
    </Menu>
  );
}

function MonacoEditorSurface(props: {
  monaco: typeof MonacoNS | undefined;
  client: WorkspaceIDEClient;
  workspaceID: string;
  tab: OpenEditorTab | undefined;
  getContent: (path: string) => string;
  gutterHunks?: GitGutterHunks | undefined;
  theme: IDEThemeMode;
  themeRevision: number;
  canWrite: boolean;
  wordWrap: boolean;
  fontSize: number;
  tabSize: number;
  insertSpaces: boolean;
  inlineDiff: boolean;
  previewOpen: boolean;
  onHandle?: ((handle: EditorHandle | undefined) => void) | undefined;
  onContentChange: (path: string, value: string) => void;
  onCursorChange?: ((cursor: EditorCursor) => void) | undefined;
  onSelectionText?: ((text: string) => void) | undefined;
  onFocus?: (() => void) | undefined;
  onAskCoding?:
    | ((path: string, startLine: number, endLine: number, snippet: string) => void)
    | undefined;
}) {
  let codeHost: HTMLDivElement | undefined;
  let diffHost: HTMLDivElement | undefined;
  let editor: MonacoNS.editor.IStandaloneCodeEditor | undefined;
  let diffEditor: MonacoNS.editor.IStandaloneDiffEditor | undefined;
  let gutterDecorations: MonacoNS.editor.IEditorDecorationsCollection | undefined;
  let origModel: MonacoNS.editor.ITextModel | undefined;
  let roModModel: MonacoNS.editor.ITextModel | undefined;
  let origKey = "";
  let roModKey = "";
  let activeTabId = "";
  let activePath = "";
  let pendingJump: { tabId: string; line: number; column: number } | undefined;
  const viewStates = new Map<string, MonacoNS.editor.ICodeEditorViewState | null>();
  const [editorReady, setEditorReady] = createSignal(false);
  const [diffMounted, setDiffMounted] = createSignal(false);
  const [diffReady, setDiffReady] = createSignal(false);

  const activeMonacoEditor = () => (props.tab?.diffMode ? diffEditor?.getModifiedEditor() : editor);

  const revealInEditor = (
    ed: MonacoNS.editor.ICodeEditor | undefined,
    line: number,
    column: number,
  ) => {
    if (!ed) return false;
    ed.revealLineInCenter(line);
    ed.setPosition({ lineNumber: line, column });
    ed.focus();
    return true;
  };

  const applyGutterDecorations = (
    m: typeof MonacoNS | undefined,
    hunks: GitGutterHunks | undefined,
  ) => {
    if (!m || !editor?.getModel()) return;
    if (!gutterDecorations) gutterDecorations = editor.createDecorationsCollection();
    if (!hunks) {
      gutterDecorations.clear();
      return;
    }
    const decs: MonacoNS.editor.IModelDeltaDecoration[] = [];
    for (const [start, end] of hunks.added) {
      decs.push({
        range: new m.Range(start, 1, end, 1),
        options: { isWholeLine: true, linesDecorationsClassName: "ide-gutter-added" },
      });
    }
    for (const [start, end] of hunks.modified) {
      decs.push({
        range: new m.Range(start, 1, end, 1),
        options: { isWholeLine: true, linesDecorationsClassName: "ide-gutter-modified" },
      });
    }
    for (const line of hunks.deleted) {
      decs.push({
        range: new m.Range(line, 1, line, 1),
        options: { isWholeLine: true, linesDecorationsClassName: "ide-gutter-deleted" },
      });
    }
    gutterDecorations.set(decs);
  };

  const handle: EditorHandle = {
    format: async () => {
      const target = activeMonacoEditor();
      const action = target?.getAction("editor.action.formatDocument");
      if (action) await action.run();
    },
    goToLine: () => {
      const target = activeMonacoEditor();
      target?.focus();
      target?.trigger("status-bar", "editor.action.gotoLine", undefined);
    },
    jumpTo: (tabId, line, column = 1) => {
      if (activeTabId === tabId && revealInEditor(activeMonacoEditor(), line, column)) {
        pendingJump = undefined;
        return;
      }
      pendingJump = { tabId, line, column };
    },
    navigateDiff: (dir) => {
      diffEditor?.goToDiff(dir);
    },
    getCursor: () => {
      const pos = activeMonacoEditor()?.getPosition();
      return pos ? { line: pos.lineNumber, column: pos.column } : undefined;
    },
    evictViewState: (tabId) => {
      viewStates.delete(tabId);
    },
  };

  props.onHandle?.(handle);
  onCleanup(() => {
    props.onHandle?.(undefined);
    viewStates.clear();
  });

  // Lazy-mount diffEditor only the first time a diff tab is actually opened.
  createChangeEffect(
    () => Boolean(props.tab?.diffMode),
    (needsDiff) => {
      if (needsDiff && !diffMounted()) setDiffMounted(true);
    },
  );

  const ensureModel = (m: typeof MonacoNS, tab: OpenEditorTab) => {
    const uriStr = toWorkspaceURI(props.workspaceID, tab.path);
    const uri = m.Uri.parse(uriStr);
    const lang = detectLanguage(tab.path).monacoId;
    const expectedText = props.getContent(tab.path);
    let model = m.editor.getModel(uri);
    if (!model) {
      model = m.editor.createModel(expectedText, lang, uri);
    } else {
      if (model.getLanguageId() !== lang) m.editor.setModelLanguage(model, lang);
      if (!tab.loading && model.getValue() !== expectedText) {
        applyingExternalURIs.add(uriStr);
        try {
          model.pushEditOperations(
            [],
            [{ range: model.getFullModelRange(), text: expectedText }],
            () => null,
          );
        } finally {
          applyingExternalURIs.delete(uriStr);
        }
      }
    }
    if (!modelListenerAttached.has(model)) {
      modelListenerAttached.add(model);
      const boundPath = tab.path;
      const changeSub = model.onDidChangeContent(() => {
        if (applyingExternalURIs.has(uriStr)) return;
        props.onContentChange(boundPath, model.getValue());
      });
      model.onWillDispose(() => changeSub.dispose());
    }
    return model;
  };

  createChangeEffect(
    () => (props.monaco ? `${monacoThemeName(props.theme)}:${props.themeRevision}` : undefined),
    (key) => {
      if (key && props.monaco) {
        defineKabiroMonacoThemes(props.monaco);
        props.monaco.editor.setTheme(monacoThemeName(props.theme));
      }
    },
  );

  createChangeEffect(
    () => props.fontSize,
    (size) => {
      const lh = Math.round(size * 1.54);
      editor?.updateOptions({ fontSize: size, lineHeight: lh });
      diffEditor?.getOriginalEditor().updateOptions({ fontSize: size, lineHeight: lh });
      diffEditor?.getModifiedEditor().updateOptions({ fontSize: size, lineHeight: lh });
    },
  );

  createChangeEffect(
    () => ({ tabSize: props.tabSize, insertSpaces: props.insertSpaces }),
    ({ tabSize, insertSpaces }) => {
      editor?.getModel()?.updateOptions({ tabSize, insertSpaces });
      editor?.updateOptions({ tabSize, insertSpaces });
    },
  );

  createChangeEffect(
    () => props.wordWrap,
    (wrap) => {
      const val = wrap ? "on" : "off";
      editor?.updateOptions({ wordWrap: val });
      diffEditor?.getOriginalEditor().updateOptions({ wordWrap: val });
      diffEditor?.getModifiedEditor().updateOptions({ wordWrap: val });
    },
  );

  createChangeEffect(
    () => props.inlineDiff,
    (inline) => {
      diffEditor?.updateOptions({ renderSideBySide: !inline });
    },
  );

  const emitCursorAndSelection = (ed: MonacoNS.editor.ICodeEditor) => {
    const pos = ed.getPosition();
    const sel = ed.getSelection();
    if (pos) {
      props.onCursorChange?.({
        line: pos.lineNumber,
        column: pos.column,
        selectionStart: sel?.startLineNumber,
        selectionEnd: sel?.endLineNumber,
      });
    }
    if (sel && props.onSelectionText) {
      const model = ed.getModel();
      const txt = model && !sel.isEmpty() ? model.getValueInRange(sel).slice(0, 200) : "";
      props.onSelectionText(txt);
    }
  };

  const attachCommonListeners = (
    m: typeof MonacoNS,
    ed: MonacoNS.editor.IStandaloneCodeEditor,
  ): MonacoNS.IDisposable[] => {
    if (props.onAskCoding) {
      ed.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyL, () => {
        if (!activePath || !props.onAskCoding) return;
        const sel = ed.getSelection();
        const model = ed.getModel();
        if (!sel || !model) return;
        props.onAskCoding(
          activePath,
          sel.startLineNumber,
          sel.endLineNumber,
          model.getValueInRange(sel).slice(0, 2_000),
        );
      });
    }
    return [
      ed.onDidChangeCursorSelection(() => emitCursorAndSelection(ed)),
      ed.onDidFocusEditorText(() => {
        props.onFocus?.();
        emitCursorAndSelection(ed);
      }),
    ];
  };

  createChangeEffect(
    () => props.monaco,
    (m) => {
      const host = codeHost;
      if (!m || !host) return;
      const ed = m.editor.create(host, {
        ...BASE_EDITOR_OPTIONS,
        theme: monacoThemeName(props.theme),
        readOnly: !props.canWrite,
        wordWrap: props.wordWrap ? "on" : "off",
        fontSize: props.fontSize,
        lineHeight: Math.round(props.fontSize * 1.54),
        tabSize: props.tabSize,
        insertSpaces: props.insertSpaces,
      });
      editor = ed;
      gutterDecorations = ed.createDecorationsCollection();
      setEditorReady(true);
      const subs = attachCommonListeners(m, ed);
      return () => {
        gutterDecorations?.clear();
        gutterDecorations = undefined;
        for (const s of subs) s.dispose();
        ed.dispose();
        editor = undefined;
        setEditorReady(false);
      };
    },
  );

  createChangeEffect(
    () => (props.monaco && diffMounted() ? props.monaco : undefined),
    (m) => {
      const host = diffHost;
      if (!m || !host) return;
      const diff = m.editor.createDiffEditor(host, {
        ...BASE_EDITOR_OPTIONS,
        theme: monacoThemeName(props.theme),
        readOnly: !props.canWrite,
        renderSideBySide: !props.inlineDiff,
        wordWrap: props.wordWrap ? "on" : "off",
      });
      const subs = attachCommonListeners(m, diff.getModifiedEditor());
      diffEditor = diff;
      activeDiffEditors.add(diff);
      setDiffReady(true);
      return () => {
        activeDiffEditors.delete(diff);
        for (const s of subs) s.dispose();
        diff.setModel(null);
        diff.dispose();
        origModel?.dispose();
        roModModel?.dispose();
        origModel = undefined;
        roModModel = undefined;
        origKey = "";
        roModKey = "";
        diffEditor = undefined;
        setDiffReady(false);
      };
    },
  );

  const clearDiffModels = () => {
    if (!diffEditor) return;
    if (origModel || roModModel) {
      diffEditor.setModel(null);
      origModel?.dispose();
      roModModel?.dispose();
      origModel = undefined;
      roModModel = undefined;
      origKey = "";
      roModKey = "";
    }
  };

  const resolveReadOnlyModified = (
    m: typeof MonacoNS,
    tab: OpenEditorTab,
    lang: string,
    liveModel: MonacoNS.editor.ITextModel | undefined,
    toDispose: MonacoNS.editor.ITextModel[],
  ): MonacoNS.editor.ITextModel => {
    if (!tab.diffReadOnly && liveModel) {
      if (roModModel) {
        toDispose.push(roModModel);
        roModModel = undefined;
        roModKey = "";
      }
      return liveModel;
    }
    const modText = tab.diffModified ?? "";
    const nextModKey = `${tab.id}\0${lang}\0${modText}`;
    if (!roModModel || roModKey !== nextModKey) {
      if (roModModel) toDispose.push(roModModel);
      roModModel = m.editor.createModel(modText, lang);
      roModKey = nextModKey;
    }
    return roModModel;
  };

  const bindDiffTab = (
    m: typeof MonacoNS,
    tab: OpenEditorTab,
    liveModel: MonacoNS.editor.ITextModel | undefined,
    canWrite: boolean,
  ) => {
    if (!diffEditor) return;
    const lang = detectLanguage(tab.path).monacoId;
    const originalText = tab.diffOriginal ?? "";
    const nextOrigKey = `${tab.id}\0${lang}\0${originalText}`;
    const toDispose: MonacoNS.editor.ITextModel[] = [];

    let nextOrig = origModel;
    if (!nextOrig || origKey !== nextOrigKey) {
      if (nextOrig) toDispose.push(nextOrig);
      nextOrig = m.editor.createModel(originalText, lang);
      origModel = nextOrig;
      origKey = nextOrigKey;
    }

    const nextMod = resolveReadOnlyModified(m, tab, lang, liveModel, toDispose);
    const curPair = diffEditor.getModel();
    if (!curPair || curPair.original !== nextOrig || curPair.modified !== nextMod) {
      diffEditor.setModel({ original: nextOrig, modified: nextMod });
    }
    // Dispose replaced models ONLY AFTER diffEditor.setModel detaches them (prevents Monaco BugIndicatingError).
    for (const stale of toDispose) stale.dispose();
    diffEditor.updateOptions({
      readOnly: !canWrite || Boolean(tab.diffReadOnly),
      renderSideBySide: !props.inlineDiff,
    });
    queueMicrotask(() => diffEditor?.layout());
  };

  const bindCodeTab = (
    m: typeof MonacoNS,
    model: MonacoNS.editor.ITextModel,
    tabId: string,
    canWrite: boolean,
  ) => {
    if (!editor) return;
    clearDiffModels();
    if (editor.getModel() !== model) {
      editor.setModel(model);
      const restored = viewStates.get(tabId);
      if (restored) editor.restoreViewState(restored);
    }
    applyGutterDecorations(m, props.gutterHunks);
    editor.updateOptions({ readOnly: !canWrite });
    emitCursorAndSelection(editor);
    queueMicrotask(() => editor?.layout());
  };

  const flushPendingJump = (tab: OpenEditorTab) => {
    if (!pendingJump || pendingJump.tabId !== tab.id) return;
    const targetEditor = tab.diffMode ? diffEditor?.getModifiedEditor() : editor;
    if (revealInEditor(targetEditor, pendingJump.line, pendingJump.column)) {
      pendingJump = undefined;
    }
  };

  // Re-bind ONLY when structural tab properties change (id, external reload revision, diff mode) — NEVER on typing!
  createChangeEffect(
    () => {
      const tab = props.tab;
      return {
        m: props.monaco,
        id: tab?.id,
        kind: tab?.kind,
        binary: tab?.binary,
        loading: tab?.loading,
        rev: tab?.contentRevision,
        diffMode: tab?.diffMode,
        diffReadOnly: tab?.diffReadOnly,
        diffOriginal: tab?.diffOriginal,
        diffModified: tab?.diffModified,
        isCodeReady: editorReady(),
        isDiffReady: diffReady(),
        canWrite: props.canWrite,
        previewOpen: props.previewOpen,
      };
    },
    ({ m, isCodeReady, isDiffReady, canWrite, previewOpen }) => {
      const tab = props.tab;
      if (!m || !tab || tab.binary || tab.loading || previewOpen) {
        if (activeTabId && editor?.getModel()) viewStates.set(activeTabId, editor.saveViewState());
        activeTabId = "";
        activePath = "";
        clearDiffModels();
        if (editor?.getModel()) editor.setModel(null);
        return;
      }
      if (activeTabId && activeTabId !== tab.id && editor?.getModel()) {
        viewStates.set(activeTabId, editor.saveViewState());
      }
      activeTabId = tab.id;
      activePath = tab.path;
      const liveModel = tab.kind === "file" ? ensureModel(m, tab) : undefined;
      if (tab.diffMode && isDiffReady) bindDiffTab(m, tab, liveModel, canWrite);
      else if (!tab.diffMode && liveModel && isCodeReady)
        bindCodeTab(m, liveModel, tab.id, canWrite);
      flushPendingJump(tab);
    },
  );

  // Update Git gutter decorations AFTER bindCodeTab has bound the active model.
  createChangeEffect(
    () => ({ hunks: props.gutterHunks, ready: editorReady() }),
    ({ hunks, ready }) => {
      const tab = props.tab;
      if (!ready || !props.monaco || !tab || tab.kind !== "file" || tab.diffMode || tab.loading)
        return;
      if (activeTabId !== tab.id) return;
      applyGutterDecorations(props.monaco, hunks);
    },
  );

  const imgMime = () => (props.tab?.binary ? imageMimeType(props.tab.path) : undefined);

  return (
    <div class="relative min-h-0 flex-1 overflow-hidden" hidden={!props.tab}>
      <div
        ref={codeHost}
        class="absolute inset-0"
        hidden={!props.tab || props.tab.binary || Boolean(props.tab.diffMode) || props.previewOpen}
      />
      <div
        ref={diffHost}
        class="absolute inset-0"
        hidden={!props.tab || props.tab.binary || !props.tab.diffMode || props.previewOpen}
      />
      <Show when={props.previewOpen && props.tab && !props.tab.binary ? props.tab : undefined}>
        {(tab) => (
          <Show
            when={isSvgPath(tab().path)}
            fallback={
              <div class="size-full overflow-y-auto px-6 py-5">
                <MarkdownReader
                  value={props.getContent(tab().path)}
                  label={baseName(tab().path)}
                  scopeKey={`${tab().path}:${tab().contentRevision}`}
                  class="prose mx-auto max-w-3xl text-sm text-ink"
                />
              </div>
            }
          >
            <ImagePreviewSurface
              client={props.client}
              path={tab().path}
              mime="image/svg+xml"
              inlineText={props.getContent(tab().path)}
            />
          </Show>
        )}
      </Show>
      <Show when={props.tab?.binary}>
        <Show
          when={imgMime() && props.tab}
          fallback={<BinaryFileSurface client={props.client} path={props.tab?.path ?? ""} />}
        >
          <ImagePreviewSurface
            client={props.client}
            path={props.tab?.path ?? ""}
            mime={imgMime() ?? "image/png"}
          />
        </Show>
      </Show>
      <Show when={props.tab?.loading}>
        <div class="pointer-events-none absolute inset-0 flex items-center justify-center bg-subpane/60 text-xs text-ink-muted">
          Loading {baseName(props.tab?.path ?? "")}…
        </div>
      </Show>
    </div>
  );
}

export function IDEEditorPane(props: {
  monaco: typeof MonacoNS | undefined;
  client: WorkspaceIDEClient;
  workspaceID: string;
  tabs: readonly OpenEditorTab[];
  activeTabId: string | undefined;
  getContent: (path: string) => string;
  gutterHunks?: GitGutterHunks | undefined;
  pendingDiscardTabId?: string | undefined;
  gitModifiedPaths: ReadonlySet<string>;
  isPrimary: boolean;
  isSplit: boolean;
  theme: IDEThemeMode;
  themeRevision: number;
  canWrite: boolean;
  wordWrap: boolean;
  fontSize: number;
  tabSize: number;
  insertSpaces: boolean;
  canGoBack?: boolean | undefined;
  canGoForward?: boolean | undefined;
  onHandle?: ((handle: EditorHandle | undefined) => void) | undefined;
  onSelectTab: (tabId: string) => void;
  onOpenFile?: ((path: string, beside?: boolean) => void) | undefined;
  onOpenTabToSide?: ((tabId: string) => void) | undefined;
  onGoBack?: (() => void) | undefined;
  onGoForward?: (() => void) | undefined;
  onCloseTab: (tabId: string) => void;
  onSaveAndCloseTab?: ((tabId: string) => void) | undefined;
  onConfirmDiscardClose?: ((tabId: string) => void) | undefined;
  onCancelDiscardClose?: (() => void) | undefined;
  onCloseOtherTabs: (keepTabId: string) => void;
  onCloseTabsToRight?: ((tabId: string) => void) | undefined;
  onCloseAllTabs: () => void;
  onReorderTab: (fromTabId: string, toTabId: string) => void;
  onToggleSplit: () => void;
  onToggleDiff: (tabId: string) => void;
  onToggleWordWrap?: (() => void) | undefined;
  onToggleFormatOnSave?: (() => void) | undefined;
  formatOnSave?: boolean | undefined;
  onContentChange: (path: string, value: string) => void;
  onSave: (path: string, forceOverwrite?: boolean) => void;
  onReload: (path: string) => void;
  onCursorChange?: ((cursor: EditorCursor) => void) | undefined;
  onSelectionText?: ((text: string) => void) | undefined;
  onFocusPane?: (() => void) | undefined;
  onAskCoding?:
    | ((path: string, startLine: number, endLine: number, snippet: string) => void)
    | undefined;
  onQuickOpen: () => void;
  onCopyPath?: ((path: string) => void) | undefined;
}) {
  const [draggedTab, setDraggedTab] = createSignal<string | null>(null);
  const [inlineDiff, setInlineDiff] = createSignal(false);
  const [previewTabs, setPreviewTabs] = createSignal<Record<string, boolean>>({});
  const [tabContext, setTabContext] = createSignal<{
    readonly tabId: string;
    readonly path: string;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  let tabListEl: HTMLDivElement | undefined;
  let surfaceHandle: EditorHandle | undefined;
  const activeTab = () => props.tabs.find((tab) => tab.id === props.activeTabId);

  createChangeEffect(
    () => Boolean(tabContext()),
    (open) => {
      if (!open) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "Escape") setTabContext(null);
      };
      window.addEventListener("keydown", onKey);
      return () => window.removeEventListener("keydown", onKey);
    },
  );

  const duplicateNames = createMemo(() => {
    const counts = new Map<string, number>();
    for (const tab of props.tabs) {
      const name = baseName(tab.path);
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [name, count] of counts) if (count > 1) dups.add(name);
    return dups;
  });

  const isActiveGitModified = () => {
    const tab = activeTab();
    return Boolean(
      tab && tab.kind === "file" && props.gitModifiedPaths.has(normalizePath(tab.path)),
    );
  };
  const showDiffAction = () => {
    const tab = activeTab();
    return Boolean(
      tab && tab.kind === "file" && !tab.binary && (isActiveGitModified() || tab.diffMode),
    );
  };
  const canPreviewActive = () => {
    const cur = activeTab();
    return Boolean(
      cur &&
        cur.kind === "file" &&
        !cur.binary &&
        (isSvgPath(cur.path) || isMarkdownPath(cur.path)),
    );
  };
  const isPreviewOpen = () => {
    const id = activeTab()?.id;
    return Boolean(id && canPreviewActive() && previewTabs()[id]);
  };

  const segments = () => {
    const p = activeTab()?.path;
    if (!p) return [];
    const parts = normalizePath(p).split("/");
    return parts.map((name, idx) => ({
      dirPath: parts.slice(0, idx + 1).join("/"),
      name,
    }));
  };

  createChangeEffect(
    () => props.activeTabId,
    (active) => {
      if (!active || !tabListEl) return;
      queueMicrotask(() => {
        const el = tabListEl?.querySelector<HTMLElement>('[aria-selected="true"]');
        el?.scrollIntoView({ inline: "nearest", block: "nearest" });
      });
    },
  );

  return (
    <div
      class="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-transparent"
      onPointerDown={() => props.onFocusPane?.()}
    >
      {/* Tab Bar */}
      <div class="flex h-9 flex-none items-center border-b border-line-subtle bg-subpane/70">
        <div
          ref={tabListEl}
          role="tablist"
          aria-label="Open files"
          class="flex h-full min-w-0 flex-1 items-center overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          onWheel={(e) => {
            const el = e.currentTarget;
            if (el.scrollWidth <= el.clientWidth) return;
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
              e.preventDefault();
              el.scrollLeft += e.deltaY;
            }
          }}
        >
          <For each={props.tabs} keyed={(tab) => tab.id}>
            {(tab) => {
              const isActive = () => tab().id === props.activeTabId;
              const isGitDirty = () =>
                tab().kind === "file" && props.gitModifiedPaths.has(normalizePath(tab().path));
              const lang = () => detectLanguage(tab().path);
              const disambig = () => {
                const name = baseName(tab().path);
                if (!duplicateNames().has(name)) return "";
                const dir = parentDir(tab().path);
                return dir ? baseName(dir) : "";
              };
              return (
                <div
                  role="tab"
                  tabindex={isActive() ? 0 : -1}
                  aria-selected={isActive() ? "true" : "false"}
                  draggable="true"
                  data-tip={tab().path}
                  class={[
                    "group/tab flex h-full max-w-[16rem] flex-none cursor-pointer select-none items-center gap-1.5 border-e border-line-subtle px-2.5 font-mono text-[11.5px] transition-colors",
                    isActive()
                      ? "bg-transparent font-medium text-ink shadow-[inset_0_-1.5px_0_var(--color-river-deep)]"
                      : "bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
                    draggedTab() === tab().id ? "opacity-45" : "",
                  ]}
                  onClick={() => {
                    setTabContext(null);
                    props.onSelectTab(tab().id);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTabContext({
                      tabId: tab().id,
                      path: tab().path,
                      x: Math.min(e.clientX, window.innerWidth - 190),
                      y: Math.min(e.clientY, window.innerHeight - 180),
                    });
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      props.onCloseTab(tab().id);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      props.onSelectTab(tab().id);
                    }
                  }}
                  onDragStart={(e) => {
                    e.dataTransfer?.setData(TAB_DRAG_MIME, tab().id);
                    setDraggedTab(tab().id);
                  }}
                  onDragEnd={() => setDraggedTab(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const from = e.dataTransfer?.getData(TAB_DRAG_MIME);
                    setDraggedTab(null);
                    if (from && from !== tab().id) props.onReorderTab(from, tab().id);
                  }}
                >
                  <span class={`text-[9.5px] font-semibold ${lang().badgeClass}`}>
                    {lang().badge}
                  </span>
                  <span class={["truncate", isGitDirty() && !isActive() ? "text-warning" : ""]}>
                    {baseName(tab().path)}
                  </span>
                  <Show when={disambig()}>
                    {(folder) => (
                      <span class="flex-none text-[10px] font-normal text-ink-faint">
                        {folder()}
                      </span>
                    )}
                  </Show>
                  <Show when={tab().diffMode}>
                    <span class="rounded-xs bg-accent px-1 text-[9.5px] text-river-deep">
                      {tab().diffLabel ?? "Diff"}
                    </span>
                  </Show>
                  <Show when={tab().dirty}>
                    <span
                      class="size-1.5 flex-none rounded-full bg-river-deep"
                      aria-hidden="true"
                    />
                  </Show>
                  <Button
                    variant="icon"
                    size="xs"
                    aria-label={`Close ${baseName(tab().path)}`}
                    class={`ms-0.5 size-4 min-h-0 flex-none rounded-xs text-ink-faint transition-opacity group-hover/tab:opacity-100 group-focus-within/tab:opacity-100 hover:bg-code hover:text-ink [&_svg]:size-2.5 ${isActive() ? "opacity-70" : "opacity-0"}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onCloseTab(tab().id);
                    }}
                  >
                    <Icon name="close" />
                  </Button>
                </div>
              );
            }}
          </For>
        </div>

        {/* Right Editor Actions */}
        <div class="flex flex-none items-center gap-0.5 px-1.5">
          <Show when={canPreviewActive()}>
            <Button
              variant="ghost"
              size="xs"
              data-tip={isPreviewOpen() ? "Edit source" : "Preview"}
              data-tip-speed="quick"
              class={`h-6 min-h-0 px-1.5 font-mono text-[10.5px] ${isPreviewOpen() ? "bg-accent text-river-deep" : ""}`}
              onClick={() => {
                const id = activeTab()?.id;
                if (id) setPreviewTabs((prev) => ({ ...prev, [id]: !prev[id] }));
              }}
            >
              {isPreviewOpen() ? "Source" : t("common.preview")}
            </Button>
          </Show>
          <Show when={activeTab()?.diffMode && !isPreviewOpen()}>
            <Button
              variant="icon"
              size="xs"
              aria-label="Previous change"
              data-tip="Previous change"
              data-tip-speed="quick"
              class="[&_svg]:rotate-90"
              onClick={() => surfaceHandle?.navigateDiff("previous")}
            >
              <Icon name="chevron-left" />
            </Button>
            <Button
              variant="icon"
              size="xs"
              aria-label="Next change"
              data-tip="Next change"
              data-tip-speed="quick"
              class="[&_svg]:rotate-90"
              onClick={() => surfaceHandle?.navigateDiff("next")}
            >
              <Icon name="chevron-right" />
            </Button>
            <Button
              variant="ghost"
              size="xs"
              data-tip={
                inlineDiff() ? t("workspace.ideSideBySideDiff") : t("workspace.ideInlineDiff")
              }
              data-tip-speed="quick"
              class="h-6 min-h-0 px-1.5 font-mono text-[10.5px]"
              onClick={() => setInlineDiff((v) => !v)}
            >
              {inlineDiff() ? "Split" : "Inline"}
            </Button>
          </Show>
          <Show when={showDiffAction()}>
            <Button
              variant="icon"
              size="xs"
              aria-label={
                activeTab()?.diffMode
                  ? t("workspace.ideExitDiff")
                  : t("workspace.ideCompareWithHead")
              }
              data-tip={
                activeTab()?.diffMode
                  ? t("workspace.ideExitDiff")
                  : t("workspace.ideCompareWithHead")
              }
              data-tip-speed="quick"
              class={activeTab()?.diffMode ? "bg-accent text-river-deep" : undefined}
              onClick={() => {
                const cur = activeTab();
                if (cur) props.onToggleDiff(cur.id);
              }}
            >
              <Icon name="git-diff" />
            </Button>
          </Show>
          <Show when={props.isPrimary && props.tabs.length > 0}>
            <Button
              variant="icon"
              size="xs"
              aria-label={
                props.isSplit ? t("workspace.ideCloseSplit") : t("workspace.ideSplitEditor")
              }
              data-tip={
                props.isSplit ? t("workspace.ideCloseSplit") : t("workspace.ideSplitEditor")
              }
              data-tip-kbd={formatShortcut("mod+\\")}
              data-tip-speed="quick"
              class={props.isSplit ? "bg-accent text-river-deep" : "@max-[780px]:hidden"}
              onClick={() => props.onToggleSplit()}
            >
              <Icon name="columns" />
            </Button>
          </Show>
          <Show when={!props.isPrimary && props.isSplit}>
            <Button
              variant="icon"
              size="xs"
              aria-label={t("workspace.ideCloseSplit")}
              data-tip={t("workspace.ideCloseSplit")}
              data-tip-speed="quick"
              onClick={() => props.onToggleSplit()}
            >
              <Icon name="close" />
            </Button>
          </Show>
          <Show when={activeTab()}>
            {(cur) => (
              <Menu>
                <MenuTrigger
                  aria-label="Editor actions"
                  data-tip="Editor actions"
                  data-tip-speed="quick"
                  class="inline-grid size-6 cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-0 text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
                >
                  <Icon name="more" />
                </MenuTrigger>
                <MenuContent align="end">
                  <Show when={props.onCopyPath}>
                    <MenuItem onSelect={() => props.onCopyPath?.(cur().path)}>
                      <Icon name="copy" />
                      <span>{t("workspace.ideCopyPath")}</span>
                    </MenuItem>
                  </Show>
                  <Show when={props.onToggleWordWrap}>
                    <MenuItem onSelect={() => props.onToggleWordWrap?.()}>
                      <Icon name={props.wordWrap ? "check" : "divider"} />
                      <span>{t("workspace.ideWordWrap")}</span>
                    </MenuItem>
                  </Show>
                  <Show when={props.canWrite && props.onToggleFormatOnSave}>
                    <MenuItem onSelect={() => props.onToggleFormatOnSave?.()}>
                      <Icon name={props.formatOnSave ? "check" : "code"} />
                      <span>{t("workspace.ideFormatOnSave")}</span>
                    </MenuItem>
                  </Show>
                  <MenuSeparator />
                  <MenuItem
                    disabled={props.tabs.length <= 1}
                    onSelect={() => props.onCloseOtherTabs(cur().id)}
                  >
                    <Icon name="close" />
                    <span>{t("workspace.ideCloseOtherTabs")}</span>
                  </MenuItem>
                  <Show when={props.onCloseTabsToRight}>
                    <MenuItem onSelect={() => props.onCloseTabsToRight?.(cur().id)}>
                      <Icon name="close" />
                      <span>Close tabs to right</span>
                    </MenuItem>
                  </Show>
                  <MenuItem onSelect={() => props.onCloseAllTabs()}>
                    <Icon name="close" />
                    <span>{t("workspace.ideCloseAllTabs")}</span>
                  </MenuItem>
                </MenuContent>
              </Menu>
            )}
          </Show>
        </div>
      </div>

      {/* Breadcrumbs (clickable directory picker + Back/Forward history) */}
      <Show when={activeTab()}>
        {(tab) => (
          <div class="flex h-6 flex-none items-center justify-between gap-2 border-b border-line-subtle/70 px-2 font-mono text-[11px] text-ink-faint">
            <div class="flex min-w-0 items-center gap-0.5 overflow-hidden">
              <Show when={props.onGoBack || props.onGoForward}>
                <div class="me-1 flex flex-none items-center gap-0.5">
                  <Button
                    variant="icon"
                    size="xs"
                    disabled={!props.canGoBack}
                    aria-label={t("workspace.ideNavigateBack")}
                    data-tip={t("workspace.ideNavigateBack")}
                    data-tip-kbd={formatShortcut("ctrl+-")}
                    data-tip-speed="quick"
                    class="size-5 min-h-0 [&_svg]:size-3"
                    onClick={() => props.onGoBack?.()}
                  >
                    <Icon name="chevron-left" />
                  </Button>
                  <Button
                    variant="icon"
                    size="xs"
                    disabled={!props.canGoForward}
                    aria-label={t("workspace.ideNavigateForward")}
                    data-tip={t("workspace.ideNavigateForward")}
                    data-tip-kbd={formatShortcut("ctrl+shift+-")}
                    data-tip-speed="quick"
                    class="size-5 min-h-0 [&_svg]:size-3"
                    onClick={() => props.onGoForward?.()}
                  >
                    <Icon name="chevron-right" />
                  </Button>
                </div>
              </Show>
              <For each={segments()} keyed={(seg) => seg.dirPath}>
                {(seg, i) => {
                  const isLast = () => i() === segments().length - 1;
                  return (
                    <>
                      <Show when={i() > 0}>
                        <span class="opacity-50">›</span>
                      </Show>
                      <Show
                        when={!isLast() && props.onOpenFile}
                        fallback={
                          <span
                            class={
                              isLast() ? "truncate px-1 font-medium text-ink-soft" : "truncate px-1"
                            }
                          >
                            {seg().name}
                          </span>
                        }
                      >
                        <BreadcrumbSegmentMenu
                          client={props.client}
                          dirPath={seg().dirPath}
                          label={seg().name}
                          onOpenFile={(p) => props.onOpenFile?.(p, !props.isPrimary)}
                        />
                      </Show>
                    </>
                  );
                }}
              </For>
              <Show when={tab().diffMode && tab().diffReadOnly}>
                <span class="ms-2 rounded-xs bg-code px-1 text-[10px] text-ink-muted">
                  Read-only diff
                </span>
              </Show>
            </div>
            <div class="flex flex-none items-center gap-2 text-[10.5px]">
              <Show when={tab().saving}>
                <span class="text-river-deep">Saving…</span>
              </Show>
              <Show when={tab().kind === "file" && tab().dirty && !tab().saving}>
                <Button
                  variant="ghost"
                  size="xs"
                  class="h-5 min-h-0 px-1.5 font-mono text-[10.5px] text-river-deep"
                  onClick={() => props.onSave(tab().path)}
                >
                  Save {formatShortcut("mod+s")}
                </Button>
              </Show>
            </div>
          </div>
        )}
      </Show>

      {/* Inline Unsaved Close Confirmation (replaces blocking window.confirm) */}
      <Show
        when={
          props.pendingDiscardTabId && activeTab()?.id === props.pendingDiscardTabId
            ? activeTab()
            : undefined
        }
      >
        {(tab) => (
          <div
            role="alert"
            class="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-line-danger/45 bg-warning-soft/55 px-3 py-1.5 text-xs text-ink"
          >
            <span class="truncate">
              Unsaved changes in {baseName(tab().path)}. Save before closing?
            </span>
            <div class="flex items-center gap-1.5">
              <Button
                variant="primary"
                size="xs"
                class="h-6 min-h-0 px-2 text-[11px]"
                onClick={() => {
                  props.onCancelDiscardClose?.();
                  if (props.onSaveAndCloseTab) props.onSaveAndCloseTab(tab().id);
                  else props.onSave(tab().path);
                }}
              >
                Save & Close
              </Button>
              <Button
                variant="danger"
                size="xs"
                class="h-6 min-h-0 px-2 text-[11px]"
                onClick={() => props.onConfirmDiscardClose?.(tab().id)}
              >
                Discard
              </Button>
              <Button
                variant="ghost"
                size="xs"
                class="h-6 min-h-0 px-2 text-[11px]"
                onClick={() => props.onCancelDiscardClose?.()}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}
      </Show>

      {/* Conflict / Error Banner */}
      <Show when={activeTab()?.conflict || activeTab()?.error}>
        <div
          role="alert"
          class="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-line-danger/50 bg-danger-surface/65 px-3 py-1.5 text-xs text-ink"
        >
          <span class="truncate">
            {activeTab()?.error ||
              "File changed on disk since you opened it. Keep your edits or reload."}
          </span>
          <div class="flex items-center gap-1.5">
            <Button
              variant="quiet"
              size="xs"
              class="h-6 min-h-0 px-2 text-[11px]"
              onClick={() => {
                const cur = activeTab();
                if (cur && cur.kind === "file") props.onReload(cur.path);
              }}
            >
              Reload from disk
            </Button>
            <Show when={activeTab()?.conflict && props.canWrite}>
              <Button
                variant="danger"
                size="xs"
                class="h-6 min-h-0 px-2 text-[11px]"
                onClick={() => {
                  const cur = activeTab();
                  if (cur && cur.kind === "file") props.onSave(cur.path, true);
                }}
              >
                Overwrite
              </Button>
            </Show>
          </div>
        </div>
      </Show>

      {/* Empty State (shown while Monaco surface stays mounted & hidden so closing last tab never destroys Monaco) */}
      <Show when={!activeTab()}>
        <div class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-ink-muted">
          <p class="m-0 text-sm font-medium text-ink">Select a file to start editing</p>
          <div class="flex flex-wrap items-center justify-center gap-2 text-xs">
            <Button variant="pill" size="sm" onClick={() => props.onQuickOpen()}>
              <Icon name="search" />
              <span>{t("workspace.ideQuickOpen")}</span>
              <kbd class="ms-1 rounded-xs border border-line-subtle bg-chrome px-1 py-px font-mono text-[10px] text-ink-muted">
                {formatShortcut("mod+p")}
              </kbd>
            </Button>
          </div>
        </div>
      </Show>

      <MonacoEditorSurface
        monaco={props.monaco}
        client={props.client}
        workspaceID={props.workspaceID}
        tab={activeTab()}
        getContent={props.getContent}
        gutterHunks={props.gutterHunks}
        theme={props.theme}
        themeRevision={props.themeRevision}
        canWrite={props.canWrite}
        wordWrap={props.wordWrap}
        fontSize={props.fontSize}
        tabSize={props.tabSize}
        insertSpaces={props.insertSpaces}
        inlineDiff={inlineDiff()}
        previewOpen={isPreviewOpen()}
        onHandle={(h) => {
          surfaceHandle = h;
          props.onHandle?.(h);
        }}
        onContentChange={props.onContentChange}
        onCursorChange={props.onCursorChange}
        onSelectionText={props.onSelectionText}
        onFocus={props.onFocusPane}
        onAskCoding={props.onAskCoding}
      />

      <Show when={tabContext()}>
        {(ctx) => (
          <>
            <button
              type="button"
              tabindex={-1}
              aria-label="Close tab menu"
              class="fixed inset-0 z-40 cursor-default border-0 bg-transparent p-0"
              onPointerDown={() => setTabContext(null)}
              onContextMenu={(e) => {
                e.preventDefault();
                setTabContext(null);
              }}
            />
            <div
              role="menu"
              style={{ left: `${ctx().x}px`, top: `${ctx().y}px` }}
              class="glass-menu fixed z-50 grid min-w-[11rem] gap-0.5 rounded-md border border-line-default p-1 shadow-float"
            >
              {[
                { label: "Close", run: () => props.onCloseTab(ctx().tabId) },
                {
                  label: t("workspace.ideCloseOtherTabs"),
                  run: () => props.onCloseOtherTabs(ctx().tabId),
                },
                ...(props.onCloseTabsToRight
                  ? [
                      {
                        label: "Close tabs to right",
                        run: () => props.onCloseTabsToRight?.(ctx().tabId),
                      },
                    ]
                  : []),
                ...(props.onCopyPath
                  ? [
                      {
                        label: t("workspace.ideCopyPath"),
                        run: () => props.onCopyPath?.(ctx().path),
                      },
                    ]
                  : []),
                ...(props.onOpenTabToSide && props.isPrimary
                  ? [
                      {
                        label: t("workspace.ideOpenToSide"),
                        run: () => props.onOpenTabToSide?.(ctx().tabId),
                      },
                    ]
                  : []),
              ].map((item) => (
                <button
                  type="button"
                  role="menuitem"
                  class="flex w-full cursor-pointer items-center rounded-xs border-0 bg-transparent px-2.5 py-1 text-left text-xs text-ink hover:bg-row-hover"
                  onClick={() => {
                    setTabContext(null);
                    item.run();
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </>
        )}
      </Show>
    </div>
  );
}
