import { formatShortcut, useShortcut } from "@ui-sdk/solid/shortcuts";
import type * as MonacoNS from "monaco-editor";
import {
  createMemo,
  createSignal,
  createStore,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon, type IconName } from "../../app/ui/icon";
import { resolvedTheme } from "../../app/ui/theme";
import { notify } from "../../app/ui/toast";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import {
  type DiffScope,
  type EditorHandle,
  type IDEChromeState,
  IDEContext,
  type IDEContextValue,
  type IDEPrefs,
  IDETinyBtn,
  type IDEWorkspaceState,
  type OpenEditorTab,
} from "../ide/ide-chrome";
import {
  baseName,
  computeGitGutterHunks,
  createWorkspaceIDEClient,
  IDERequestError,
  normalizePath,
  type SourceChange,
  type WorkspaceGitStatus,
  type WorkspaceIDEClient,
  type WorkspaceRuntimeContext,
} from "../ide/ide-client";
import { IDEConsoleDrawer } from "../ide/ide-console";
import {
  applyWorkspaceModelText,
  disposeAllWorkspaceModels,
  disposeWorkspaceModel,
  getWorkspaceModel,
  IDEEditorPane,
} from "../ide/ide-editor";
import { IDEExplorer } from "../ide/ide-explorer";
import { detectLanguage } from "../ide/ide-languages";
import { createIDELspManager, type IDELspManager } from "../ide/ide-lsp";
import { loadMonaco } from "../ide/ide-monaco";
import { type IDECommandAction, IDEQuickOpen, type QuickOpenMode } from "../ide/ide-quick-open";
import { IDEGitSidebar, IDESearchSidebar } from "../ide/ide-sidebars";
import type { ActivityNavigationRequest, DevelopmentPreviewMessage } from "./ide-messages";

export type IDECompanionBridge = {
  readonly activeFile: () => string | undefined;
  readonly workspaceFiles: () => readonly string[];
  readonly openFile: (path: string, line?: number, opts?: { openDiff?: boolean }) => void;
  readonly onAgentTurnComplete: () => void;
  readonly draftRequest: () => { readonly seq: number; readonly text: string } | undefined;
  readonly consumeDraftRequest: (seq: number) => void;
};

type SidebarTab = "explorer" | "search" | "git";
type DiffPayload = {
  readonly original: string;
  readonly modified?: string;
  readonly readOnly: boolean;
  readonly label: string;
};

const DEFAULT_PREFS: IDEPrefs = {
  sidebarOpen: false,
  sidebarWidth: 248,
  consoleHeight: 230,
  wordWrap: false,
  autoSave: true,
  formatOnSave: false,
  fontSize: 13,
  tabSize: 2,
  insertSpaces: true,
};
const PREFS_KEY = "kabiro:ide-prefs:v1";
const TABS_PREFIX = "kabiro:ide-tabs:";

function readJSON<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? (JSON.parse(raw) as T) : null;
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}
const writeJSON = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {}
};

function clampPrefs(s: Partial<IDEPrefs>): IDEPrefs {
  const num = (v: unknown, min: number, max: number, d: number) =>
    typeof v === "number" ? Math.min(max, Math.max(min, v)) : d;
  const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
  return {
    sidebarOpen: bool(s.sidebarOpen, DEFAULT_PREFS.sidebarOpen),
    sidebarWidth: num(s.sidebarWidth, 180, 440, DEFAULT_PREFS.sidebarWidth),
    consoleHeight: num(s.consoleHeight, 140, 540, DEFAULT_PREFS.consoleHeight),
    wordWrap: bool(s.wordWrap, DEFAULT_PREFS.wordWrap),
    autoSave: bool(s.autoSave, DEFAULT_PREFS.autoSave),
    formatOnSave: bool(s.formatOnSave, DEFAULT_PREFS.formatOnSave),
    fontSize: num(s.fontSize, 11, 20, DEFAULT_PREFS.fontSize),
    tabSize: s.tabSize === 4 ? 4 : 2,
    insertSpaces: bool(s.insertSpaces, DEFAULT_PREFS.insertSpaces),
  };
}

async function resolveDiffPayload(
  c: WorkspaceIDEClient,
  path: string,
  scope: DiffScope,
  headCache: Map<string, string>,
  baseSha?: string,
  deleted = false,
): Promise<DiffPayload> {
  const show = async (ref: string) => {
    const cached = ref === "HEAD" ? headCache.get(path) : undefined;
    if (cached !== undefined) return cached;
    try {
      const r = await c.gitShow(path, ref);
      if (ref === "HEAD") headCache.set(path, r.content);
      return r.content;
    } catch {
      return "";
    }
  };
  if (deleted)
    return {
      original:
        scope === "unstaged" ? (await show(":0:")) || (await show("HEAD")) : await show("HEAD"),
      modified: "",
      readOnly: true,
      label: "Deleted",
    };
  if (scope === "staged" || scope === "base") {
    const [original, modified] = await Promise.all(
      scope === "staged" ? [show("HEAD"), show(":0:")] : [show(baseSha || "HEAD"), show("HEAD")],
    );
    return { original, modified, readOnly: true, label: scope === "staged" ? "Staged" : "Branch" };
  }
  if (scope === "unstaged") {
    const idx = await c
      .gitShow(path, ":0:")
      .then((r) => (r.exists === false ? undefined : r.content))
      .catch(() => undefined);
    return { original: idx ?? (await show("HEAD")), readOnly: false, label: "Diff" };
  }
  return { original: await show("HEAD"), readOnly: false, label: "Diff" };
}

const applyDiff = (tab: OpenEditorTab, d: DiffPayload): OpenEditorTab => ({
  ...tab,
  diffMode: true,
  diffOriginal: d.original,
  diffModified: d.modified,
  diffReadOnly: d.readOnly,
  diffLabel: d.label,
});
const clearDiff = (tab: OpenEditorTab): OpenEditorTab => ({
  ...tab,
  diffMode: false,
  diffReadOnly: false,
  diffModified: undefined,
});
const mergeFastGit = (
  prev: WorkspaceGitStatus | undefined,
  next: WorkspaceGitStatus,
): WorkspaceGitStatus => ({
  ...next,
  ...(next.stashCount === undefined && prev?.stashCount !== undefined
    ? { stashCount: prev.stashCount }
    : {}),
  ...(!next.branches && prev?.branches ? { branches: prev.branches } : {}),
  ...(!next.baseFiles && prev?.baseFiles ? { baseFiles: prev.baseFiles } : {}),
  ...(!next.commits && prev?.commits ? { commits: prev.commits } : {}),
});

function ResizeHandle(props: {
  orientation: "vertical" | "horizontal";
  label: string;
  hidden?: boolean | undefined;
  tinted?: boolean | undefined;
  onPointerDown: (e: PointerEvent) => void;
  onDblClick: () => void;
  onStep?: ((delta: -1 | 1) => void) | undefined;
}) {
  const isVert = () => props.orientation === "vertical";
  return (
    <hr
      tabindex={props.hidden ? -1 : 0}
      hidden={props.hidden}
      aria-orientation={props.orientation}
      aria-label={props.label}
      class={
        isVert()
          ? `relative m-0 grid h-auto w-1.5 flex-none cursor-col-resize place-items-center border-0 outline-none after:h-9 after:w-0.5 after:rounded-pill after:transition-[background-color,height] hover:after:h-14 focus-visible:after:h-14 focus-visible:after:bg-river-deep [&[hidden]]:hidden ${props.tinted ? "bg-line-subtle/40 after:bg-line-strong/50 hover:after:bg-river-deep" : "bg-transparent after:bg-transparent hover:after:bg-river-deep/70"}`
          : "relative m-0 grid h-1.5 w-full flex-none cursor-row-resize place-items-center border-0 bg-transparent outline-none after:h-0.5 after:w-10 after:rounded-pill after:bg-transparent after:transition-[background-color,width] hover:after:w-16 hover:after:bg-river-deep/70 focus-visible:after:w-16 focus-visible:after:bg-river-deep [&[hidden]]:hidden"
      }
      onPointerDown={(e) => props.onPointerDown(e)}
      onDblClick={() => props.onDblClick()}
      onKeyDown={(e) => {
        if (!props.onStep) return;
        if (e.key === (isVert() ? "ArrowLeft" : "ArrowDown")) {
          e.preventDefault();
          props.onStep(-1);
        } else if (e.key === (isVert() ? "ArrowRight" : "ArrowUp")) {
          e.preventDefault();
          props.onStep(1);
        }
      }}
    />
  );
}

