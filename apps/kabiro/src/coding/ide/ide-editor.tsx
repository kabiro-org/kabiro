import { formatShortcut } from "@ui-sdk/solid/shortcuts";
import type * as MonacoNS from "monaco-editor";
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { KBD_CLASS } from "../../app/ui/client";
import { Icon } from "../../app/ui/icon";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "../../app/ui/menu";
import { MarkdownReader } from "../../planning/editor/markdown-reader";
import { createChangeEffect } from "../../shared/change-effect";
import {
  type EditorHandle,
  IDEIconBtn,
  IDETinyBtn,
  InlineConfirm,
  type OpenEditorTab,
  useIDE,
} from "./ide-chrome";
import {
  baseName,
  downloadWorkspaceFile,
  type GitGutterHunks,
  isCompanionRepoPath,
  isDeletedGitStatus,
  normalizePath,
  parentDir,
  type WorkspaceIDEClient,
} from "./ide-client";
import { detectLanguage, imageMimeType, isMarkdownPath, isSvgPath } from "./ide-languages";
import { toWorkspaceURI } from "./ide-lsp";
import { loadMonacoDiff, loadMonacoQuickAccess } from "./ide-monaco";
import { monacoThemeName } from "./ide-theme";

const TAB_DRAG_MIME = "application/x-kabiro-ide-tab";

