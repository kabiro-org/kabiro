import type * as MonacoNS from "monaco-editor";
import { createSignal, For, Show } from "solid-js";
import { Icon } from "../../app/ui/icon";
import { createChangeEffect } from "../../shared/change-effect";
import { baseName, normalizePath } from "./ide-client";
import { detectLanguage } from "./ide-languages";
import { toWorkspaceURI } from "./ide-lsp";
import { defineKabiroMonacoThemes, type IDEThemeMode, monacoThemeName } from "./ide-theme";

export function disposeWorkspaceModel(
  m: typeof MonacoNS | undefined,
  workspaceID: string,
  path: string,
) {
  if (!m) return;
  const uri = m.Uri.parse(toWorkspaceURI(workspaceID, path));
  m.editor.getModel(uri)?.dispose();
}

export function disposeAllWorkspaceModels(m: typeof MonacoNS | undefined, workspaceID: string) {
  if (!m) return;
  for (const model of m.editor.getModels()) {
    if (model.uri.scheme === "kabiro-workspace" && model.uri.authority === workspaceID) {
      model.dispose();
    }
  }
}

export type OpenEditorTab = {
  readonly path: string;
  readonly content: string;
  readonly savedContent: string;
  readonly version: string;
  readonly binary: boolean;
  readonly loading: boolean;
  readonly saving: boolean;
  readonly conflict: boolean;
  readonly error?: string | undefined;
  readonly diffOriginal?: string | undefined;
  readonly diffMode?: boolean | undefined;
};

export type EditorCursor = {
  readonly line: number;
  readonly column: number;
  readonly selectionStart?: number | undefined;
  readonly selectionEnd?: number | undefined;
};

const TAB_DRAG_MIME = "application/x-kabiro-ide-tab";