function EmptyIDEState(props: {
  message: string;
  subtext?: string | undefined;
  loading?: boolean | undefined;
  error: string;
  onConfigureRuntime?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
}) {
  return (
    <div
      class="empty-workspace flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-subpane p-6 text-center text-ink-muted"
      role="status"
    >
      <Show when={props.loading && !props.error}>
        <span
          class="size-5 animate-spin rounded-full border-2 border-line-strong border-t-river-deep"
          aria-hidden="true"
        />
      </Show>
      <p class="m-0 max-w-md text-sm font-medium text-ink [overflow-wrap:anywhere]">
        {props.error || props.message}
      </p>
      <Show when={props.subtext && !props.error}>
        <p class="m-0 max-w-md font-mono text-[11px] text-ink-faint">{props.subtext}</p>
      </Show>
      <Show when={props.error}>
        <div class="flex flex-wrap items-center justify-center gap-2">
          <Show
            when={
              props.onConfigureRuntime && /actor-template\.json|workspace start/i.test(props.error)
            }
          >
            <Button variant="primary" size="md" onClick={() => props.onConfigureRuntime?.()}>
              {t("workspace.ideConfigureWithAssistant")}
            </Button>
          </Show>
          <Show when={props.onRetry}>
            <Button variant="quiet" size="md" onClick={() => props.onRetry?.()}>
              {t("common.retry")}
            </Button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

type DeveloperIDEProps = {
  projectID: string | undefined;
  allowed: boolean;
  workspaceID: string | undefined;
  preparationFailure?: string | undefined;
  onRetrySelection?: (() => void) | undefined;
  active: boolean;
  onDevelopmentPreview: (message: DevelopmentPreviewMessage) => void;
  navigation?: ActivityNavigationRequest | undefined;
  onNavigationOutcome?: ((id: string, error?: string) => void) | undefined;
  focusServiceLogs?: { id: string; process?: string | undefined } | undefined;
  onFocusServiceLogsHandled?: ((id: string) => void) | undefined;
  onChromeState?: ((state: IDEChromeState) => void) | undefined;
  onOpenLocalIDE?: (() => void) | undefined;
  onConfigureRuntime?: (() => void) | undefined;
  onRegisterBridge?:
    | ((bridge: IDECompanionBridge | undefined, expected?: IDECompanionBridge) => void)
    | undefined;
  onFocusCompanion?: (() => void) | undefined;
};

export function DeveloperIDEWorkspace(props: DeveloperIDEProps) {
  const [monacoMod, setMonacoMod] = createSignal<typeof MonacoNS | undefined>();
  const [monacoError, setMonacoError] = createSignal("");
  const [sidebarTab, setSidebarTab] = createSignal<SidebarTab>("explorer");

  const ensureMonaco = () => {
    if (!untrack(monacoMod))
      void loadMonaco()
        .then(setMonacoMod)
        .catch((c) =>
          setMonacoError(c instanceof Error ? c.message : "Could not load code editor."),
        );
  };

  return (
    <div
      data-kabiro-ide="native"
      data-workspace-id={props.workspaceID}
      class="runtime-workspace-tab relative col-span-full flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-transparent text-ink [&[hidden]]:hidden"
      aria-hidden={!props.active ? "true" : undefined}
      hidden={!props.active}
      inert={!props.active || !props.allowed}
    >
      <Show
        when={props.allowed ? props.workspaceID : undefined}
        keyed
        fallback={
          <EmptyIDEState
            message={t("workspace.idePreparingEditor")}
            error={plainErrorMessage(props.preparationFailure || monacoError() || "")}
            onConfigureRuntime={props.onConfigureRuntime}
            onRetry={props.onRetrySelection}
          />
        }
      >
        {(wsID) => (
          <WorkspaceIDESession
            {...props}
            workspaceID={wsID}
            monaco={monacoMod()}
            monacoError={monacoError()}
            onEnsureMonaco={ensureMonaco}
            sidebarTab={sidebarTab}
            setSidebarTab={setSidebarTab}
          />
        )}
      </Show>
    </div>
  );
}

function WorkspaceIDESession(
  props: Omit<DeveloperIDEProps, "workspaceID"> & {
    workspaceID: string;
    monaco: typeof MonacoNS | undefined;
    monacoError: string;
    onEnsureMonaco: () => void;
    sidebarTab: () => SidebarTab;
    setSidebarTab: (tab: SidebarTab) => void;
  },
) {
  const c = createWorkspaceIDEClient(props.workspaceID);
  const [prefs, setPrefs] = createStore<IDEPrefs>(
    clampPrefs(readJSON<Partial<IDEPrefs>>(PREFS_KEY, {})),
  );
  const patchPrefs = (p: Partial<IDEPrefs>) => setPrefs((s) => Object.assign(s, p));
  const [state, setState] = createStore<IDEWorkspaceState>({
    tabs: [],
    primaryTabIds: [],
    secondaryTabIds: [],
    primaryTabId: undefined,
    secondaryTabId: undefined,
    focusedPane: "primary",
    splitOpen: false,
    splitRatio: 50,
    pendingDiscardTabId: undefined,
    navHistory: [],
    navIndex: -1,
    mruPaths: [],
    gutterHunks: {},
    packageScripts: {},
    cursor: { line: 1, column: 1 },
    allFiles: [],
    filesTruncated: false,
    gitStatus: undefined,
    processes: [],
    processStatus: null,
    diagnostics: [],
    lspStatuses: {},
    consoleOpen: false,
    consoleTab: "terminal",
    consoleMaximized: false,
    focusedService: undefined,
    quickOpenVisible: false,
    quickOpenMode: "files",
    searchFocusNonce: 0,
    searchSeed: "",
    themeRevision: 0,
    refreshToken: 0,
    revealRequest: undefined,
    agentDraftRequest: undefined,
  });
  const patchState = (p: Partial<IDEWorkspaceState>) => setState((s) => Object.assign(s, p));
  const [ensuredBoot, setEnsuredBoot] = createSignal(false);

  type FileDoc = { saved: string; pending?: string; selfSavedAt?: number; resave?: boolean };
  const docs = new Map<string, FileDoc>();
  const getDoc = (path: string): FileDoc => {
    const existing = docs.get(path);
    if (existing) return existing;
    const created: FileDoc = { saved: "" };
    docs.set(path, created);
    return created;
  };
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearTimer = (key: string) => {
    clearTimeout(timers.get(key));
    timers.delete(key);
  };
  const debounce = (key: string, ms: number, fn: () => void) => {
    clearTimer(key);
    timers.set(
      key,
      setTimeout(() => {
        timers.delete(key);
        if (!rt.disposed) fn();
      }, ms),
    );
  };
  const gitHeadCache = new Map<string, string>();
  const paneHandles: { primary?: EditorHandle | undefined; secondary?: EditorHandle | undefined } =
    {};
  const rt = {
    disposed: false,
    tabsRestored: false,
    seq: 0,
    selection: "",
    lsp: undefined as IDELspManager | undefined,
    dragCleanup: undefined as (() => void) | undefined,
    lastNavID: "",
    lastLogID: "",
  };
  let editorStageEl: HTMLDivElement | undefined;

  const runtimeRead = createAsyncRead<
    WorkspaceRuntimeContext,
    { workspaceID: string; projectID: string | undefined }
  >({
    scope: () =>
      props.active && props.allowed
        ? { workspaceID: props.workspaceID, projectID: props.projectID }
        : undefined,
    readSource: ({ projectID }) =>
      projectID
        ? { projectId: projectID, scope: "lifecycle" as const, resourceId: projectID }
        : null,
    fetch: async (_sc, signal) => {
      const ctx = await c.getRuntime(signal);
      if (
        ["ready", "starting", "reconnecting", "unavailable"].includes(ctx.state) ||
        untrack(ensuredBoot)
      )
        return ctx;
      setEnsuredBoot(true);
      return c.ensureRuntime(signal);
    },
    fallbackError: "Workspace is unavailable.",
  });
  const runtimeCtx = runtimeRead.data;

  const showNotice = (msg: string, tone: "info" | "success" | "error" = "info") => {
    const clean = plainErrorMessage(msg);
    if (!clean) return;
    notify[tone](clean);
  };
  const canWrite = () => runtimeCtx()?.canWrite !== false && runtimeCtx()?.state === "ready";
  const effectiveError = () => {
    const ctx = runtimeCtx();
    const startFailed =
      ctx && !["ready", "starting", "reconnecting"].includes(ctx.state) && ensuredBoot()
        ? "Workspace could not start. Click Retry."
        : "";
    return plainErrorMessage(
      runtimeRead.error() ||
        props.monacoError ||
        props.preparationFailure ||
        ctx?.failure ||
        startFailed,
    );
  };
  const isReady = () =>
    Boolean(runtimeCtx()?.state === "ready" && !runtimeRead.error() && !props.monacoError);

  const readBuffer = (path: string) =>
    getWorkspaceModel(props.monaco, c.workspaceID, path)?.getValue() ??
    docs.get(path)?.pending ??
    "";
  const setModelBuffer = (path: string, text: string) => {
    if (getWorkspaceModel(props.monaco, c.workspaceID, path)) {
      const d = docs.get(path);
      if (d) delete d.pending;
      applyWorkspaceModelText(props.monaco, c.workspaceID, path, text);
    } else getDoc(path).pending = text;
  };
  const clearPathTimers = (path: string) => {
    clearTimer(`save:${path}`);
    clearTimer(`gutter:${path}`);
  };
  const openTabInLsp = (
    mgr: IDELspManager | undefined,
    path: string,
    content: string,
    filterLsp?: string,
  ) => {
    const l = detectLanguage(path);
    if (mgr && l.lspId && (!filterLsp || l.lspId === filterLsp))
      mgr.openDocument(path, l.monacoId, l.lspId, content, l.lspLanguageId);
  };

  const gitModifiedPaths = createMemo(
    () => new Set((state.gitStatus?.files ?? []).map((f) => normalizePath(f.path))),
  );
  const dirtyPaths = createMemo(
    () => new Set(state.tabs.filter((t) => t.kind === "file" && t.dirty).map((t) => t.path)),
  );
  const findTab = (id: string | undefined) =>
    id ? state.tabs.find((t) => t.id === id) : undefined;
  const activeTabId = () =>
    state.focusedPane === "secondary" && state.splitOpen
      ? (state.secondaryTabId ?? state.primaryTabId)
      : state.primaryTabId;
  const activeTab = () => findTab(activeTabId());
  const activePath = () => activeTab()?.path;
  const focusedHandle = () =>
    state.focusedPane === "secondary" && state.splitOpen
      ? (paneHandles.secondary ?? paneHandles.primary)
      : paneHandles.primary;

  const openQuickOpen = (quickOpenMode: QuickOpenMode = "files") =>
    patchState({ quickOpenMode, quickOpenVisible: true });
  const toggleSidebar = () => patchPrefs({ sidebarOpen: !prefs.sidebarOpen });
  const toggleConsole = () => patchState({ consoleOpen: !state.consoleOpen });
  const openConsoleTab = (consoleTab: IDEWorkspaceState["consoleTab"], focusedService?: string) =>
    patchState({ consoleOpen: true, consoleTab, ...(focusedService ? { focusedService } : {}) });
  const openSidebar = (tab: SidebarTab) => {
    patchPrefs({ sidebarOpen: true });
    props.setSidebarTab(tab);
  };
  const markSelfMutation = (paths: readonly string[]) => {
    const now = Date.now();
    for (const p of paths) {
      const clean = normalizePath(p);
      if (clean) getDoc(clean).selfSavedAt = now;
    }
  };

  const runningApp = createMemo(() =>
    state.processes.find((p) => p.state === "running" && p.name.startsWith("app")),
  );
  const failedApp = createMemo(() =>
    state.processes.find((p) => p.state === "failed" && p.name.startsWith("app")),
  );
  const failedProcessCount = createMemo(
    () => state.processes.filter((p) => p.state === "failed").length,
  );
  const scriptRunner = createMemo<"bun" | "pnpm" | "yarn" | "npm">(() => {
    const f = state.allFiles;
    if (f.includes("bun.lock") || f.includes("bun.lockb")) return "bun";
    if (f.includes("pnpm-lock.yaml")) return "pnpm";
    if (f.includes("yarn.lock")) return "yarn";
    return f.includes("package-lock.json") ? "npm" : "bun";
  });
  const openPreview = (process: string, label: string) => {
    if (isReady())
      props.onDevelopmentPreview({
        type: "kabiro:open-development-preview",
        attemptID: c.workspaceID,
        workspaceID: c.workspaceID,
        process,
        label,
      });
  };
  const setGitStatus = (next: WorkspaceGitStatus, fast = false) =>
    setState((s) => {
      s.gitStatus = fast ? mergeFastGit(s.gitStatus, next) : next;
    });
  const updateTab = (id: string, fn: (tab: OpenEditorTab) => OpenEditorTab) =>
    setState((s) => {
      s.tabs = s.tabs.map((t) => (t.id === id ? fn(t) : t));
    });

  const scheduleGitRefresh = (fast = false) =>
    debounce("git", 200, () => {
      void c
        .gitStatus(fast)
        .then((st) => !rt.disposed && setGitStatus(st, fast))
        .catch(() => {});
    });
  const refreshFilesAndGit = () => {
    void c
      .listAllFiles()
      .then((r) => !rt.disposed && patchState({ allFiles: r.files, filesTruncated: r.truncated }))
      .catch(() => {});
    scheduleGitRefresh(false);
  };

  async function refreshGutter(path: string) {
    const clean = normalizePath(path);
    if (!untrack(gitModifiedPaths).has(clean)) {
      if (state.gutterHunks[clean])
        setState((s) => {
          delete s.gutterHunks[clean];
        });
      return;
    }
    let headText = gitHeadCache.get(clean);
    if (headText === undefined) {
      try {
        const res = await c.gitShow(clean, "HEAD");
        if (rt.disposed) return;
        headText = res.content;
        gitHeadCache.set(clean, headText);
      } catch {
        return;
      }
    }
    const baseText = headText;
    setState((s) => {
      s.gutterHunks[clean] = computeGitGutterHunks(baseText, readBuffer(clean));
    });
  }

  onSettled(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      if (untrack(dirtyPaths).size > 0) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onUnload);
    const mo = new MutationObserver(() =>
      setState((s) => {
        s.themeRevision += 1;
      }),
    );
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-background", "data-theme"],
    });
    const bodyBg = document.querySelector("body [data-background]");
    if (bodyBg) mo.observe(bodyBg, { attributes: true, attributeFilter: ["data-background"] });
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      mo.disconnect();
    };
  });

  async function loadPackageScripts(files: readonly string[]) {
    if (!files.includes("package.json")) return;
    try {
      const res = await c.readFile("package.json");
      if (rt.disposed || res.binary) return;
      const parsed = JSON.parse(res.content) as { scripts?: Record<string, unknown> };
      const scripts = Object.fromEntries(
        Object.entries(parsed.scripts ?? {}).filter(
          (e): e is [string, string] => typeof e[1] === "string",
        ),
      );
      patchState({ packageScripts: scripts });
    } catch {}
  }

  const makeFileTab = (path: string, unloaded = false): OpenEditorTab => ({
    id: path,
    kind: "file",
    path,
    version: "",
    dirty: false,
    binary: false,
    loading: !unloaded,
    ...(unloaded ? { unloaded: true } : {}),
    saving: false,
    conflict: false,
  });

  async function restoreInitialTabs(
    files: readonly string[],
    truncated: boolean,
    sig: AbortSignal,
  ) {
    if (props.navigation || state.tabs.length) return;
    const saved = readJSON<{ openTabs?: string[]; primaryPath?: string }>(
      `${TABS_PREFIX}${c.workspaceID}`,
      {},
    );
    const existing = new Set(files);
    const toRestore = (saved.openTabs ?? [])
      .filter((p) => truncated || existing.has(p))
      .slice(0, 12);
    if (toRestore.length) {
      const active =
        saved.primaryPath && toRestore.includes(saved.primaryPath)
          ? saved.primaryPath
          : (toRestore[0] as string);
      setState((s) => {
        s.tabs = toRestore.map((p) => makeFileTab(p, p !== active));
        s.primaryTabIds = [...toRestore];
        s.primaryTabId = active;
        s.focusedPane = "primary";
      });
      await fetchFileTab(active);
      return;
    }
    const root = files.filter((f) => !f.includes("/"));
    const landing =
      root.find((f) => /^readme\.md$/i.test(f)) ??
      root.find((f) => f === "package.json") ??
      root[0] ??
      files[0];
    if (landing && !sig.aborted && !rt.disposed && !props.navigation && !state.tabs.length)
      await openFile(landing, false);
  }

  createChangeEffect(isReady, (ready) => {
    if (!ready) return;
    if (props.active && props.allowed && !props.monaco) props.onEnsureMonaco();
    scheduleGitRefresh(false);
    setState((s) => {
      s.refreshToken += 1;
    });
    const bridge: IDECompanionBridge = {
      activeFile: activePath,
      workspaceFiles: () => state.allFiles,
      openFile: (path, line, opts) =>
        void openFile(path, false, {
          ...(line !== undefined ? { line } : {}),
          ...(opts?.openDiff ? { openDiff: true } : {}),
        }),
      onAgentTurnComplete: () => {
        scheduleGitRefresh(true);
        for (const tab of state.tabs)
          if (!tab.dirty && !tab.binary && !tab.loading && !tab.unloaded)
            void reloadFile(tab.path, true);
      },
      draftRequest: () => state.agentDraftRequest,
      consumeDraftRequest: (seq) => {
        if (state.agentDraftRequest?.seq === seq) patchState({ agentDraftRequest: undefined });
      },
    };
    props.onRegisterBridge?.(bridge);
    const ac = new AbortController();
    void (async () => {
      const listed = await c
        .listAllFiles(ac.signal)
        .catch(() => ({ files: [] as string[], truncated: false }));
      if (ac.signal.aborted || rt.disposed) return;
      patchState({ allFiles: listed.files, filesTruncated: listed.truncated });
      void loadPackageScripts(listed.files);
      await restoreInitialTabs(listed.files, listed.truncated, ac.signal);
      if (!ac.signal.aborted && !rt.disposed) rt.tabsRestored = true;
    })();
    return () => {
      ac.abort();
      props.onRegisterBridge?.(undefined, bridge);
    };
  });

  createChangeEffect(
    () => {
      const [run, fail] = [runningApp(), failedApp()];
      return {
        active: props.active,
        ready: isReady(),
        activeFile: activePath(),
        livePreviewLabel: run ? (run.label ?? run.name) : undefined,
        failedServiceLabel: fail ? (fail.label ?? fail.name) : undefined,
        sidebarOpen: prefs.sidebarOpen,
        consoleOpen: state.consoleOpen,
      };
    },
    (snap, prev) => {
      if (prev?.active && !snap.active)
        for (const k of [...timers.keys()]) if (k.startsWith("save:")) void saveFile(k.slice(5));
      if (snap.active && props.allowed && snap.ready && !props.monaco) props.onEnsureMonaco();
      props.onChromeState?.({
        ready: snap.ready,
        activeFile: snap.activeFile,
        livePreviewLabel: snap.livePreviewLabel,
        failedServiceLabel: snap.failedServiceLabel,
        sidebarOpen: snap.sidebarOpen,
        consoleOpen: snap.consoleOpen,
        openQuickOpen: () => openQuickOpen("files"),
        openLivePreview: snap.livePreviewLabel
          ? () => {
              const p = runningApp();
              if (p) openPreview(p.name, p.label ?? p.name);
            }
          : undefined,
        openFailedServiceLogs: snap.failedServiceLabel
          ? () => {
              const p = failedApp();
              if (p) openConsoleTab("services", p.name);
            }
          : undefined,
        openLocalIDE: props.onOpenLocalIDE,
        toggleSidebar,
        toggleConsole,
      });
    },
  );

  const openTabsKey = createMemo(() =>
    state.tabs
      .filter((t) => t.kind === "file")
      .map((t) => t.path)
      .join("\0"),
  );
  createChangeEffect(
    () =>
      isReady()
        ? {
            ...prefs,
            key: openTabsKey(),
            primaryPath:
              findTab(state.primaryTabId)?.kind === "file"
                ? findTab(state.primaryTabId)?.path
                : undefined,
          }
        : undefined,
    (p) => {
      if (!p || !rt.tabsRestored) return;
      debounce("persist", 300, () => {
        const { key, primaryPath, ...rest } = p;
        writeJSON(PREFS_KEY, rest);
        writeJSON(`${TABS_PREFIX}${c.workspaceID}`, {
          openTabs: key ? key.split("\0") : [],
          ...(primaryPath ? { primaryPath } : {}),
        });
      });
    },
  );

  const syncTabForFileEvent = (ev: SourceChange) => {
    if (ev.kind === "resync") {
      for (const tab of state.tabs)
        if (tab.kind === "file" && !tab.dirty && !tab.saving && !tab.binary && !tab.unloaded)
          void reloadFile(tab.path, true);
      return;
    }
    const open = ev.path
      ? state.tabs.find((t) => t.kind === "file" && t.path === ev.path)
      : undefined;
    if (!open) return;
    if (
      (ev.kind === "updated" || ev.kind === "added") &&
      !open.dirty &&
      !open.saving &&
      !open.unloaded
    )
      void reloadFile(ev.path, true);
    else if (ev.kind === "deleted") {
      if (!open.dirty) forceCloseTab(open.id);
      else
        updateTab(open.id, (t) => ({
          ...t,
          conflict: true,
          error: "File was deleted on disk. Save to recreate or close tab.",
        }));
    }
  };

  const onFileEvent = (ev: SourceChange) => {
    if (
      ev.kind !== "resync" &&
      ev.path &&
      Date.now() - (docs.get(ev.path)?.selfSavedAt ?? 0) < 3_000
    )
      return;
    if (ev.kind === "added" || ev.kind === "deleted" || ev.kind === "resync") {
      debounce("sse-tree", 250, () => {
        setState((s) => {
          s.refreshToken += 1;
        });
        refreshFilesAndGit();
      });
    } else scheduleGitRefresh(true);
    syncTabForFileEvent(ev);
  };

  createChangeEffect(
    () => Boolean(props.active && runtimeCtx()?.state === "ready"),
    (live) => {
      if (!live) return;
      const stopFiles = c.watchFiles(onFileEvent);
      const stopProcs = c.subscribeProcesses(
        (processes) => patchState({ processes }),
        (processStatus) => patchState({ processStatus }),
      );
      return () => {
        clearTimer("sse-tree");
        stopFiles();
        stopProcs();
      };
    },
  );

  createChangeEffect(
    () => (runtimeCtx()?.state === "ready" ? props.monaco : undefined),
    (m) => {
      if (!m) return;
      const localLsp = createIDELspManager({
        monaco: m,
        client: c,
        onDiagnosticsChange: (diagnostics) => patchState({ diagnostics }),
        onStatusChange: (lspStatuses) => patchState({ lspStatuses }),
        onOpenLocation: (path, line, col) => void openFile(path, undefined, { line, column: col }),
      });
      rt.lsp = localLsp;
      for (const tab of state.tabs)
        if (tab.kind === "file" && !tab.binary && !tab.loading && !tab.unloaded)
          openTabInLsp(localLsp, tab.path, readBuffer(tab.path));
      return () => {
        localLsp.dispose();
        if (rt.lsp === localLsp) rt.lsp = undefined;
      };
    },
  );

  createChangeEffect(
    () => (isReady() ? props.navigation : undefined),
    (nav) => {
      if (!nav || nav.id === rt.lastNavID || nav.workspaceID !== props.workspaceID) return;
      rt.lastNavID = nav.id;
      void openFile(nav.path, false, {
        line: nav.line ?? 1,
        column: 1,
        openDiff: nav.kind === "diff",
      })
        .then(() => props.onNavigationOutcome?.(nav.id))
        .catch((cause) =>
          props.onNavigationOutcome?.(
            nav.id,
            cause instanceof Error ? cause.message : "Could not open file.",
          ),
        );
    },
  );

  createChangeEffect(
    () => (isReady() ? props.focusServiceLogs : undefined),
    (req) => {
      if (!req || req.id === rt.lastLogID) return;
      rt.lastLogID = req.id;
      openConsoleTab("services", req.process);
      props.onFocusServiceLogsHandled?.(req.id);
    },
  );

  createChangeEffect(
    () => ({
      primary: state.primaryTabId,
      secondary: state.splitOpen ? state.secondaryTabId : undefined,
      activeFilePath: activeTab()?.kind === "file" ? activeTab()?.path : undefined,
      head: state.gitStatus?.head,
      mods: gitModifiedPaths(),
    }),
    ({ primary, secondary, activeFilePath }, prev) => {
      if (state.gitStatus?.head !== prev?.head) gitHeadCache.clear();
      if (activeFilePath && activeFilePath !== prev?.activeFilePath)
        setState((s) => {
          s.mruPaths = [activeFilePath, ...s.mruPaths.filter((p) => p !== activeFilePath)].slice(
            0,
            20,
          );
        });
      if (!isReady()) return;
      for (const id of [primary, secondary]) {
        const t = findTab(id);
        if (t?.kind !== "file") continue;
        if (t.unloaded) void ensureTabLoaded(t.id);
        else if (!t.binary && !t.loading) void refreshGutter(t.path);
      }
    },
  );

  const recordNav = (path: string, line = 1, column = 1) => {
    const cur = state.navHistory[state.navIndex];
    if (cur && cur.path === path && Math.abs(cur.line - line) <= 1) return;
    setState((s) => {
      s.navHistory = [...s.navHistory.slice(0, s.navIndex + 1), { path, line, column }].slice(-50);
      s.navIndex = s.navHistory.length - 1;
    });
  };
  const navigateHistory = (delta: -1 | 1) => {
    const target = state.navHistory[state.navIndex + delta];
    if (!target) return;
    setState((s) => {
      s.navIndex += delta;
    });
    void openFile(target.path, undefined, {
      line: target.line,
      column: target.column,
      skipRecord: true,
    });
  };

  const paneTabIds = (pane: "primary" | "secondary") =>
    pane === "secondary" ? state.secondaryTabIds : state.primaryTabIds;
  const paneTabs = (pane: "primary" | "secondary") => {
    const byId = new Map(state.tabs.map((tab) => [tab.id, tab] as const));
    return paneTabIds(pane)
      .map((id) => byId.get(id))
      .filter((t): t is OpenEditorTab => Boolean(t));
  };
  const loadDiff = (path: string, scope: DiffScope = "working", deleted = false) =>
    resolveDiffPayload(c, path, scope, gitHeadCache, state.gitStatus?.baseSha, deleted);

  function selectTargetPane(
    tabId: string,
    navPath: string | undefined,
    beside?: boolean,
    line?: number,
    col?: number,
    skip = false,
  ) {
    const cur = !skip && navPath ? untrack(activeTab) : undefined;
    if (cur?.kind === "file" && cur.path !== navPath) {
      const pos = focusedHandle()?.getCursor();
      recordNav(cur.path, pos?.line ?? 1, pos?.column ?? 1);
    }
    const target: "primary" | "secondary" =
      beside !== undefined
        ? beside
          ? "secondary"
          : "primary"
        : state.splitOpen && state.focusedPane === "secondary"
          ? "secondary"
          : "primary";
    setState((s) => {
      const list = target === "secondary" ? s.secondaryTabIds : s.primaryTabIds;
      if (!list.includes(tabId)) list.push(tabId);
      if (target === "secondary") {
        s.splitOpen = true;
        s.secondaryTabId = tabId;
      } else s.primaryTabId = tabId;
      s.focusedPane = target;
    });
    if (line) paneHandles[target]?.jumpTo(tabId, line, col ?? 1);
    if (navPath && !skip) recordNav(navPath, line ?? 1, col ?? 1);
  }

  function upsertReadOnlyDiff(id: string, path: string, diff: DiffPayload) {
    setState((s) => {
      if (s.tabs.some((t) => t.id === id))
        s.tabs = s.tabs.map((t) => (t.id === id ? applyDiff(t, diff) : t));
      else
        s.tabs.push(
          applyDiff({ ...makeFileTab(path, false), id, kind: "diff", loading: false }, diff),
        );
    });
    selectTargetPane(id, undefined, undefined, undefined, undefined, true);
  }

  async function openCommitFileDiff(
    rawPath: string,
    parentSha: string,
    commitSha: string,
    status: string,
    oldPath?: string,
  ) {
    const path = normalizePath(rawPath);
    if (!path) return;
    const showAt = (p: string, ref: string) =>
      ref
        ? c
            .gitShow(p, ref)
            .then((r) => r.content)
            .catch(() => "")
        : Promise.resolve("");
    const [original, modified] = await Promise.all([
      status === "A"
        ? Promise.resolve("")
        : showAt(oldPath ? normalizePath(oldPath) : path, parentSha),
      status === "D" ? Promise.resolve("") : showAt(path, commitSha),
    ]);
    if (!rt.disposed)
      upsertReadOnlyDiff(`diff:commit:${commitSha}:${path}`, path, {
        original,
        modified,
        readOnly: true,
        label: commitSha.slice(0, 7),
      });
  }

  async function fetchFileTab(path: string, opts?: { openDiff?: boolean; diffScope?: DiffScope }) {
    getDoc(path).saved = "";
    try {
      const file = await c.readFile(path);
      if (rt.disposed || !findTab(path)) return;
      const diff = opts?.openDiff ? await loadDiff(path, opts.diffScope) : undefined;
      if (rt.disposed || !findTab(path)) return;
      getDoc(path).saved = file.content;
      setModelBuffer(path, file.content);
      updateTab(path, (tab) => {
        const loaded: OpenEditorTab = {
          ...tab,
          version: file.version,
          dirty: false,
          binary: file.binary,
          loading: false,
          unloaded: false,
        };
        return diff ? applyDiff(loaded, diff) : loaded;
      });
      if (!file.binary) {
        openTabInLsp(rt.lsp, path, file.content);
        void refreshGutter(path);
      }
    } catch (cause) {
      if (!rt.disposed)
        updateTab(path, (t) => ({
          ...t,
          loading: false,
          unloaded: false,
          error: cause instanceof Error ? plainErrorMessage(cause.message) : "Could not read file.",
        }));
    }
  }

  function ensureTabLoaded(tabId: string, opts?: { openDiff?: boolean; diffScope?: DiffScope }) {
    const tab = findTab(tabId);
    if (tab?.kind !== "file" || !tab.unloaded) return Promise.resolve();
    updateTab(tabId, (t) => ({ ...t, unloaded: false, loading: true }));
    return fetchFileTab(tab.path, opts);
  }

  async function openFile(
    rawPath: string,
    beside?: boolean,
    opts?: {
      line?: number;
      column?: number;
      openDiff?: boolean;
      diffScope?: DiffScope;
      deleted?: boolean;
      skipRecord?: boolean;
    },
  ) {
    const path = normalizePath(rawPath);
    if (!path) return;
    if (opts?.deleted && opts.openDiff) {
      const scope = opts.diffScope ?? "working";
      const diff = await loadDiff(path, scope, true);
      if (!rt.disposed) upsertReadOnlyDiff(`diff:deleted:${scope}:${path}`, path, diff);
      return;
    }
    const existing = findTab(path);
    let pendingLoad: Promise<void> | undefined;
    if (!existing) {
      setState((s) => {
        s.tabs.push(makeFileTab(path, false));
      });
      pendingLoad = fetchFileTab(path, opts);
    } else if (existing.unloaded) pendingLoad = ensureTabLoaded(existing.id, opts);
    selectTargetPane(path, path, beside, opts?.line, opts?.column, opts?.skipRecord);
    if (pendingLoad) return pendingLoad;
    if (opts?.openDiff) {
      const diff = await loadDiff(path, opts.diffScope, opts.deleted);
      if (!rt.disposed) updateTab(path, (t) => applyDiff(t, diff));
    } else if (existing?.diffMode) updateTab(path, clearDiff);
  }

  const shouldSkipCleanReload = (path: string, altBefore: number | undefined, version: string) => {
    const cur = findTab(path);
    const altNow = getWorkspaceModel(props.monaco, c.workspaceID, path)?.getAlternativeVersionId();
    return Boolean(
      !cur ||
        cur.saving ||
        cur.dirty ||
        altNow !== altBefore ||
        (version && version === cur.version),
    );
  };

  async function reloadFile(path: string, onlyIfClean = false) {
    const prevTab = findTab(path);
    if (prevTab?.unloaded) return onlyIfClean ? undefined : ensureTabLoaded(path);
    const altBefore = getWorkspaceModel(
      props.monaco,
      c.workspaceID,
      path,
    )?.getAlternativeVersionId();
    try {
      const file = await c.readFile(path, undefined, onlyIfClean ? prevTab?.version : undefined);
      if (rt.disposed || file.notModified) return;
      if (onlyIfClean && shouldSkipCleanReload(path, altBefore, file.version)) return;
      getDoc(path).saved = file.content;
      setModelBuffer(path, file.content);
      updateTab(path, (t) => ({
        ...t,
        version: file.version,
        dirty: false,
        conflict: false,
        error: undefined,
      }));
      rt.lsp?.changeDocument(path, detectLanguage(path).lspId, file.content);
      void refreshGutter(path);
    } catch (cause) {
      if (!onlyIfClean && !rt.disposed)
        showNotice(cause instanceof Error ? cause.message : "Could not reload file.", "error");
    }
  }

  const formatTab = async (path: string) => {
    const h =
      state.primaryTabId === path
        ? paneHandles.primary
        : state.secondaryTabId === path
          ? paneHandles.secondary
          : undefined;
    await h?.format().catch(() => {});
  };

  const finishResave = (path: string, d: FileDoc) => {
    if (!d.resave || rt.disposed) return;
    d.resave = false;
    const latest = findTab(path);
    if (latest && !latest.saving && !latest.conflict && latest.dirty) void saveFile(path);
  };

  async function saveFile(path: string, forceOverwrite = false, format = false): Promise<boolean> {
    const tab = findTab(path);
    if (tab?.kind !== "file" || tab.binary || tab.unloaded || tab.diffReadOnly || !canWrite())
      return true;
    if (format && !forceOverwrite && prefs.formatOnSave) await formatTab(path);
    clearTimer(`save:${path}`);
    const d = getDoc(path);
    if (tab.saving) {
      d.resave = true;
      return false;
    }
    const content = readBuffer(path);
    if (!forceOverwrite && content === d.saved) return true;
    updateTab(path, (t) => ({ ...t, saving: true, error: undefined }));
    d.selfSavedAt = Date.now();
    try {
      const res = await c.writeFile(path, content, forceOverwrite ? "" : tab.version);
      if (rt.disposed) return false;
      d.selfSavedAt = Date.now();
      d.saved = content;
      const stillDirty = readBuffer(path) !== content;
      updateTab(path, (t) => ({
        ...t,
        version: res.version,
        dirty: stillDirty,
        saving: false,
        conflict: false,
      }));
      rt.lsp?.saveDocument(path, detectLanguage(path).lspId);
      scheduleGitRefresh(true);
      void refreshGutter(path);
      return !stillDirty;
    } catch (cause) {
      delete d.selfSavedAt;
      if (rt.disposed) return false;
      updateTab(path, (t) => ({
        ...t,
        saving: false,
        conflict: cause instanceof IDERequestError && cause.status === 409,
        error: cause instanceof Error ? plainErrorMessage(cause.message) : "Could not save file.",
      }));
      return false;
    } finally {
      finishResave(path, d);
    }
  }

  function handleContentChange(path: string, value: string) {
    const d = getDoc(path);
    delete d.pending;
    const isDirty = value !== d.saved;
    const existing = findTab(path);
    if (existing && existing.dirty !== isDirty) updateTab(path, (t) => ({ ...t, dirty: isDirty }));
    rt.lsp?.changeDocument(path, detectLanguage(path).lspId, value);
    const cachedHead = gitHeadCache.get(path);
    if (cachedHead !== undefined) {
      debounce(`gutter:${path}`, 400, () => {
        setState((s) => {
          s.gutterHunks[path] = computeGitGutterHunks(cachedHead, readBuffer(path));
        });
      });
    }
    clearTimer(`save:${path}`);
    if (prefs.autoSave) debounce(`save:${path}`, 900, () => void saveFile(path));
  }

  const collapseSplitIfEmpty = (s: IDEWorkspaceState) => {
    if (!s.splitOpen) return;
    if (!s.primaryTabIds.length && s.secondaryTabIds.length) {
      s.primaryTabIds = [...s.secondaryTabIds];
      s.primaryTabId = s.secondaryTabId ?? s.secondaryTabIds[0];
      s.secondaryTabIds = [];
    }
    if (!s.secondaryTabIds.length) {
      s.secondaryTabId = undefined;
      s.splitOpen = false;
      s.focusedPane = "primary";
    }
  };

  function forceCloseTab(tabId: string, pane?: "primary" | "secondary") {
    setState((s) => {
      if (pane !== "secondary") {
        s.primaryTabIds = s.primaryTabIds.filter((id) => id !== tabId);
        if (s.primaryTabId === tabId) s.primaryTabId = s.primaryTabIds[0];
      }
      if (pane !== "primary") {
        s.secondaryTabIds = s.secondaryTabIds.filter((id) => id !== tabId);
        if (s.secondaryTabId === tabId) s.secondaryTabId = s.secondaryTabIds[0];
      }
      collapseSplitIfEmpty(s);
    });
    if (state.primaryTabIds.includes(tabId) || state.secondaryTabIds.includes(tabId)) return;
    const target = findTab(tabId);
    paneHandles.primary?.evictViewState(tabId);
    paneHandles.secondary?.evictViewState(tabId);
    if (state.pendingDiscardTabId === tabId) patchState({ pendingDiscardTabId: undefined });
    if (target?.kind === "file") {
      const p = target.path;
      clearPathTimers(p);
      docs.delete(p);
      gitHeadCache.delete(p);
      setState((s) => {
        delete s.gutterHunks[p];
      });
      if (!target.unloaded) {
        rt.lsp?.closeDocument(p, detectLanguage(p).lspId);
        disposeWorkspaceModel(props.monaco, c.workspaceID, p);
      }
    }
    patchState({ tabs: state.tabs.filter((t) => t.id !== tabId) });
  }

  function closeTab(tabId: string, pane?: "primary" | "secondary") {
    const other = pane === "primary" ? "secondary" : pane === "secondary" ? "primary" : undefined;
    if (other && paneTabIds(other).includes(tabId)) return forceCloseTab(tabId, pane);
    const tab = findTab(tabId);
    if (tab?.kind === "file" && !tab.binary && tab.dirty && canWrite()) {
      if (prefs.autoSave)
        return void saveFile(tab.path, false, true).then((ok) => ok && forceCloseTab(tabId, pane));
      selectTargetPane(tabId, undefined, pane === "secondary", undefined, undefined, true);
      return patchState({ pendingDiscardTabId: tabId });
    }
    forceCloseTab(tabId, pane);
  }

  const toggleSplit = () =>
    setState((s) => {
      s.splitOpen = !s.splitOpen;
      if (!s.splitOpen) {
        const secOnly = s.secondaryTabIds.filter((id) => !s.primaryTabIds.includes(id));
        s.primaryTabIds = [...s.primaryTabIds, ...secOnly];
        s.primaryTabId ??= s.secondaryTabId ?? secOnly[0];
        s.secondaryTabIds = [];
        s.secondaryTabId = undefined;
        s.focusedPane = "primary";
        return;
      }
      const alt =
        s.secondaryTabIds[0] ??
        s.primaryTabIds.find((id) => id !== s.primaryTabId) ??
        s.primaryTabId;
      if (!s.secondaryTabIds.length && alt) s.secondaryTabIds = [alt];
      s.secondaryTabId ??= alt;
    });

  async function toggleDiff(tabId: string) {
    const tab = findTab(tabId);
    if (tab?.kind !== "file") return;
    if (tab.unloaded) return ensureTabLoaded(tabId, { openDiff: true });
    if (tab.diffMode) return updateTab(tabId, clearDiff);
    const diff = await loadDiff(tab.path);
    if (!rt.disposed) updateTab(tabId, (t) => applyDiff(t, diff));
  }

  function renameOpenTabs(path: string, nextPath: string) {
    const matches = (p: string) => p === path || p.startsWith(`${path}/`);
    const rw = (p: string) => (p === path ? nextPath : `${nextPath}${p.slice(path.length)}`);
    for (const tab of state.tabs) {
      if (tab.kind !== "file" || !matches(tab.path) || tab.unloaded) continue;
      const [renamed, content] = [rw(tab.path), readBuffer(tab.path)];
      getDoc(renamed).saved = docs.get(tab.path)?.saved ?? "";
      docs.delete(tab.path);
      rt.lsp?.closeDocument(tab.path, detectLanguage(tab.path).lspId);
      disposeWorkspaceModel(props.monaco, c.workspaceID, tab.path);
      setModelBuffer(renamed, content);
      paneHandles.primary?.evictViewState(tab.id);
      paneHandles.secondary?.evictViewState(tab.id);
      clearPathTimers(tab.path);
      if (!tab.binary && !tab.loading) openTabInLsp(rt.lsp, renamed, content);
    }
    setState((s) => {
      s.tabs = s.tabs.map((t) =>
        t.kind === "file" && matches(t.path) ? { ...t, id: rw(t.path), path: rw(t.path) } : t,
      );
      s.primaryTabIds = s.primaryTabIds.map((id) => (matches(id) ? rw(id) : id));
      s.secondaryTabIds = s.secondaryTabIds.map((id) => (matches(id) ? rw(id) : id));
      if (s.primaryTabId && matches(s.primaryTabId)) s.primaryTabId = rw(s.primaryTabId);
      if (s.secondaryTabId && matches(s.secondaryTabId)) s.secondaryTabId = rw(s.secondaryTabId);
      if (s.pendingDiscardTabId && matches(s.pendingDiscardTabId))
        s.pendingDiscardTabId = rw(s.pendingDiscardTabId);
      s.mruPaths = s.mruPaths.map((p) => (matches(p) ? rw(p) : p));
      s.navHistory = s.navHistory.map((l) => (matches(l.path) ? { ...l, path: rw(l.path) } : l));
    });
  }

  function handleFileMutated(
    kind: "rename" | "delete" | "create",
    path: string,
    nextPath?: string,
  ) {
    markSelfMutation(nextPath ? [path, nextPath] : [path]);
    refreshFilesAndGit();
    if (kind === "delete") {
      const matches = (p: string) => p === path || p.startsWith(`${path}/`);
      for (const tab of [...state.tabs]) if (matches(tab.path)) forceCloseTab(tab.id);
      setState((s) => {
        s.mruPaths = s.mruPaths.filter((p) => !matches(p));
        s.navHistory = s.navHistory.filter((l) => !matches(l.path));
        s.navIndex = Math.min(s.navIndex, s.navHistory.length - 1);
      });
    } else if (kind === "rename" && nextPath) renameOpenTabs(path, nextPath);
  }

  const openAgentWithPrompt = (prompt?: string) => {
    props.onFocusCompanion?.();
    patchState({ agentDraftRequest: { seq: ++rt.seq, text: prompt ?? "" } });
  };
  const beginDrag = (onMove: (ev: PointerEvent) => void) => {
    rt.dragCleanup?.();
    document.body.classList.add("select-none");
    const stop = () => {
      document.body.classList.remove("select-none");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", stop);
      window.removeEventListener("pointercancel", stop);
      if (rt.dragCleanup === stop) rt.dragCleanup = undefined;
    };
    rt.dragCleanup = stop;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", stop);
    window.addEventListener("pointercancel", stop);
  };
  const setSidebarWidth = (w: number) =>
    patchPrefs({ sidebarWidth: Math.min(440, Math.max(180, w)) });
  const setConsoleHeight = (h: number) => {
    patchState({ consoleMaximized: false });
    patchPrefs({ consoleHeight: Math.min(540, Math.max(140, h)) });
  };
  const openSearch = () => {
    openSidebar("search");
    patchState({ searchSeed: rt.selection, searchFocusNonce: state.searchFocusNonce + 1 });
  };

  const ideReady = () => Boolean(props.active && isReady());
  const ideNonTerm = () =>
    ideReady() &&
    !(document.activeElement instanceof HTMLElement && document.activeElement.closest(".xterm"));
  const shortcuts: ReadonlyArray<readonly [string, () => void, () => boolean]> = [
    ["mod+p", () => openQuickOpen("files"), ideReady],
    ["mod+shift+p", () => openQuickOpen("commands"), ideReady],
    ["mod+shift+o", () => openQuickOpen("symbols"), ideNonTerm],
    ["ctrl+-", () => navigateHistory(-1), ideNonTerm],
    ["ctrl+shift+-", () => navigateHistory(1), ideNonTerm],
    [
      "mod+e",
      () => {
        const n = state.mruPaths.find(
          (p) => p !== activePath() && state.tabs.some((t) => t.id === p),
        );
        if (n) void openFile(n);
      },
      ideNonTerm,
    ],
    ["mod+=", () => patchPrefs({ fontSize: Math.min(20, prefs.fontSize + 1) }), ideNonTerm],
    ["mod+-", () => patchPrefs({ fontSize: Math.max(11, prefs.fontSize - 1) }), ideNonTerm],
    [
      "mod+s",
      () => {
        const tab = untrack(activeTab);
        if (tab?.kind === "file") void saveFile(tab.path, false, true);
      },
      ideReady,
    ],
    ["mod+shift+f", openSearch, ideNonTerm],
    ["mod+shift+e", () => openSidebar("explorer"), ideNonTerm],
    ["ctrl+shift+g", () => openSidebar("git"), ideNonTerm],
    ["mod+shift+m", () => openConsoleTab("problems"), ideNonTerm],
    ["mod+b", toggleSidebar, ideNonTerm],
    ["mod+shift+a", () => openAgentWithPrompt(), ideNonTerm],
    ["ctrl+`", toggleConsole, ideReady],
    ["alt+`", toggleConsole, ideReady],
    ["mod+\\", toggleSplit, ideNonTerm],
    [
      "alt+w",
      () => {
        const id = untrack(activeTabId);
        if (id) closeTab(id, state.focusedPane);
      },
      ideNonTerm,
    ],
    ["alt+z", () => patchPrefs({ wordWrap: !prefs.wordWrap }), ideNonTerm],
  ];
  for (const [keys, run, when] of shortcuts) useShortcut(keys, run, { allowInInput: true, when });

  onCleanup(() => {
    rt.disposed = true;
    rt.dragCleanup?.();
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    disposeAllWorkspaceModels(props.monaco, c.workspaceID);
  });

  const restartLsp = (lspId?: string) => {
    if (!rt.lsp) return;
    rt.lsp.restart(lspId);
    for (const tab of state.tabs)
      if (tab.kind === "file" && !tab.binary && !tab.loading && !tab.unloaded)
        openTabInLsp(rt.lsp, tab.path, readBuffer(tab.path), lspId);
    showNotice(lspId ? `Restarted ${lspId} language server.` : "Restarted language servers.");
  };
  const activeLang = () => (activePath() ? detectLanguage(activePath() as string) : undefined);
  const errorCount = () => state.diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = () => state.diagnostics.filter((d) => d.severity === "warning").length;
  const cycleIndent = () =>
    patchPrefs(
      prefs.insertSpaces && prefs.tabSize === 2
        ? { tabSize: 4 }
        : prefs.insertSpaces && prefs.tabSize === 4
          ? { insertSpaces: false }
          : { insertSpaces: true, tabSize: 2 },
    );

  const ideCommands = createMemo<IDECommandAction[]>(() => {
    const rows: Array<readonly [string, string, string, IconName, () => void, string?]> = [
      [
        "format",
        "Editor",
        t("workspace.ideFormatDocument"),
        "code",
        () => void focusedHandle()?.format(),
        "alt+shift+f",
      ],
      [
        "toggle-format-on-save",
        "Editor",
        `${t("workspace.ideFormatOnSave")}: ${prefs.formatOnSave ? "On" : "Off"}`,
        "check",
        () => patchPrefs({ formatOnSave: !prefs.formatOnSave }),
      ],
      [
        "toggle-wrap",
        "Editor",
        t("workspace.ideWordWrap"),
        "divider",
        () => patchPrefs({ wordWrap: !prefs.wordWrap }),
        "alt+z",
      ],
      [
        "cycle-indent",
        "Editor",
        `Indentation (${prefs.insertSpaces ? `Spaces: ${prefs.tabSize}` : `Tabs: ${prefs.tabSize}`})`,
        "code",
        cycleIndent,
      ],
      [
        "font-inc",
        "Editor",
        "Zoom In (Increase Font Size)",
        "plus",
        () => patchPrefs({ fontSize: Math.min(20, prefs.fontSize + 1) }),
        "mod+=",
      ],
      [
        "font-dec",
        "Editor",
        "Zoom Out (Decrease Font Size)",
        "minus",
        () => patchPrefs({ fontSize: Math.max(11, prefs.fontSize - 1) }),
        "mod+-",
      ],
      [
        "font-reset",
        "Editor",
        "Reset Font Size (13px)",
        "refresh",
        () => patchPrefs({ fontSize: 13 }),
      ],
      [
        "toggle-split",
        "View",
        t(state.splitOpen ? "workspace.ideCloseSplit" : "workspace.ideSplitEditor"),
        "columns",
        toggleSplit,
        "mod+\\",
      ],
      [
        "toggle-diff",
        "Git",
        t("workspace.ideCompareWithHead"),
        "git-diff",
        () => activeTabId() && void toggleDiff(activeTabId() as string),
      ],
      [
        "toggle-terminal",
        "Terminal",
        t("workspace.ideToggleConsole"),
        "terminal",
        toggleConsole,
        "ctrl+`",
      ],
      [
        "git-fetch",
        "Git",
        "Fetch from origin",
        "git-branch",
        () => {
          if (!canWrite()) return;
          void c
            .gitMutate("fetch", state.gitStatus?.head ? { expectedHead: state.gitStatus.head } : {})
            .then((st) => {
              if (!rt.disposed) setGitStatus(st);
              showNotice("Fetched from origin.", "success");
            })
            .catch((e) => showNotice(e instanceof Error ? e.message : "Fetch failed.", "error"));
        },
      ],
      [
        "reload-file",
        "File",
        "Reload active file from disk",
        "refresh",
        () => {
          const tab = activeTab();
          if (tab?.kind === "file") void reloadFile(tab.path, false);
        },
      ],
      [
        "restart-lsp",
        "LSP",
        "Restart language servers",
        "refresh",
        () => restartLsp(activeLang()?.lspId),
      ],
      ...(props.onOpenLocalIDE
        ? [
            [
              "open-local-ide",
              "Remote",
              t("workspace.localAgentTitle"),
              "monitor",
              () => props.onOpenLocalIDE?.(),
            ] as const,
          ]
        : []),
    ];
    return rows.map(([id, category, label, icon, run, kbd]) => ({
      id,
      category,
      label,
      icon,
      ...(kbd ? { shortcut: formatShortcut(kbd) } : {}),
      run,
    }));
  });

  const ideCtx: IDEContextValue = {
    client: c,
    monaco: () => props.monaco,
    state,
    patchState,
    prefs,
    patchPrefs,
    theme: resolvedTheme,
    canWrite,
    runtimeReady: () => runtimeCtx()?.state === "ready",
    setGitStatus,
    gitModifiedPaths,
    dirtyPaths,
    activePath,
    getContent: readBuffer,
    registerHandle: (pane, h) => {
      paneHandles[pane] = h;
    },
    selectPaneTab: (pane, tabId) => {
      const next = findTab(tabId);
      selectTargetPane(
        tabId,
        next?.kind === "file" ? next.path : undefined,
        pane === "secondary",
        undefined,
        undefined,
        next?.kind !== "file",
      );
    },
    openFile,
    openTabBeside: (tabId) =>
      findTab(tabId) && selectTargetPane(tabId, undefined, true, undefined, undefined, true),
    openCommitFileDiff,
    navigateHistory,
    closeTab,
    saveAndCloseTab: (tabId, pane) => {
      const tab = findTab(tabId);
      if (tab?.kind !== "file") return forceCloseTab(tabId, pane);
      void saveFile(tab.path, false, true).then((ok) => ok && forceCloseTab(tabId, pane));
    },
    forceCloseTab,
    closeTabs: (pane, ids) => {
      for (const id of ids) closeTab(id, pane);
    },
    reorderTab: (pane, fromId, toId) =>
      setState((s) => {
        const list = pane === "secondary" ? s.secondaryTabIds : s.primaryTabIds;
        const [fi, ti] = [list.indexOf(fromId), list.indexOf(toId)];
        if (fi >= 0 && ti >= 0) {
          const [m] = list.splice(fi, 1);
          if (m) list.splice(ti, 0, m);
        }
      }),
    toggleSplit,
    toggleDiff,
    onContentChange: handleContentChange,
    saveFile: (path, force) => saveFile(path, force, true),
    reloadFile: (path) => reloadFile(path, false),
    setSelectionText: (txt) => {
      rt.selection = txt;
    },
    askCoding: (path, s, e, snippet) => {
      const loc = s === e ? `${path}:${s}` : `${path}:${s}-${e}`;
      openAgentWithPrompt(
        snippet.trim()
          ? `In \`${loc}\`:\n\`\`\`\n${snippet.trim()}\n\`\`\`\n`
          : `Regarding \`${path}\`: `,
      );
    },
    openQuickOpen,
    revealInExplorer: (path) => {
      openSidebar("explorer");
      patchState({ revealRequest: { seq: ++rt.seq, path } });
    },
    copyPath: (p) =>
      void navigator.clipboard
        ?.writeText(p)
        .then(() => showNotice(`Copied "${p}"`))
        .catch(() => {}),
    onFileMutated: handleFileMutated,
    onFilesReplaced: (paths) => {
      markSelfMutation(paths);
      refreshFilesAndGit();
      for (const p of paths) {
        const tab = findTab(p);
        if (tab && !tab.unloaded) void reloadFile(p, true);
      }
    },
    showNotice,
    openAgentWithPrompt,
    openPreview,
  };

  const lspSuffix = (id?: string) => {
    const st = id ? state.lspStatuses[id] : undefined;
    return st === "ready"
      ? " · LSP"
      : st === "connecting"
        ? " · LSP…"
        : st === "unavailable"
          ? " · LSP ⚠"
          : "";
  };
  const writerBadge = () =>
    runtimeCtx()?.writerState === "agent"
      ? { dot: "bg-warning", label: "Agent editing" }
      : canWrite()
        ? { dot: "bg-success", label: "Remote" }
        : { dot: "bg-ink-faint", label: "Read-only" };

  return (
    <Show
      when={isReady()}
      fallback={
        <EmptyIDEState
          message={t(
            runtimeRead.loading() || runtimeCtx()?.state === "starting"
              ? "workspace.ideOpeningYourWorkspace"
              : "workspace.idePreparingEditor",
          )}
          subtext={
            runtimeCtx()?.state === "starting"
              ? "Starting remote workspace container…"
              : runtimeCtx()?.state === "reconnecting"
                ? "Reconnecting to remote runtime…"
                : runtimeRead.loading()
                  ? "Connecting to remote workspace…"
                  : undefined
          }
          loading={
            runtimeRead.loading() ||
            runtimeCtx()?.state === "starting" ||
            runtimeCtx()?.state === "reconnecting"
          }
          error={effectiveError()}
          onConfigureRuntime={props.onConfigureRuntime}
          onRetry={() => {
            setEnsuredBoot(false);
            void runtimeRead.reload();
          }}
        />
      }
    >
      <IDEContext value={ideCtx}>
        <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden">
          <div class="flex min-h-0 flex-1 overflow-hidden">
            <aside
              hidden={!prefs.sidebarOpen}
              class="flex min-h-0 flex-none flex-col overflow-hidden border-e border-line-subtle bg-subpane [&[hidden]]:hidden"
              style={{ width: `${prefs.sidebarWidth}px` }}
            >
              <nav
                aria-label="IDE views"
                class="grid h-9 flex-none grid-cols-3 items-center gap-0.5 border-b border-line-subtle px-1.5"
              >
                {(
                  [
                    ["explorer", "folder", t("workspace.ideExplorer"), "mod+shift+e"],
                    ["search", "search", t("workspace.ideSearch"), "mod+shift+f"],
                    ["git", "git-branch", t("workspace.ideSourceControl"), "ctrl+shift+g"],
                  ] as const
                ).map(([id, icon, label, kbd]) => (
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label={label}
                    data-tip={label}
                    data-tip-kbd={formatShortcut(kbd)}
                    data-tip-speed="quick"
                    aria-pressed={props.sidebarTab() === id ? "true" : "false"}
                    class={`relative h-6 min-h-0 justify-center gap-1 rounded-sm px-1.5 text-[11px] font-medium [&_svg]:size-3.5 ${props.sidebarTab() === id ? "bg-accent text-river-deep" : "text-ink-muted"}`}
                    onClick={() => (id === "search" ? openSearch() : props.setSidebarTab(id))}
                  >
                    <Icon name={icon} />
                    <Show when={id === "git" && (state.gitStatus?.files.length ?? 0) > 0}>
                      <span class="inline-flex min-w-3.5 items-center justify-center rounded-pill bg-river-deep px-1 font-mono text-[9px] font-semibold tabular-nums text-ink-inverse">
                        {state.gitStatus?.files.length}
                      </span>
                    </Show>
                  </Button>
                ))}
              </nav>
              {(
                [
                  ["explorer", <IDEExplorer />],
                  ["search", <IDESearchSidebar />],
                  ["git", <IDEGitSidebar />],
                ] as const
              ).map(([id, view]) => (
                <div
                  class="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
                  hidden={props.sidebarTab() !== id}
                >
                  {view}
                </div>
              ))}
            </aside>
            <ResizeHandle
              orientation="vertical"
              label="Resize sidebar"
              hidden={!prefs.sidebarOpen}
              onPointerDown={(e) => {
                e.preventDefault();
                const [sx, sw] = [e.clientX, prefs.sidebarWidth];
                beginDrag((ev) => setSidebarWidth(sw + (ev.clientX - sx)));
              }}
              onDblClick={() => patchPrefs({ sidebarWidth: DEFAULT_PREFS.sidebarWidth })}
              onStep={(d) => setSidebarWidth(prefs.sidebarWidth + d * 20)}
            />

            <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              <Show when={runtimeCtx()?.writerState === "agent"}>
                <div
                  role="status"
                  class="flex flex-none items-center gap-2 border-b border-warning/35 bg-warning-soft/55 px-3 py-1 text-xs text-ink"
                >
                  <span class="size-2 flex-none rounded-full bg-warning" aria-hidden="true" />
                  <span>
                    Agent is actively editing this workspace — editor is temporarily read-only.
                  </span>
                </div>
              </Show>
              <div
                ref={editorStageEl}
                class="flex min-h-0 min-w-0 flex-1 overflow-hidden [&[hidden]]:hidden"
                hidden={state.consoleOpen && state.consoleMaximized}
              >
                <div
                  class="flex min-h-0 min-w-0 flex-col overflow-hidden"
                  style={{ flex: state.splitOpen ? `0 0 ${state.splitRatio}%` : "1 1 0%" }}
                >
                  <IDEEditorPane
                    pane="primary"
                    tabs={paneTabs("primary")}
                    activeTabId={state.primaryTabId}
                  />
                </div>
                <Show when={state.splitOpen}>
                  <ResizeHandle
                    orientation="vertical"
                    label="Resize split editor"
                    tinted
                    onPointerDown={(e) => {
                      e.preventDefault();
                      const rect = editorStageEl?.getBoundingClientRect();
                      if (rect && rect.width > 0)
                        beginDrag((ev) =>
                          patchState({
                            splitRatio: Math.min(
                              75,
                              Math.max(
                                25,
                                Math.round(((ev.clientX - rect.left) / rect.width) * 1000) / 10,
                              ),
                            ),
                          }),
                        );
                    }}
                    onDblClick={() => patchState({ splitRatio: 50 })}
                  />
                  <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                    <IDEEditorPane
                      pane="secondary"
                      tabs={paneTabs("secondary")}
                      activeTabId={state.secondaryTabId}
                    />
                  </div>
                </Show>
              </div>

              <ResizeHandle
                orientation="horizontal"
                label="Resize console"
                hidden={!state.consoleOpen || state.consoleMaximized}
                onPointerDown={(e) => {
                  e.preventDefault();
                  patchState({ consoleMaximized: false });
                  const [sy, sh] = [e.clientY, prefs.consoleHeight];
                  beginDrag((ev) => setConsoleHeight(sh - (ev.clientY - sy)));
                }}
                onDblClick={() => setConsoleHeight(DEFAULT_PREFS.consoleHeight)}
                onStep={(d) => setConsoleHeight(prefs.consoleHeight + d * 20)}
              />
              <div
                class={[
                  "overflow-hidden [&[hidden]]:hidden",
                  state.consoleMaximized ? "min-h-0 flex-1" : "flex-none",
                ]}
                hidden={!state.consoleOpen}
                style={state.consoleMaximized ? undefined : { height: `${prefs.consoleHeight}px` }}
              >
                <IDEConsoleDrawer scriptRunner={scriptRunner()} />
              </div>
            </div>
          </div>

          <footer class="flex h-6 flex-none items-center justify-between gap-2 overflow-hidden border-t border-line-subtle bg-subpane px-2 font-mono text-[10.5px] text-ink-muted">
            <div class="flex min-w-0 items-center gap-1.5 overflow-hidden">
              <span class="flex flex-none items-center gap-1.5 px-1">
                <span class={`size-1.5 rounded-full ${writerBadge().dot}`} />
                <span class="hidden sm:inline">{writerBadge().label}</span>
              </span>
              <Show when={state.gitStatus?.branch}>
                {(br) => (
                  <IDETinyBtn
                    tip={t("workspace.ideSourceControl")}
                    class="max-w-[160px] gap-1 tabular-nums [&_svg]:size-3"
                    onClick={() => openSidebar("git")}
                  >
                    <Icon name="git-branch" />
                    <span class="truncate">{br()}</span>
                    <Show when={(state.gitStatus?.ahead ?? 0) > 0}>
                      <span class="text-river-deep">↑{state.gitStatus?.ahead}</span>
                    </Show>
                    <Show when={(state.gitStatus?.behind ?? 0) > 0}>
                      <span class="text-warning">↓{state.gitStatus?.behind}</span>
                    </Show>
                  </IDETinyBtn>
                )}
              </Show>
              <IDETinyBtn
                tip={t("workspace.ideProblems")}
                kbd={formatShortcut("mod+shift+m")}
                class="flex-none gap-1.5 tabular-nums [&_svg]:size-3"
                onClick={() => openConsoleTab("problems")}
              >
                <span
                  class={[
                    "inline-flex items-center gap-0.5",
                    errorCount() > 0 ? "text-danger" : "",
                  ]}
                >
                  <Icon name="x-circle" />
                  <span>{errorCount()}</span>
                </span>
                <span
                  class={[
                    "inline-flex items-center gap-0.5",
                    warningCount() > 0 ? "text-warning" : "",
                  ]}
                >
                  <Icon name="warning" />
                  <span>{warningCount()}</span>
                </span>
              </IDETinyBtn>
            </div>
            <div class="flex min-w-0 flex-none items-center gap-1 tabular-nums">
              <Show when={activePath()}>
                <IDETinyBtn tip="Go to line" onClick={() => focusedHandle()?.goToLine()}>
                  Ln {state.cursor.line}, Col {state.cursor.column}
                </IDETinyBtn>
              </Show>
              <IDETinyBtn
                tip="Cycle indentation"
                class="hidden md:inline-flex"
                onClick={cycleIndent}
              >
                {prefs.insertSpaces ? `Spaces: ${prefs.tabSize}` : `Tabs: ${prefs.tabSize}`}
              </IDETinyBtn>
              <Show when={canWrite()}>
                <IDETinyBtn
                  tip={t(prefs.autoSave ? "workspace.ideAutoSaveOn" : "workspace.ideAutoSaveOff")}
                  class={`hidden sm:inline-flex ${prefs.autoSave ? "" : "text-warning"}`}
                  onClick={() => {
                    const next = !prefs.autoSave;
                    patchPrefs({ autoSave: next });
                    if (next)
                      for (const tab of state.tabs)
                        if (tab.kind === "file" && tab.dirty) void saveFile(tab.path);
                  }}
                >
                  {t(prefs.autoSave ? "workspace.ideAutoSaveOn" : "workspace.ideAutoSaveOff")}
                </IDETinyBtn>
              </Show>
              <Show when={activeLang()}>
                {(lang) => {
                  const unavail = () =>
                    Boolean(
                      lang().lspId && state.lspStatuses[lang().lspId ?? ""] === "unavailable",
                    );
                  return (
                    <IDETinyBtn
                      tip={
                        lang().lspId
                          ? unavail()
                            ? "Language server unavailable — click to restart"
                            : "Click to restart language server"
                          : baseName(activePath() ?? "")
                      }
                      class={`hidden sm:inline-flex ${unavail() ? "text-warning" : ""}`}
                      onClick={() => lang().lspId && restartLsp(lang().lspId)}
                    >
                      {lang().label}
                      {lspSuffix(lang().lspId)}
                    </IDETinyBtn>
                  );
                }}
              </Show>
              <IDETinyBtn
                tip={
                  failedProcessCount() > 0
                    ? `${failedProcessCount()} service(s) failed — view logs`
                    : t("workspace.ideServices")
                }
                class={`gap-1 ${failedProcessCount() > 0 ? "text-danger" : ""}`}
                onClick={() => openConsoleTab("services")}
              >
                <Show when={failedProcessCount() > 0}>
                  <span class="size-1.5 rounded-full bg-danger" aria-hidden="true" />
                </Show>
                <span>
                  {t("workspace.ideServices")} (
                  {state.processes.filter((p) => p.state === "running").length}/
                  {state.processes.length})
                </span>
              </IDETinyBtn>
            </div>
          </footer>

          <IDEQuickOpen
            open={state.quickOpenVisible}
            initialMode={state.quickOpenMode}
            files={state.allFiles}
            recentFiles={
              state.mruPaths.length
                ? state.mruPaths
                : state.tabs.filter((t) => t.kind === "file").map((t) => t.path)
            }
            activeFile={activePath()}
            truncated={state.filesTruncated}
            commands={ideCommands()}
            loadSymbols={async () => {
              const tab = untrack(activeTab);
              return tab?.kind === "file" && rt.lsp
                ? rt.lsp.getDocumentSymbols(tab.path, detectLanguage(tab.path).lspId)
                : [];
            }}
            onSelectFile={(p, beside, line) =>
              void openFile(p, beside, line ? { line, column: 1 } : undefined)
            }
            onJumpSymbol={(line, column) => {
              const tab = untrack(activeTab);
              if (tab?.kind === "file") void openFile(tab.path, undefined, { line, column });
            }}
            onClose={() => patchState({ quickOpenVisible: false })}
          />
        </div>
      </IDEContext>
    </Show>
  );
}