const BASE_OPTS: MonacoNS.editor.IStandaloneEditorConstructionOptions = {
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

const detachFromDiff = (m: typeof MonacoNS, model: MonacoNS.editor.ITextModel) => {
  for (const diff of m.editor.getDiffEditors()) {
    const pair = diff.getModel();
    if (pair && (pair.original === model || pair.modified === model)) diff.setModel(null);
  }
};

export const getWorkspaceModel = (m: typeof MonacoNS | undefined, wsID: string, path: string) =>
  m ? m.editor.getModel(m.Uri.parse(toWorkspaceURI(wsID, path))) : null;

export function disposeWorkspaceModel(m: typeof MonacoNS | undefined, wsID: string, path: string) {
  const model = getWorkspaceModel(m, wsID, path);
  if (!m || !model) return;
  detachFromDiff(m, model);
  model.dispose();
}

export function disposeAllWorkspaceModels(m: typeof MonacoNS | undefined, wsID: string) {
  if (!m) return;
  for (const model of m.editor.getModels()) {
    if (model.uri.scheme === "kabiro-workspace" && model.uri.authority === wsID) {
      detachFromDiff(m, model);
      model.dispose();
    }
  }
}

const fmtBytes = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1048576).toFixed(2)} MB`;

function ImagePreviewSurface(props: {
  client: WorkspaceIDEClient;
  path: string;
  mime: string;
  inlineText?: string | undefined;
}) {
  const [preview, setPreview] = createSignal<{ url: string; blob: Blob } | null>(null);
  const [byteSize, setByteSize] = createSignal(0);
  const [dims, setDims] = createSignal<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = createSignal(false);
  const setBlob = (blob: Blob | null) =>
    setPreview((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return blob ? { url: URL.createObjectURL(blob), blob } : null;
    });

  createChangeEffect(
    () => `${props.client.workspaceID}:${props.path}:${props.inlineText ?? ""}`,
    () => {
      setDims(null);
      setFailed(false);
      if (props.inlineText !== undefined) {
        const bytes = new TextEncoder().encode(props.inlineText);
        setByteSize(bytes.byteLength);
        setBlob(new Blob([bytes], { type: props.mime }));
        return () => setBlob(null);
      }
      const ac = new AbortController();
      void props.client
        .readFileBytes(props.path, ac.signal)
        .then(({ buffer }) => {
          if (ac.signal.aborted) return;
          setByteSize(buffer.byteLength);
          setBlob(new Blob([buffer], { type: props.mime }));
        })
        .catch(() => !ac.signal.aborted && setFailed(true));
      return () => {
        ac.abort();
        setBlob(null);
      };
    },
  );
  onCleanup(() => setBlob(null));

  return (
    <div class="flex size-full flex-col items-center justify-center gap-3 overflow-auto p-6">
      <Show
        when={!failed() && preview()}
        fallback={
          <p class="m-0 text-xs text-ink-muted">
            {failed() ? `Could not load image preview (${props.path}).` : "Loading image…"}
          </p>
        }
      >
        {(image) => (
          <>
            <div class="flex max-h-[75%] max-w-[90%] items-center justify-center overflow-hidden rounded-md border border-line-subtle bg-[repeating-conic-gradient(color-mix(in_srgb,var(--color-ink)_6%,transparent)_0%_25%,transparent_0%_50%)_50%/16px_16px] p-4">
              <img
                src={image().url}
                alt={baseName(props.path)}
                class="max-h-[60vh] max-w-full object-contain"
                onLoad={(e) =>
                  setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })
                }
              />
            </div>
            <div class="flex items-center gap-3 font-mono text-2xs tabular-nums text-ink-muted">
              <span>{baseName(props.path)}</span>
              <Show when={dims()}>
                {(d) => (
                  <span>
                    {d().w} × {d().h}
                  </span>
                )}
              </Show>
              <span>{fmtBytes(byteSize())}</span>
              <button
                type="button"
                onClick={() => {
                  const downloadURL = URL.createObjectURL(
                    new Blob([image().blob], { type: "application/octet-stream" }),
                  );
                  Object.assign(document.createElement("a"), {
                    href: downloadURL,
                    download: baseName(props.path),
                    rel: "noopener noreferrer",
                  }).click();
                  setTimeout(() => URL.revokeObjectURL(downloadURL), 1_000);
                }}
                class="inline-flex min-h-0 cursor-pointer items-center gap-1 border-0 bg-transparent p-0 text-river-deep hover:underline [&_svg]:size-3"
              >
                <Icon name="download" />
                <span>{t("workspace.ideDownloadFile")}</span>
              </button>
            </div>
          </>
        )}
      </Show>
    </div>
  );
}

function MonacoEditorSurface(props: {
  pane: "primary" | "secondary";
  tab: OpenEditorTab | undefined;
  inlineDiff: boolean;
  previewOpen: boolean;
  onHandle: (handle: EditorHandle | undefined) => void;
}) {
  const ide = useIDE();
  let codeHost: HTMLDivElement | undefined;
  let diffHost: HTMLDivElement | undefined;
  let editor: MonacoNS.editor.IStandaloneCodeEditor | undefined;
  let diffEditor: MonacoNS.editor.IStandaloneDiffEditor | undefined;
  let gutterDecs: MonacoNS.editor.IEditorDecorationsCollection | undefined;
  let origModel: MonacoNS.editor.ITextModel | undefined;
  let roModModel: MonacoNS.editor.ITextModel | undefined;
  let [activeTabId, activePath] = ["", ""];
  let pendingJump: { tabId: string; line: number; column: number } | undefined;
  const viewStates = new Map<string, MonacoNS.editor.ICodeEditorViewState | null>();
  const [editorReady, setEditorReady] = createSignal(false);
  const [diffReady, setDiffReady] = createSignal(false);

  const activeEd = () => (props.tab?.diff && diffEditor ? diffEditor.getModifiedEditor() : editor);
  const reveal = (ed: MonacoNS.editor.ICodeEditor | undefined, line: number, column: number) => {
    if (!ed) return false;
    ed.revealLineInCenter(line);
    ed.setPosition({ lineNumber: line, column });
    ed.focus();
    return true;
  };

  const applyGutter = (m: typeof MonacoNS | undefined, hunks: GitGutterHunks | undefined) => {
    if (!m || !editor?.getModel()) return;
    gutterDecs ??= editor.createDecorationsCollection();
    if (!hunks) return gutterDecs.clear();
    const mk = (s: number, e: number, cls: string) => ({
      range: new m.Range(s, 1, e, 1),
      options: { isWholeLine: true, linesDecorationsClassName: cls },
    });
    gutterDecs.set([
      ...hunks.added.map(([s, e]) => mk(s, e, "ide-gutter-added")),
      ...hunks.modified.map(([s, e]) => mk(s, e, "ide-gutter-modified")),
      ...hunks.deleted.map((ln) => mk(ln, ln, "ide-gutter-deleted")),
    ]);
  };

  props.onHandle({
    format: async () => {
      await activeEd()?.getAction("editor.action.formatDocument")?.run();
    },
    goToLine: () => {
      const target = activeEd();
      if (!target) return;
      void loadMonacoQuickAccess()
        .then(() => {
          if (activeEd() !== target) return;
          target.focus();
          target.trigger("status-bar", "editor.action.gotoLine", undefined);
        })
        .catch((cause) =>
          ide.showNotice(
            cause instanceof Error ? cause.message : "Could not load Go to Line.",
            "error",
          ),
        );
    },
    jumpTo: (tabId, line, column = 1) => {
      pendingJump =
        activeTabId === tabId &&
        (!props.tab?.diff || diffReady()) &&
        reveal(activeEd(), line, column)
          ? undefined
          : { tabId, line, column };
    },
    navigateDiff: (dir) => diffEditor?.goToDiff(dir),
    getCursor: () => {
      const pos = activeEd()?.getPosition();
      return pos ? { line: pos.lineNumber, column: pos.column } : undefined;
    },
    evictViewState: (tabId) => void viewStates.delete(tabId),
  });
  onCleanup(() => {
    props.onHandle(undefined);
    viewStates.clear();
  });

  createChangeEffect(
    () => ({
      fontSize: ide.prefs.fontSize,
      tabSize: ide.prefs.tabSize,
      insertSpaces: ide.prefs.insertSpaces,
      wordWrap: ide.prefs.wordWrap,
      inlineDiff: props.inlineDiff,
      canWrite: ide.canWrite(),
      fileReadOnly: Boolean(props.tab && isCompanionRepoPath(props.tab.path)),
      diffReadOnly: Boolean(props.tab?.diff?.readOnly),
      codeReady: editorReady(),
      diffReady: diffReady(),
    }),
    (o) => {
      const shared = {
        fontSize: o.fontSize,
        lineHeight: Math.round(o.fontSize * 1.54),
        wordWrap: o.wordWrap ? ("on" as const) : ("off" as const),
      };
      editor?.updateOptions({
        ...shared,
        tabSize: o.tabSize,
        insertSpaces: o.insertSpaces,
        readOnly: !o.canWrite || o.fileReadOnly,
      });
      editor?.getModel()?.updateOptions({ tabSize: o.tabSize, insertSpaces: o.insertSpaces });
      if (diffEditor) {
        diffEditor.updateOptions({
          readOnly: !o.canWrite || o.fileReadOnly || o.diffReadOnly,
          renderSideBySide: !o.inlineDiff,
        });
        diffEditor.getOriginalEditor().updateOptions(shared);
        diffEditor.getModifiedEditor().updateOptions(shared);
      }
    },
  );

  const emitCursor = (ed: MonacoNS.editor.ICodeEditor) => {
    const [pos, sel] = [ed.getPosition(), ed.getSelection()];
    if (pos)
      ide.patchState({
        cursor: { line: pos.lineNumber, column: pos.column },
      });
    if (sel) {
      const model = ed.getModel();
      ide.setSelectionText(model && !sel.isEmpty() ? model.getValueInRange(sel).slice(0, 200) : "");
    }
  };

  const attachListeners = (m: typeof MonacoNS, ed: MonacoNS.editor.IStandaloneCodeEditor) => {
    const askAction = ed.addAction({
      id: "kabiro.askCoding",
      label: t("workspace.ideAgentAddSelectionToChat"),
      keybindings: [m.KeyMod.CtrlCmd | m.KeyCode.KeyL],
      contextMenuGroupId: "navigation",
      contextMenuOrder: 0.5,
      run: () => {
        const [sel, model] = [ed.getSelection(), ed.getModel()];
        if (activePath && sel && model)
          ide.askCoding(
            activePath,
            sel.startLineNumber,
            sel.endLineNumber,
            model.getValueInRange(sel).slice(0, 2_000),
          );
      },
    });
    return [
      askAction,
      ed.onDidChangeCursorSelection(() => emitCursor(ed)),
      ed.onDidFocusEditorText(() => {
        ide.patchState({ focusedPane: props.pane });
        emitCursor(ed);
      }),
    ];
  };

  createChangeEffect(
    () => ide.monaco(),
    (m) => {
      if (!m || !codeHost) return;
      const ed = m.editor.create(codeHost, {
        ...BASE_OPTS,
        theme: monacoThemeName(ide.theme()),
        readOnly: !ide.canWrite() || Boolean(props.tab && isCompanionRepoPath(props.tab.path)),
        wordWrap: ide.prefs.wordWrap ? "on" : "off",
        fontSize: ide.prefs.fontSize,
        lineHeight: Math.round(ide.prefs.fontSize * 1.54),
        tabSize: ide.prefs.tabSize,
        insertSpaces: ide.prefs.insertSpaces,
      });
      editor = ed;
      gutterDecs = ed.createDecorationsCollection();
      setEditorReady(true);
      const subs = attachListeners(m, ed);
      return () => {
        gutterDecs?.clear();
        gutterDecs = undefined;
        for (const s of subs) s.dispose();
        ed.dispose();
        editor = undefined;
        setEditorReady(false);
      };
    },
  );

  const clearDiffModels = () => {
    if (diffEditor && (origModel || roModModel)) diffEditor.setModel(null);
    origModel?.dispose();
    roModModel?.dispose();
    origModel = roModModel = undefined;
  };

  createChangeEffect(
    () => (props.tab?.diff ? ide.monaco() : undefined),
    (m) => {
      if (!m || !diffHost) return;
      let disposed = false;
      let diff: MonacoNS.editor.IStandaloneDiffEditor | undefined;
      let subs: MonacoNS.IDisposable[] = [];
      void loadMonacoDiff()
        .then(() => {
          if (disposed || !diffHost) return;
          diff = m.editor.createDiffEditor(diffHost, {
            ...BASE_OPTS,
            theme: monacoThemeName(ide.theme()),
            readOnly:
              !ide.canWrite() ||
              Boolean(props.tab && isCompanionRepoPath(props.tab.path)) ||
              Boolean(props.tab?.diff?.readOnly),
            renderSideBySide: !props.inlineDiff,
            wordWrap: ide.prefs.wordWrap ? "on" : "off",
          });
          subs = attachListeners(m, diff.getModifiedEditor());
          diffEditor = diff;
          setDiffReady(true);
        })
        .catch((cause) => {
          if (!disposed)
            ide.showNotice(
              cause instanceof Error ? cause.message : "Could not load diff editor.",
              "error",
            );
        });
      return () => {
        disposed = true;
        for (const s of subs) s.dispose();
        clearDiffModels();
        diff?.dispose();
        diffEditor = undefined;
        setDiffReady(false);
      };
    },
  );

  const updateDiffModel = (
    m: typeof MonacoNS,
    model: MonacoNS.editor.ITextModel | undefined,
    text: string,
    lang: string,
  ) => {
    if (!model) return m.editor.createModel(text, lang);
    if (model.getValue() !== text) model.setValue(text);
    if (model.getLanguageId() !== lang) m.editor.setModelLanguage(model, lang);
    return model;
  };

  const bindDiffTab = (
    m: typeof MonacoNS,
    tab: OpenEditorTab,
    liveModel: MonacoNS.editor.ITextModel | undefined,
  ) => {
    if (!diffEditor) return;
    const lang = detectLanguage(tab.path).monacoId;
    origModel = updateDiffModel(m, origModel, tab.diff?.original ?? "", lang);
    const oldReadOnly = roModModel;
    let nextMod = liveModel;
    if (tab.diff?.readOnly || !nextMod) {
      roModModel = updateDiffModel(m, roModModel, tab.diff?.modified ?? "", lang);
      nextMod = roModModel;
    }
    const cur = diffEditor.getModel();
    if (!cur || cur.original !== origModel || cur.modified !== nextMod) {
      diffEditor.setModel({ original: origModel, modified: nextMod });
      const position = editor?.getModel() === liveModel ? editor?.getPosition() : undefined;
      if (position) {
        diffEditor.getModifiedEditor().setPosition(position);
        diffEditor.getModifiedEditor().revealLineInCenter(position.lineNumber);
      }
    }
    if (oldReadOnly && oldReadOnly !== nextMod) {
      roModModel = undefined;
      oldReadOnly.dispose();
    }
    queueMicrotask(() => diffEditor?.layout());
  };

  const bindCodeTab = (
    m: typeof MonacoNS,
    tab: OpenEditorTab,
    liveModel: MonacoNS.editor.ITextModel,
  ) => {
    if (!editor) return;
    clearDiffModels();
    if (editor.getModel() !== liveModel) {
      editor.setModel(liveModel);
      const restored = viewStates.get(tab.id);
      if (restored) editor.restoreViewState(restored);
    }
    applyGutter(m, ide.state.gutterHunks[tab.path]);
    emitCursor(editor);
    queueMicrotask(() => editor?.layout());
  };

  const bindLoadedTab = (
    m: typeof MonacoNS,
    tab: OpenEditorTab,
    codeReady: boolean,
    dReady: boolean,
  ) => {
    const liveModel = tab.kind === "file" ? ide.ensureModel(tab.path) : undefined;
    if (tab.diff && dReady) bindDiffTab(m, tab, liveModel);
    else if (liveModel && codeReady) bindCodeTab(m, tab, liveModel);
    else if (tab.kind === "diff") editor?.setModel(null);
  };

  createChangeEffect(
    () => {
      const tab = props.tab;
      return {
        m: ide.monaco(),
        id: tab?.id,
        kind: tab?.kind,
        binary: tab?.binary,
        loadState: tab?.loadState,
        diffOriginal: tab?.diff?.original,
        diffModified: tab?.diff?.modified,
        diffReadOnly: tab?.diff?.readOnly,
        diffLabel: tab?.diff?.label,
        codeReady: editorReady(),
        diffReady: diffReady(),
        previewOpen: props.previewOpen,
      };
    },
    ({ m, codeReady, diffReady: dReady, previewOpen }) => {
      const tab = props.tab;
      if (!m || !tab || tab.binary || tab.loadState !== "ready" || previewOpen) {
        if (activeTabId && editor?.getModel()) viewStates.set(activeTabId, editor.saveViewState());
        activeTabId = activePath = "";
        clearDiffModels();
        if (editor?.getModel()) editor.setModel(null);
        return;
      }
      if (activeTabId && activeTabId !== tab.id && editor?.getModel())
        viewStates.set(activeTabId, editor.saveViewState());
      activeTabId = tab.id;
      activePath = tab.path;
      bindLoadedTab(m, tab, codeReady, dReady);
      const jumpEditor = tab.diff ? diffEditor?.getModifiedEditor() : editor;
      if (pendingJump?.tabId === tab.id && reveal(jumpEditor, pendingJump.line, pendingJump.column))
        pendingJump = undefined;
    },
  );

  createChangeEffect(
    () => ({
      hunks: props.tab?.kind === "file" ? ide.state.gutterHunks[props.tab.path] : undefined,
      ready: editorReady(),
    }),
    ({ hunks, ready }) => {
      const tab = props.tab;
      if (
        ready &&
        ide.monaco() &&
        tab?.kind === "file" &&
        !tab.diff &&
        tab.loadState === "ready" &&
        activeTabId === tab.id
      )
        applyGutter(ide.monaco(), hunks);
    },
  );

  const imgMime = () => (props.tab?.binary ? imageMimeType(props.tab.path) : undefined);

  return (
    <div class="relative min-h-0 flex-1 overflow-hidden" hidden={!props.tab}>
      <div
        ref={codeHost}
        class="absolute inset-0"
        hidden={
          props.tab?.kind !== "file" ||
          props.tab.binary ||
          (Boolean(props.tab.diff) && diffReady()) ||
          props.previewOpen
        }
      />
      <div
        ref={diffHost}
        class="absolute inset-0"
        hidden={
          !props.tab || props.tab.binary || !props.tab.diff || !diffReady() || props.previewOpen
        }
      />
      <Show when={props.previewOpen && props.tab && !props.tab.binary ? props.tab : undefined}>
        {(tab) => (
          <Show
            when={isSvgPath(tab().path)}
            fallback={
              <div class="size-full overflow-y-auto px-6 py-5">
                <MarkdownReader
                  value={ide.getContent(tab().path)}
                  label={baseName(tab().path)}
                  scopeKey={`${tab().path}:${tab().version}`}
                  class="markdown-body mx-auto max-w-3xl text-sm text-ink"
                />
              </div>
            }
          >
            <ImagePreviewSurface
              client={ide.client}
              path={tab().path}
              mime="image/svg+xml"
              inlineText={ide.getContent(tab().path)}
            />
          </Show>
        )}
      </Show>
      <Show when={props.tab?.binary}>
        <Show
          when={imgMime() && props.tab}
          fallback={
            <div class="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-xs text-ink-muted">
              <p class="m-0">
                {t("workspace.ideBinaryFileNotice", { path: props.tab?.path ?? "" })}
              </p>
              <Button
                variant="pill"
                size="xs"
                onClick={() => props.tab && void downloadWorkspaceFile(ide.client, props.tab.path)}
              >
                <Icon name="download" />
                <span>{t("workspace.ideDownloadFile")}</span>
              </Button>
            </div>
          }
        >
          <ImagePreviewSurface
            client={ide.client}
            path={props.tab?.path ?? ""}
            mime={imgMime() ?? "image/png"}
          />
        </Show>
      </Show>
      <Show when={props.tab && props.tab.loadState === "failed"}>
        <div class="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-subpane/90 px-4 text-center text-xs text-ink-muted">
          <p class="m-0 max-w-md text-ink">{props.tab?.error ?? t("workspace.ideReadFileError")}</p>
          <Button
            variant="quiet"
            size="sm"
            onClick={() => props.tab && void ide.reloadFile(props.tab.path)}
          >
            {t("common.retry")}
          </Button>
        </div>
      </Show>
      <Show
        when={
          props.tab && (props.tab.loadState === "unloaded" || props.tab.loadState === "loading")
        }
      >
        <div class="pointer-events-none absolute inset-0 flex items-center justify-center bg-subpane/60 text-xs text-ink-muted">
          {t("workspace.ideLoadingFile", { name: baseName(props.tab?.path ?? "") })}
        </div>
      </Show>
    </div>
  );
}

function nextTabIndex(key: string, idx: number, length: number): number {
  if (key === "ArrowRight") return (idx + 1) % length;
  if (key === "ArrowLeft") return (idx - 1 + length) % length;
  if (key === "Home") return 0;
  if (key === "End") return length - 1;
  return -1;
}

export function IDEEditorPane(props: {
  pane: "primary" | "secondary";
  tabs: readonly OpenEditorTab[];
  activeTabId: string | undefined;
}) {
  const ide = useIDE();
  const isPrimary = () => props.pane === "primary";
  const [draggedTab, setDraggedTab] = createSignal<string | null>(null);
  const [inlineDiff, setInlineDiff] = createSignal(false);
  const [tabMenu, setTabMenu] = createSignal<{
    tab: OpenEditorTab;
    anchor: { x: number; y: number };
  } | null>(null);
  let tabListEl: HTMLDivElement | undefined;
  let surfaceHandle: EditorHandle | undefined;

  const activeTab = () => props.tabs.find((tab) => tab.id === props.activeTabId);
  const duplicateNames = createMemo(() => {
    const counts = new Map<string, number>();
    for (const tab of props.tabs)
      counts.set(baseName(tab.path), (counts.get(baseName(tab.path)) ?? 0) + 1);
    return new Set([...counts].filter(([, c]) => c > 1).map(([name]) => name));
  });
  const showDiffAction = () => {
    const tab = activeTab();
    return Boolean(
      tab?.kind === "file" &&
        !tab.binary &&
        (ide.gitModifiedPaths().has(normalizePath(tab.path)) || tab.diff),
    );
  };
  const canPreview = () => {
    const cur = activeTab();
    return Boolean(
      cur?.kind === "file" && !cur.binary && (isSvgPath(cur.path) || isMarkdownPath(cur.path)),
    );
  };
  const isPreviewOpen = () => Boolean(canPreview() && activeTab()?.previewOpen);
  const changedGitFiles = createMemo(() =>
    (ide.gitStatus()?.files ?? []).filter(
      (f) => normalizePath(f.path) !== "" && f.status !== "??" && !isDeletedGitStatus(f.status),
    ),
  );
  const currentChangedIndex = createMemo(() => {
    const cur = activeTab();
    if (cur?.kind !== "file" || !cur.diff || cur.diff.readOnly) return -1;
    const clean = normalizePath(cur.path);
    return changedGitFiles().findIndex((f) => normalizePath(f.path) === clean);
  });
  const stepChangedFile = (delta: -1 | 1) => {
    const list = changedGitFiles();
    if (list.length < 2) return;
    const idx = currentChangedIndex();
    const nextIdx = idx < 0 ? 0 : (idx + delta + list.length) % list.length;
    const target = list[nextIdx];
    if (!target) return;
    void ide.openFile(target.path, props.pane === "secondary", { openDiff: true });
  };
  const segments = () => {
    const p = activeTab()?.path;
    if (!p) return [];
    const parts = normalizePath(p).split("/");
    return parts.map((name, idx) => ({ dirPath: parts.slice(0, idx + 1).join("/"), name }));
  };
  const paneIds = () =>
    props.pane === "secondary" ? ide.state.secondaryTabIds : ide.state.primaryTabIds;
  const closeOthers = (id: string) =>
    ide.closeTabs(
      props.pane,
      paneIds().filter((x) => x !== id),
    );
  const closeRight = (id: string) => {
    const ids = paneIds();
    const idx = ids.indexOf(id);
    if (idx >= 0) ide.closeTabs(props.pane, ids.slice(idx + 1));
  };

  createChangeEffect(
    () => props.activeTabId,
    (active) =>
      active &&
      queueMicrotask(() =>
        tabListEl
          ?.querySelector<HTMLElement>('[aria-selected="true"]')
          ?.scrollIntoView({ inline: "nearest", block: "nearest" }),
      ),
  );

  return (
    <div
      class="@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-transparent"
      onPointerDown={() => ide.patchState({ focusedPane: props.pane })}
    >
      <div class="flex h-9 flex-none items-center border-b border-line-subtle bg-subpane/70">
        <div
          ref={tabListEl}
          role="tablist"
          aria-label="Open files"
          class="flex h-full min-w-0 flex-1 items-center overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          onWheel={(e) => {
            const el = e.currentTarget;
            if (el.scrollWidth > el.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
              e.preventDefault();
              el.scrollLeft += e.deltaY;
            }
          }}
        >
          <For each={props.tabs} keyed={(tab) => tab.id}>
            {(tab) => {
              const isActive = () => tab().id === props.activeTabId;
              const isGitDirty = () =>
                tab().kind === "file" && ide.gitModifiedPaths().has(normalizePath(tab().path));
              const lang = () => detectLanguage(tab().path);
              const disambig = () =>
                duplicateNames().has(baseName(tab().path)) ? baseName(parentDir(tab().path)) : "";
              return (
                <div
                  role="tab"
                  tabindex={isActive() ? 0 : -1}
                  aria-selected={isActive() ? "true" : "false"}
                  draggable="true"
                  data-tip={tab().path}
                  class={[
                    "group/tab relative flex h-full max-w-[16rem] flex-none cursor-pointer select-none items-center gap-1.5 border-e border-line-subtle px-2.5 font-mono text-2xs transition-colors",
                    isActive()
                      ? "bg-transparent font-medium text-ink shadow-[inset_0_-1.5px_0_var(--color-river-deep)]"
                      : "bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
                    draggedTab() === tab().id ? "opacity-45" : "",
                  ]}
                  onClick={() => ide.selectPaneTab(props.pane, tab().id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setTabMenu({ tab: tab(), anchor: { x: e.clientX, y: e.clientY } });
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      ide.closeTab(tab().id, props.pane);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      ide.selectPaneTab(props.pane, tab().id);
                      return;
                    }
                    const tabs = props.tabs;
                    const idx = tabs.findIndex((t) => t.id === tab().id);
                    const nextIdx =
                      idx >= 0 && tabs.length >= 2 ? nextTabIndex(e.key, idx, tabs.length) : -1;
                    const nextTab = nextIdx >= 0 ? tabs[nextIdx] : undefined;
                    if (!nextTab) return;
                    e.preventDefault();
                    ide.selectPaneTab(props.pane, nextTab.id);
                    const tablist = e.currentTarget.parentElement;
                    queueMicrotask(() => {
                      tablist?.querySelectorAll<HTMLElement>('[role="tab"]')[nextIdx]?.focus();
                    });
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
                    if (from && from !== tab().id) ide.reorderTab(props.pane, from, tab().id);
                  }}
                >
                  <span class={`text-3xs font-semibold ${lang().badgeClass}`}>{lang().badge}</span>
                  <span class={["truncate", isGitDirty() && !isActive() ? "text-warning" : ""]}>
                    {baseName(tab().path)}
                  </span>
                  <Show when={disambig()}>
                    {(f) => (
                      <span class="flex-none text-3xs font-normal text-ink-faint">{f()}</span>
                    )}
                  </Show>
                  <Show when={tab().diff}>
                    <span class="rounded-xs bg-accent px-1 text-3xs text-river-deep">
                      {tab().diff?.label ?? "Diff"}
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
                    size="2xs"
                    aria-label={`Close ${baseName(tab().path)}`}
                    class={`ms-0.5 rounded-xs text-ink-faint transition-opacity group-hover/tab:opacity-100 group-focus-within/tab:opacity-100 hover:bg-code hover:text-ink [&_svg]:size-2.5 ${isActive() ? "opacity-70" : "opacity-0"}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      ide.closeTab(tab().id, props.pane);
                    }}
                  >
                    <Icon name="close" />
                  </Button>
                </div>
              );
            }}
          </For>
        </div>
        <Menu
          open={Boolean(tabMenu())}
          onOpenChange={(open) => {
            if (!open) setTabMenu(null);
          }}
        >
          <MenuContent align="start" anchor={tabMenu()?.anchor ?? null}>
            <Show when={tabMenu()?.tab}>
              {(tab) => (
                <>
                  <MenuItem onSelect={() => ide.closeTab(tab().id, props.pane)}>
                    <Icon name="close" />
                    <span>{t("common.close")}</span>
                  </MenuItem>
                  <MenuItem onSelect={() => closeOthers(tab().id)}>
                    <Icon name="close" />
                    <span>{t("workspace.ideCloseOtherTabs")}</span>
                  </MenuItem>
                  <MenuItem onSelect={() => closeRight(tab().id)}>
                    <Icon name="close" />
                    <span>Close tabs to right</span>
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem onSelect={() => ide.addFileToChat(tab().path)}>
                    <Icon name="agent" />
                    <span>{t("workspace.ideAgentAddFileToChat")}</span>
                  </MenuItem>
                  <MenuItem onSelect={() => ide.copyPath(tab().path)}>
                    <Icon name="copy" />
                    <span>{t("workspace.ideCopyPath")}</span>
                  </MenuItem>
                  <Show when={isPrimary()}>
                    <MenuItem onSelect={() => ide.openTabBeside(tab().id)}>
                      <Icon name="columns" />
                      <span>{t("workspace.ideOpenToSide")}</span>
                    </MenuItem>
                  </Show>
                </>
              )}
            </Show>
          </MenuContent>
        </Menu>

        <div class="flex flex-none items-center gap-0.5 px-1.5">
          <Show when={canPreview()}>
            <IDETinyBtn
              tip={isPreviewOpen() ? "Edit source" : "Preview"}
              active={isPreviewOpen()}
              class="h-6 text-2xs"
              onClick={() => {
                const id = activeTab()?.id;
                if (id) ide.toggleTabPreview(id);
              }}
            >
              {isPreviewOpen() ? "Source" : t("common.preview")}
            </IDETinyBtn>
          </Show>
          <Show when={activeTab()?.diff && !isPreviewOpen()}>
            <Show when={changedGitFiles().length > 1 && currentChangedIndex() >= 0}>
              <div class="me-1 inline-flex items-center gap-0.5 rounded-xs border border-line-subtle px-1 py-px font-mono text-3xs tabular-nums text-ink-muted">
                <IDEIconBtn
                  size="2xs"
                  icon="chevron-left"
                  label={t("workspace.idePrevChangedFile")}
                  class="[&_svg]:size-2.5"
                  onClick={() => stepChangedFile(-1)}
                />
                <span>
                  {currentChangedIndex() + 1}/{changedGitFiles().length}
                </span>
                <IDEIconBtn
                  size="2xs"
                  icon="chevron-right"
                  label={t("workspace.ideNextChangedFile")}
                  class="[&_svg]:size-2.5"
                  onClick={() => stepChangedFile(1)}
                />
              </div>
            </Show>
            <IDEIconBtn
              icon="chevron-left"
              label="Previous change"
              class="[&_svg]:rotate-90"
              onClick={() => surfaceHandle?.navigateDiff("previous")}
            />
            <IDEIconBtn
              icon="chevron-right"
              label="Next change"
              class="[&_svg]:rotate-90"
              onClick={() => surfaceHandle?.navigateDiff("next")}
            />
            <IDETinyBtn
              tip={t(inlineDiff() ? "workspace.ideSideBySideDiff" : "workspace.ideInlineDiff")}
              class="h-6 text-2xs"
              onClick={() => setInlineDiff((v) => !v)}
            >
              {inlineDiff() ? "Split" : "Inline"}
            </IDETinyBtn>
          </Show>
          <Show when={showDiffAction()}>
            <IDEIconBtn
              icon="git-diff"
              label={t(
                activeTab()?.diff ? "workspace.ideExitDiff" : "workspace.ideCompareWithHead",
              )}
              active={Boolean(activeTab()?.diff)}
              onClick={() => activeTab() && void ide.toggleDiff(activeTab()?.id ?? "")}
            />
          </Show>
          <Show when={isPrimary() && props.tabs.length > 0}>
            <IDEIconBtn
              icon="columns"
              label={t(
                ide.state.splitOpen ? "workspace.ideCloseSplit" : "workspace.ideSplitEditor",
              )}
              active={ide.state.splitOpen}
              class={ide.state.splitOpen ? undefined : "@max-[780px]:hidden"}
              onClick={() => ide.toggleSplit()}
            />
          </Show>
          <Show when={!isPrimary() && ide.state.splitOpen}>
            <IDEIconBtn
              icon="close"
              label={t("workspace.ideCloseSplit")}
              onClick={() => ide.toggleSplit()}
            />
          </Show>
          <Show when={activeTab()}>
            {(cur) => (
              <Menu>
                <MenuTrigger
                  aria-label="Editor actions"
                  data-tip="Editor actions"
                  data-tip-speed="quick"
                  class="inline-grid size-6 min-h-0 cursor-pointer place-items-center rounded-sm border-0 bg-transparent p-0 text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
                >
                  <Icon name="more" />
                </MenuTrigger>
                <MenuContent align="end">
                  <MenuItem onSelect={() => ide.addFileToChat(cur().path)}>
                    <Icon name="agent" />
                    <span>{t("workspace.ideAgentAddFileToChat")}</span>
                  </MenuItem>
                  <MenuItem onSelect={() => ide.copyPath(cur().path)}>
                    <Icon name="copy" />
                    <span>{t("workspace.ideCopyPath")}</span>
                  </MenuItem>
                  <MenuItem onSelect={() => ide.patchPrefs({ wordWrap: !ide.prefs.wordWrap })}>
                    <Icon name={ide.prefs.wordWrap ? "check" : "divider"} />
                    <span>{t("workspace.ideWordWrap")}</span>
                  </MenuItem>
                  <Show when={ide.canWrite()}>
                    <MenuItem
                      onSelect={() => ide.patchPrefs({ formatOnSave: !ide.prefs.formatOnSave })}
                    >
                      <Icon name={ide.prefs.formatOnSave ? "check" : "code"} />
                      <span>{t("workspace.ideFormatOnSave")}</span>
                    </MenuItem>
                  </Show>
                  <MenuSeparator />
                  <MenuItem
                    disabled={props.tabs.length <= 1}
                    onSelect={() => closeOthers(cur().id)}
                  >
                    <Icon name="close" />
                    <span>{t("workspace.ideCloseOtherTabs")}</span>
                  </MenuItem>
                  <MenuItem onSelect={() => closeRight(cur().id)}>
                    <Icon name="close" />
                    <span>Close tabs to right</span>
                  </MenuItem>
                  <MenuItem onSelect={() => ide.closeTabs(props.pane, [...paneIds()])}>
                    <Icon name="close" />
                    <span>{t("workspace.ideCloseAllTabs")}</span>
                  </MenuItem>
                </MenuContent>
              </Menu>
            )}
          </Show>
        </div>
      </div>

      <Show when={activeTab()}>
        {(tab) => (
          <div class="flex h-6 flex-none items-center justify-between gap-2 border-b border-line-subtle/70 px-2 font-mono text-2xs text-ink-faint">
            <div class="flex min-w-0 items-center gap-0.5 overflow-hidden">
              <div class="me-1 flex flex-none items-center gap-0.5">
                <IDEIconBtn
                  size="2xs"
                  icon="chevron-left"
                  label={t("workspace.ideNavigateBack")}
                  disabled={ide.state.navIndex <= 0}
                  onClick={() => ide.navigateHistory(-1)}
                />
                <IDEIconBtn
                  size="2xs"
                  icon="chevron-right"
                  label={t("workspace.ideNavigateForward")}
                  disabled={
                    ide.state.navIndex < 0 || ide.state.navIndex >= ide.state.navHistory.length - 1
                  }
                  onClick={() => ide.navigateHistory(1)}
                />
              </div>
              <For each={segments()} keyed={(seg) => seg.dirPath}>
                {(seg, i) => {
                  const isLast = () => i() === segments().length - 1;
                  return (
                    <>
                      <Show when={i() > 0}>
                        <span class="opacity-50">›</span>
                      </Show>
                      <Show
                        when={!isLast()}
                        fallback={
                          <span class="truncate px-1 py-0.5 font-mono text-2xs font-medium text-ink-soft">
                            {seg().name}
                          </span>
                        }
                      >
                        <button
                          type="button"
                          class="min-h-0 cursor-pointer truncate rounded-xs border-0 bg-transparent px-1 py-0.5 font-mono text-2xs text-ink-faint transition-colors hover:bg-row-hover hover:text-ink"
                          onClick={() => ide.revealInExplorer(seg().dirPath)}
                        >
                          {seg().name}
                        </button>
                      </Show>
                    </>
                  );
                }}
              </For>
              <Show when={tab().diff?.readOnly}>
                <span class="ms-2 rounded-xs bg-code px-1 text-3xs text-ink-muted">
                  Read-only diff
                </span>
              </Show>
            </div>
            <div class="flex flex-none items-center gap-2 text-2xs">
              <Show when={tab().saving}>
                <span class="text-river-deep">Saving…</span>
              </Show>
              <Show when={tab().kind === "file" && tab().dirty && !tab().saving}>
                <IDETinyBtn
                  class="text-2xs text-river-deep"
                  onClick={() => void ide.saveFile(tab().path)}
                >
                  Save {formatShortcut("mod+s")}
                </IDETinyBtn>
              </Show>
            </div>
          </div>
        )}
      </Show>

      <Show
        when={
          ide.state.pendingDiscardTabId && activeTab()?.id === ide.state.pendingDiscardTabId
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
                class="h-5 min-h-0 px-2 text-2xs"
                onClick={() => {
                  ide.patchState({ pendingDiscardTabId: undefined });
                  ide.saveAndCloseTab(tab().id, props.pane);
                }}
              >
                Save & Close
              </Button>
              <InlineConfirm
                confirmLabel="Discard"
                onConfirm={() => ide.forceCloseTab(tab().id, props.pane)}
                onCancel={() => ide.patchState({ pendingDiscardTabId: undefined })}
              />
            </div>
          </div>
        )}
      </Show>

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
              class="h-6 min-h-0 px-2 text-2xs"
              onClick={() =>
                activeTab()?.kind === "file" && void ide.reloadFile(activeTab()?.path ?? "")
              }
            >
              Reload from disk
            </Button>
            <Show when={activeTab()?.conflict && ide.canWrite()}>
              <Button
                variant="danger"
                size="xs"
                class="h-6 min-h-0 px-2 text-2xs"
                onClick={() =>
                  activeTab()?.kind === "file" && void ide.saveFile(activeTab()?.path ?? "", true)
                }
              >
                Overwrite
              </Button>
            </Show>
          </div>
        </div>
      </Show>

      <Show when={!activeTab()}>
        <div class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-ink-muted">
          <p class="m-0 text-sm font-medium text-ink">{t("workspace.ideSelectFileToEdit")}</p>
          <div class="flex flex-wrap items-center justify-center gap-2">
            <Button variant="pill" size="sm" onClick={() => ide.openQuickOpen("files")}>
              <Icon name="search" />
              <span>{t("workspace.ideQuickOpen")}</span>
              <kbd class={`${KBD_CLASS} ms-1`}>{formatShortcut("mod+p")}</kbd>
            </Button>
            <Show when={!ide.prefs.sidebarOpen}>
              <Button variant="ghost" size="sm" onClick={() => ide.toggleSidebar()}>
                <Icon name="sidebar-left" />
                <span>{t("workspace.ideExplorer")}</span>
                <kbd class={`${KBD_CLASS} ms-1`}>{formatShortcut("mod+b")}</kbd>
              </Button>
            </Show>
          </div>
        </div>
      </Show>

      <MonacoEditorSurface
        pane={props.pane}
        tab={activeTab()}
        inlineDiff={inlineDiff()}
        previewOpen={isPreviewOpen()}
        onHandle={(h) => {
          surfaceHandle = h;
          ide.registerHandle(props.pane, h);
        }}
      />
    </div>
  );
}