function MonacoEditorSurface(props: {
  monaco: typeof MonacoNS | undefined;
  workspaceID: string;
  tab: OpenEditorTab | undefined;
  theme: IDEThemeMode;
  canWrite: boolean;
  jumpTarget?: { path: string; line: number; column: number; nonce: number } | undefined;
  onContentChange: (path: string, value: string) => void;
  onSave: (path: string) => void;
  onCursorChange?: ((cursor: EditorCursor) => void) | undefined;
  onAskCoding?:
    | ((path: string, startLine: number, endLine: number, snippet: string) => void)
    | undefined;
}) {
  let codeHost: HTMLDivElement | undefined;
  let diffHost: HTMLDivElement | undefined;
  let editor: MonacoNS.editor.IStandaloneCodeEditor | undefined;
  let diffEditor: MonacoNS.editor.IStandaloneDiffEditor | undefined;
  let origModel: MonacoNS.editor.ITextModel | undefined;
  let origKey = "";
  let activePath = "";
  let ignoreModelChange = false;
  let lastJumpNonce = -1;
  const [editorReady, setEditorReady] = createSignal(false);
  const [diffReady, setDiffReady] = createSignal(false);

  const ensureModel = (m: typeof MonacoNS, tab: OpenEditorTab) => {
    const uri = m.Uri.parse(toWorkspaceURI(props.workspaceID, tab.path));
    const lang = detectLanguage(tab.path).monacoId;
    let model = m.editor.getModel(uri);
    if (!model) {
      model = m.editor.createModel(tab.content, lang, uri);
    } else {
      if (model.getLanguageId() !== lang) m.editor.setModelLanguage(model, lang);
      if (model.getValue() !== tab.content && !tab.loading) {
        ignoreModelChange = true;
        model.setValue(tab.content);
        ignoreModelChange = false;
      }
    }
    return model;
  };

  // Sync theme (re-define themes so active painting's dark surface token stays exact)
  createChangeEffect(
    () => (props.monaco ? `${monacoThemeName(props.theme)}` : undefined),
    (themeName) => {
      if (themeName && props.monaco) {
        defineKabiroMonacoThemes(props.monaco);
        props.monaco.editor.setTheme(themeName);
      }
    },
  );

  // Mount & sync code editor
  createChangeEffect(
    () => props.monaco,
    (m) => {
      const host = codeHost;
      if (!m || !host) return;
      const ed = m.editor.create(host, {
        theme: monacoThemeName(props.theme),
        automaticLayout: true,
        readOnly: !props.canWrite,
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
        scrollBeyondLastLine: false,
        padding: { top: 8, bottom: 16 },
      });
      editor = ed;
      setEditorReady(true);

      ed.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => {
        if (activePath) props.onSave(activePath);
      });
      ed.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyL, () => {
        if (!activePath || !props.onAskCoding) return;
        const sel = ed.getSelection();
        const model = ed.getModel();
        if (!sel || !model) return;
        const snippet = model.getValueInRange(sel).slice(0, 2_000);
        props.onAskCoding(activePath, sel.startLineNumber, sel.endLineNumber, snippet);
      });

      const d1 = ed.onDidChangeModelContent(() => {
        if (ignoreModelChange || !activePath) return;
        const val = ed.getValue();
        props.onContentChange(activePath, val);
      });
      const d2 = ed.onDidChangeCursorPosition((e) => {
        const sel = ed.getSelection();
        props.onCursorChange?.({
          line: e.position.lineNumber,
          column: e.position.column,
          selectionStart: sel?.startLineNumber,
          selectionEnd: sel?.endLineNumber,
        });
      });

      return () => {
        d1.dispose();
        d2.dispose();
        ed.dispose();
        editor = undefined;
        setEditorReady(false);
      };
    },
  );

  // Mount & sync diff editor
  createChangeEffect(
    () => props.monaco,
    (m) => {
      const host = diffHost;
      if (!m || !host) return;
      const diff = m.editor.createDiffEditor(host, {
        theme: monacoThemeName(props.theme),
        automaticLayout: true,
        readOnly: !props.canWrite,
        renderSideBySide: true,
        fontFamily: "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: 13,
        lineHeight: 20,
        minimap: { enabled: false },
        scrollBeyondLastLine: false,
        padding: { top: 8, bottom: 16 },
      });
      const mod = diff.getModifiedEditor();
      mod.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => {
        if (activePath) props.onSave(activePath);
      });
      mod.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyL, () => {
        if (!activePath || !props.onAskCoding) return;
        const sel = mod.getSelection();
        const model = mod.getModel();
        if (!sel || !model) return;
        const snippet = model.getValueInRange(sel).slice(0, 2_000);
        props.onAskCoding(activePath, sel.startLineNumber, sel.endLineNumber, snippet);
      });
      const d1 = mod.onDidChangeModelContent(() => {
        if (ignoreModelChange || !activePath) return;
        props.onContentChange(activePath, mod.getValue());
      });
      const d2 = mod.onDidChangeCursorPosition((e) => {
        const sel = mod.getSelection();
        props.onCursorChange?.({
          line: e.position.lineNumber,
          column: e.position.column,
          selectionStart: sel?.startLineNumber,
          selectionEnd: sel?.endLineNumber,
        });
      });
      diffEditor = diff;
      setDiffReady(true);
      return () => {
        d1.dispose();
        d2.dispose();
        diff.setModel(null);
        diff.dispose();
        origModel?.dispose();
        origModel = undefined;
        origKey = "";
        diffEditor = undefined;
        setDiffReady(false);
      };
    },
  );

  const clearDiffOriginal = () => {
    if (!diffEditor || !origModel) return;
    diffEditor.setModel(null);
    origModel.dispose();
    origModel = undefined;
    origKey = "";
  };

  const bindDiffTab = (
    m: typeof MonacoNS,
    tab: OpenEditorTab,
    model: MonacoNS.editor.ITextModel,
    canWrite: boolean,
  ) => {
    if (!diffEditor) return;
    const lang = detectLanguage(tab.path).monacoId;
    const originalText = tab.diffOriginal ?? "";
    const nextKey = `${tab.path}\0${lang}\0${originalText}`;
    if (!origModel || origKey !== nextKey) {
      const prevOrig = origModel;
      origModel = m.editor.createModel(originalText, lang);
      origKey = nextKey;
      diffEditor.setModel({ original: origModel, modified: model });
      prevOrig?.dispose();
    } else if (diffEditor.getModel()?.modified !== model) {
      diffEditor.setModel({ original: origModel, modified: model });
    }
    diffEditor.updateOptions({ readOnly: !canWrite });
    queueMicrotask(() => diffEditor?.layout());
  };

  // Bind active tab model to code or diff editor whenever tab, content, or editor readiness changes
  createChangeEffect(
    () => ({
      m: props.monaco,
      tab: props.tab,
      isCodeReady: editorReady(),
      isDiffReady: diffReady(),
      canWrite: props.canWrite,
      jump: props.jumpTarget,
    }),
    ({ m, tab, isCodeReady, isDiffReady, canWrite, jump }) => {
      if (!m || !tab || tab.binary) {
        activePath = "";
        clearDiffOriginal();
        if (editor?.getModel()) editor.setModel(null);
        return;
      }
      activePath = tab.path;
      const model = ensureModel(m, tab);
      if (tab.diffMode && isDiffReady) {
        bindDiffTab(m, tab, model, canWrite);
      } else if (!tab.diffMode && isCodeReady && editor) {
        clearDiffOriginal();
        if (editor.getModel() !== model) editor.setModel(model);
        editor.updateOptions({ readOnly: !canWrite });
        queueMicrotask(() => editor?.layout());
      }
      const targetEditor = tab.diffMode ? diffEditor?.getModifiedEditor() : editor;
      if (jump && jump.path === tab.path && jump.nonce !== lastJumpNonce && targetEditor) {
        lastJumpNonce = jump.nonce;
        targetEditor.revealLineInCenter(jump.line);
        targetEditor.setPosition({ lineNumber: jump.line, column: jump.column });
        targetEditor.focus();
      }
    },
  );

  return (
    <div class="relative min-h-0 flex-1 overflow-hidden">
      <div
        ref={codeHost}
        class="absolute inset-0"
        hidden={!props.tab || props.tab.binary || Boolean(props.tab.diffMode)}
      />
      <div
        ref={diffHost}
        class="absolute inset-0"
        hidden={!props.tab || props.tab.binary || !props.tab.diffMode}
      />
      <Show when={props.tab?.binary}>
        <div class="flex h-full items-center justify-center p-6 text-xs text-ink-muted">
          Binary file cannot be edited as text ({props.tab?.path}).
        </div>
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
  workspaceID: string;
  tabs: readonly OpenEditorTab[];
  activePath: string | undefined;
  isPrimary: boolean;
  isSplit: boolean;
  theme: IDEThemeMode;
  canWrite: boolean;
  jumpTarget?: { path: string; line: number; column: number; nonce: number } | undefined;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onReorderTab: (fromPath: string, toPath: string) => void;
  onToggleSplit: () => void;
  onToggleDiff: (path: string) => void;
  onContentChange: (path: string, value: string) => void;
  onSave: (path: string, forceOverwrite?: boolean) => void;
  onReload: (path: string) => void;
  onCursorChange?: ((cursor: EditorCursor) => void) | undefined;
  onAskCoding?:
    | ((path: string, startLine: number, endLine: number, snippet: string) => void)
    | undefined;
  onQuickOpen: () => void;
}) {
  const [draggedTab, setDraggedTab] = createSignal<string | null>(null);
  const activeTab = () => props.tabs.find((t) => t.path === props.activePath);
  const segments = () => {
    const p = activeTab()?.path;
    return p
      ? normalizePath(p)
          .split("/")
          .map((name, idx) => ({ id: `${idx}:${name}`, name }))
      : [];
  };

  return (
    <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-transparent">
      {/* Tab Bar */}
      <div class="flex h-8 flex-none items-center border-b border-line-subtle bg-subpane/70">
        <div
          role="tablist"
          aria-label="Open files"
          class="flex h-full min-w-0 flex-1 items-center overflow-x-auto"
        >
          <For each={props.tabs} keyed={(t) => t.path}>
            {(tab) => {
              const isActive = () => tab().path === props.activePath;
              const isDirty = () => tab().content !== tab().savedContent;
              const lang = () => detectLanguage(tab().path);
              return (
                <div
                  role="tab"
                  tabindex={0}
                  aria-selected={isActive() ? "true" : "false"}
                  draggable="true"
                  title={tab().path}
                  class={[
                    "group/tab flex h-full max-w-[14rem] flex-none cursor-pointer select-none items-center gap-1.5 border-e border-line-subtle px-2.5 font-mono text-[11.5px] transition-colors",
                    isActive()
                      ? "bg-transparent font-medium text-ink shadow-[inset_0_-1.5px_0_var(--color-river-deep)]"
                      : "bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
                    draggedTab() === tab().path ? "opacity-45" : "",
                  ]}
                  onClick={() => props.onSelectTab(tab().path)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      props.onSelectTab(tab().path);
                    }
                  }}
                  onDragStart={(e) => {
                    e.dataTransfer?.setData(TAB_DRAG_MIME, tab().path);
                    setDraggedTab(tab().path);
                  }}
                  onDragEnd={() => setDraggedTab(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const from = e.dataTransfer?.getData(TAB_DRAG_MIME);
                    setDraggedTab(null);
                    if (from && from !== tab().path) props.onReorderTab(from, tab().path);
                  }}
                >
                  <span class={`text-[9.5px] font-semibold ${lang().badgeClass}`}>
                    {lang().badge}
                  </span>
                  <span class="truncate">{baseName(tab().path)}</span>
                  <Show when={tab().diffMode}>
                    <span class="rounded-[3px] bg-accent px-1 text-[9.5px] text-river-deep">
                      Diff
                    </span>
                  </Show>
                  <Show when={isDirty()}>
                    <span
                      class="size-1.5 flex-none rounded-full bg-river-deep"
                      title="Unsaved changes"
                    />
                  </Show>
                  <button
                    type="button"
                    aria-label={`Close ${baseName(tab().path)}`}
                    class="ms-0.5 inline-grid size-4 flex-none cursor-pointer place-items-center rounded-[3px] border-0 bg-transparent p-0 text-ink-faint opacity-70 hover:bg-code hover:text-ink hover:opacity-100 [&_svg]:size-2.5"
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onCloseTab(tab().path);
                    }}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              );
            }}
          </For>
        </div>

        {/* Right Editor Actions */}
        <div class="flex flex-none items-center gap-1 px-2">
          <Show when={activeTab() && !activeTab()?.binary}>
            <button
              type="button"
              title="Toggle inline Git diff against HEAD"
              class={[
                "h-6 cursor-pointer rounded-[4px] border border-line-subtle px-1.5 font-mono text-[10.5px] transition-colors",
                activeTab()?.diffMode
                  ? "border-line-accent bg-accent text-river-deep"
                  : "bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
              ]}
              onClick={() => {
                const cur = activeTab();
                if (cur) props.onToggleDiff(cur.path);
              }}
            >
              Diff
            </button>
            <Show when={props.onAskCoding}>
              <button
                type="button"
                title="Ask Personal Coding about this file (⌘L)"
                class="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[4px] border border-line-subtle bg-transparent px-1.5 font-sans text-[10.5px] font-medium text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-3"
                onClick={() => {
                  const tab = activeTab();
                  if (tab) props.onAskCoding?.(tab.path, 1, 1, "");
                }}
              >
                <Icon name="agent" />
                <span>Ask AI</span>
              </button>
            </Show>
          </Show>
          <Show when={props.isPrimary}>
            <button
              type="button"
              title={props.isSplit ? "Close split editor (⌘\\)" : "Split editor right (⌘\\)"}
              aria-label={props.isSplit ? "Close split editor" : "Split editor right"}
              class={[
                "inline-grid size-6 cursor-pointer place-items-center rounded-[4px] border-0 p-0 [&_svg]:size-3.5",
                props.isSplit
                  ? "bg-accent text-river-deep"
                  : "bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
              ]}
              onClick={() => props.onToggleSplit()}
            >
              <Icon name="dock-window" />
            </button>
          </Show>
        </div>
      </div>

      {/* Breadcrumbs */}
      <Show when={activeTab()}>
        {(tab) => (
          <div class="flex h-6 flex-none items-center justify-between gap-2 border-b border-line-subtle/70 px-3 font-mono text-[11px] text-ink-faint">
            <div class="flex min-w-0 items-center gap-1 overflow-hidden">
              <For each={segments()} keyed={(seg) => seg.id}>
                {(seg, i) => (
                  <>
                    <Show when={i() > 0}>
                      <span class="opacity-50">›</span>
                    </Show>
                    <span
                      class={
                        i() === segments().length - 1
                          ? "truncate font-medium text-ink-soft"
                          : "truncate"
                      }
                    >
                      {seg().name}
                    </span>
                  </>
                )}
              </For>
            </div>
            <div class="flex flex-none items-center gap-2 text-[10.5px]">
              <Show when={tab().saving}>
                <span class="text-river-deep">Saving…</span>
              </Show>
              <Show when={tab().content !== tab().savedContent && !tab().saving}>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent p-0 font-mono text-[10.5px] text-river-deep hover:underline"
                  onClick={() => props.onSave(tab().path)}
                >
                  Save ⌘S
                </button>
              </Show>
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
            <button
              type="button"
              class="cursor-pointer rounded-[4px] border border-line-subtle bg-subpane px-2 py-0.5 text-[11px] text-ink hover:bg-row-hover"
              onClick={() => {
                const cur = activeTab();
                if (cur) props.onReload(cur.path);
              }}
            >
              Reload from disk
            </button>
            <Show when={activeTab()?.conflict && props.canWrite}>
              <button
                type="button"
                class="cursor-pointer rounded-[4px] border-0 bg-danger px-2 py-0.5 text-[11px] font-medium text-white"
                onClick={() => {
                  const cur = activeTab();
                  if (cur) props.onSave(cur.path, true);
                }}
              >
                Overwrite
              </button>
            </Show>
          </div>
        </div>
      </Show>

      {/* Editor Surface or Clean Empty State */}
      <Show
        when={activeTab()}
        fallback={
          <div class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-ink-muted">
            <p class="m-0 text-sm font-medium text-ink">Select a file to start editing</p>
            <div class="flex flex-wrap items-center justify-center gap-2 text-xs">
              <button
                type="button"
                class="cursor-pointer rounded-[5px] border border-line-subtle bg-subpane px-2.5 py-1 font-mono text-[11px] text-ink hover:bg-row-hover"
                onClick={() => props.onQuickOpen()}
              >
                Quick Open ⌘P
              </button>
            </div>
          </div>
        }
      >
        <MonacoEditorSurface
          monaco={props.monaco}
          workspaceID={props.workspaceID}
          tab={activeTab()}
          theme={props.theme}
          canWrite={props.canWrite}
          jumpTarget={props.jumpTarget}
          onContentChange={props.onContentChange}
          onSave={(p) => props.onSave(p)}
          onCursorChange={props.onCursorChange}
          onAskCoding={props.onAskCoding}
        />
      </Show>
    </div>
  );
}
