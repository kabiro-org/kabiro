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
import type { ContextItem } from "#domain/conversation";
import { t } from "../../app/i18n/client";
import { createAsyncRead } from "../../app/realtime/reads";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { resolvedTheme } from "../../app/ui/theme";
import { notify } from "../../app/ui/toast";
import { APIRequestError } from "../../shared/api-client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import {
  type DiffScope,
  type EditorHandle,
  type IDEChromeState,
  IDEContext,
  type IDEContextValue,
  type IDEPrefs,
  type IDEWorkspaceState,
  type OpenEditorTab,
} from "../ide/ide-chrome";
import {
  baseName,
  computeGitGutterHunks,
  createWorkspaceIDEClient,
  fileReloadDisposition,
  isCompanionRepoPath,
  isDeletedGitStatus,
  normalizePath,
  type SourceChange,
  type SourceEntry,
  selectLandingTarget,
  type WorkspaceRuntimeContext,
} from "../ide/ide-client";
import { IDEConsoleDrawer } from "../ide/ide-console";
import {
  disposeAllWorkspaceModels,
  disposeWorkspaceModel,
  getWorkspaceModel,
  IDEEditorPane,
} from "../ide/ide-editor";
import { IDEExplorer } from "../ide/ide-explorer";
import { detectLanguage } from "../ide/ide-languages";
import { createIDELspManager, type IDELspManager, toWorkspaceURI } from "../ide/ide-lsp";
import { loadMonaco } from "../ide/ide-monaco";
import { IDEQuickOpen, type QuickOpenMode } from "../ide/ide-quick-open";
import { IDEGitSidebar, IDESearchSidebar } from "../ide/ide-sidebars";
import { defineKabiroMonacoThemes, monacoThemeName } from "../ide/ide-theme";
import {
  applyDiff,
  buildIDECommands,
  clampPrefs,
  clearDiff,
  DEFAULT_PREFS,
  type DiffPayload,
  EmptyIDEState,
  IDEStatusBar,
  PREFS_KEY,
  ResizeHandle,
  readJSON,
  resolveDiffPayload,
  TABS_PREFIX,
  writeJSON,
} from "../ide/ide-workspace-ui";
import type { ActivityNavigationRequest, DevelopmentPreviewMessage } from "./ide-messages";

export type IDECompanionBridge = {
  readonly activeFile: () => string | undefined;
  readonly workspaceFiles: () => readonly string[];
  readonly openFile: (path: string, line?: number, opts?: { openDiff?: boolean }) => void;
  readonly flushDirtyFiles: () => Promise<boolean>;
  readonly onAgentTurnComplete: () => void;
  readonly draftRequest: () =>
    | {
        readonly seq: number;
        readonly text: string;
        readonly contextItem?: ContextItem | undefined;
      }
    | undefined;
  readonly consumeDraftRequest: (seq: number) => void;
};

type SidebarTab = "explorer" | "search" | "git";

type DeveloperIDEProps = {
  projectID: string | undefined;
  allowed: boolean;
  workspaceID: string | undefined;
  preparationFailure?: string | undefined;
  onRetrySelection?: (() => void) | undefined;
  active: boolean;
  collapseSidebarOnPreview?: boolean | undefined;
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
    directoryEntries: {},
    cursor: { line: 1, column: 1 },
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

  type FileDoc = {
    saved: string;
    pending?: string;
    saving?: Promise<boolean> | undefined;
    diffRequest?: object | undefined;
  };
  const docs = new Map<string, FileDoc>();
  const getDoc = (path: string): FileDoc => {
    const existing = docs.get(path);
    if (existing) return existing;
    const created: FileDoc = { saved: "" };
    docs.set(path, created);
    return created;
  };
  // The document object owns one open incarnation, shared by both editor panes.
  const ownsDoc = (path: string, doc: FileDoc) =>
    !rt.disposed && docs.get(path) === doc && findTab(path)?.kind === "file";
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
    seq: 0,
    selection: "",
    lsp: undefined as IDELspManager | undefined,
    dragCleanup: undefined as (() => void) | undefined,
    lastNavID: "",
    lastLogID: "",
  };
  const [tabsRestored, setTabsRestored] = createSignal(false);
  let editorStageEl: HTMLDivElement | undefined;

  const runtimeRead = createAsyncRead<
    WorkspaceRuntimeContext,
    { workspaceID: string; projectID: string | undefined }
  >({
    scope: () =>
      props.allowed ? { workspaceID: props.workspaceID, projectID: props.projectID } : undefined,
    readSource: ({ projectID, workspaceID }) =>
      projectID
        ? { projectId: projectID, scope: "workspace" as const, resourceId: workspaceID }
        : null,
    fetch: async (_sc, signal) => {
      const ctx = await c.getRuntime(signal);
      if (ctx.state !== "unavailable" && props.active && props.allowed && !props.monaco)
        props.onEnsureMonaco();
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
  const [rebuildingWorkspace, setRebuildingWorkspace] = createSignal(false);
  const [confirmingRebuild, setConfirmingRebuild] = createSignal(false);

  const showNotice = (msg: string, tone: "info" | "success" | "error" = "info") => {
    const clean = plainErrorMessage(msg);
    if (!clean) return;
    notify[tone](clean);
  };
  const driftSummary = () => {
    const d = runtimeCtx()?.environmentDrift;
    if (!d?.drifted) return "";
    const parts: string[] = [];
    if (d.addedServices.length) parts.push(`+${d.addedServices.join(", ")}`);
    if (d.removedServices.length) parts.push(`-${d.removedServices.join(", ")}`);
    if (d.changedImages.length) parts.push(`image: ${d.changedImages.join(", ")}`);
    if (d.environmentChanged) parts.push("env/secrets");
    if (d.appsChanged && !parts.length) parts.push("apps");
    return parts.join(" · ") || "runtime";
  };
  const hasDirtyOrUnpushedGit = () => {
    const st = gitStatus();
    return Boolean(
      st && (st.files.length > 0 || (st.ahead ?? 0) > 0 || (st.localOnlyCommits ?? 0) > 0),
    );
  };
  async function rebuildWorkspaceEnvironment(force = false) {
    if (rebuildingWorkspace()) return;
    setRebuildingWorkspace(true);
    setConfirmingRebuild(false);
    try {
      const next = await c.rebuildRuntime(force);
      runtimeRead.mutate(next);
      directoryReads.clear();
      gitHeadCache.clear();
      setState((s) => {
        s.directoryEntries = {};
        s.refreshToken += 1;
      });
      void filesRead.reload();
      void gitRead.reload();
      showNotice(t("workspace.ideEnvironmentRebuilt"), "success");
    } catch (cause) {
      showNotice(cause instanceof Error ? cause.message : "Could not rebuild workspace.", "error");
    } finally {
      setRebuildingWorkspace(false);
    }
  }
  const canWrite = () => runtimeCtx()?.canWrite !== false && runtimeCtx()?.state === "ready";
  const effectiveError = () => {
    const ctx = runtimeCtx();
    const startFailed =
      ctx && !["ready", "starting", "reconnecting"].includes(ctx.state) && ensuredBoot()
        ? t("workspace.ideStartFailed")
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

  const filesRead = createAsyncRead({
    scope: () => (isReady() ? c.workspaceID : undefined),
    fetch: (_scope, signal) => c.listAllFiles(signal),
    fallbackError: "Could not load workspace files.",
  });
  const allFiles = () => filesRead.data()?.files ?? [];
  const gitRead = createAsyncRead({
    scope: () => (isReady() ? c.workspaceID : undefined),
    fetch: (_scope, signal) =>
      c.gitStatus(signal, { skipEnrich: untrack(() => props.sidebarTab() !== "git") }),
    fallbackError: "Could not refresh Git status.",
  });
  createChangeEffect(
    () => props.sidebarTab() === "git",
    (isGit) => {
      if (isGit && isReady()) void gitRead.reload();
    },
    { defer: true },
  );
  const gitStatus = gitRead.data;
  const directoryReads = new Map<string, Promise<SourceEntry[]>>();
  const directoryRevisions = new Map<string, number>();
  const loadDirectory = (rawPath: string) => {
    const path = normalizePath(rawPath);
    const revision = state.refreshToken;
    const dirRev = directoryRevisions.get(path) ?? 0;
    const cacheKey = `${revision}:${dirRev}\0${path}`;
    const pending = directoryReads.get(cacheKey);
    if (pending) return pending;
    const request = c
      .list(path)
      .then((entries) => {
        if (
          !rt.disposed &&
          state.refreshToken === revision &&
          (directoryRevisions.get(path) ?? 0) === dirRev
        )
          setState((s) => {
            s.directoryEntries[path] = entries;
          });
        return entries;
      })
      .finally(() => {
        if (directoryReads.get(cacheKey) === request) directoryReads.delete(cacheKey);
      });
    directoryReads.set(cacheKey, request);
    return request;
  };
  const refreshGit = async () => {
    await gitRead.reload();
    if (gitRead.error()) showNotice(gitRead.error(), "error");
  };
  const mutateGit: typeof c.gitMutate = async (action, input) => {
    const head = gitStatus()?.head;
    const next = await c.gitMutate(action, {
      ...(head ? { expectedHead: head } : {}),
      ...input,
    });
    gitRead.mutate(next);
    return next;
  };

  const readBuffer = (path: string) =>
    getWorkspaceModel(props.monaco, c.workspaceID, path)?.getValue() ??
    docs.get(path)?.pending ??
    "";
  const externalModels = new Set<MonacoNS.editor.ITextModel>();
  const ensureModel = (path: string) => {
    const m = props.monaco;
    if (!m) return undefined;
    const existing = getWorkspaceModel(m, c.workspaceID, path);
    if (existing) return existing;
    const doc = getDoc(path);
    const model = m.editor.createModel(
      doc.pending ?? "",
      detectLanguage(path).monacoId,
      m.Uri.parse(toWorkspaceURI(c.workspaceID, path)),
    );
    delete doc.pending;
    const listener = model.onDidChangeContent((ev) => {
      if (!externalModels.has(model)) handleContentChange(path, model.getValue(), ev.changes);
    });
    model.onWillDispose(() => listener.dispose());
    return model;
  };
  const setModelBuffer = (path: string, text: string) => {
    getDoc(path).pending = text;
    const model = ensureModel(path);
    if (model) {
      const d = docs.get(path);
      if (d) delete d.pending;
      if (model.getValue() === text) return;
      externalModels.add(model);
      try {
        model.pushEditOperations([], [{ range: model.getFullModelRange(), text }], () => null);
      } finally {
        externalModels.delete(model);
      }
    }
  };
  const clearPathTimers = (path: string) => {
    clearTimer(`save:${path}`);
    clearTimer(`gutter:${path}`);
  };
  const openTabInLsp = (mgr: IDELspManager | undefined, path: string, filterLsp?: string) => {
    const l = detectLanguage(path);
    const override = detectLanguage(path, runtimeCtx()?.languageServerExtensions);
    if (mgr && override.lspId && (!filterLsp || override.lspId === filterLsp))
      mgr.openDocument(path, l.monacoId, override.lspId, override.lspLanguageId);
  };

  const gitModifiedPaths = createMemo(
    () => new Set((gitStatus()?.files ?? []).map((f) => normalizePath(f.path))),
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

  const previewTargets = createMemo(() => [
    ...state.processes
      .filter((p) => p.state === "running" && /^app(?:-[a-z][a-z0-9-]{0,26})?$/.test(p.name))
      .map((p) => ({ channel: p.name, label: p.label ?? p.name })),
    ...(runtimeRead.data()?.adHocPorts ?? [])
      .filter((port) => !state.processes.some((p) => p.name === `app-port-${port}`))
      .map((port) => ({
        channel: `app-port-${port}`,
        label: t("workspace.idePreviewPort", { port }),
      })),
  ]);
  const failedApp = createMemo(() =>
    state.processes.find((p) => p.state === "failed" && p.name.startsWith("app")),
  );
  const failedProcessCount = createMemo(
    () => state.processes.filter((p) => p.state === "failed").length,
  );
  const scriptRunner = createMemo<"bun" | "pnpm" | "yarn" | "npm">(() => {
    const f = allFiles();
    if (f.includes("bun.lock") || f.includes("bun.lockb")) return "bun";
    if (f.includes("pnpm-lock.yaml")) return "pnpm";
    if (f.includes("yarn.lock")) return "yarn";
    return f.includes("package-lock.json") ? "npm" : "bun";
  });
  const openPreview = (process: string, label: string) => {
    if (!isReady()) return;
    if (props.collapseSidebarOnPreview && prefs.sidebarOpen) patchPrefs({ sidebarOpen: false });
    props.onDevelopmentPreview({
      type: "kabiro:open-development-preview",
      attemptID: c.workspaceID,
      workspaceID: c.workspaceID,
      process,
      label,
    });
  };
  const updateTab = (id: string, fn: (tab: OpenEditorTab) => OpenEditorTab) =>
    setState((s) => {
      s.tabs = s.tabs.map((t) => (t.id === id ? fn(t) : t));
    });

  const scheduleGitRefresh = () => debounce("git", 200, () => void gitRead.reload());
  const refreshFilesAndGit = () => {
    directoryReads.clear();
    setState((s) => {
      s.directoryEntries = {};
      s.refreshToken += 1;
    });
    void filesRead.reload();
    scheduleGitRefresh();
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

  createChangeEffect(
    () => ({ m: props.monaco, theme: resolvedTheme(), revision: state.themeRevision }),
    ({ m, theme }) => {
      if (!m) return;
      defineKabiroMonacoThemes(m);
      m.editor.setTheme(monacoThemeName(theme));
    },
  );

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

  const makeFileTab = (
    path: string,
    unloaded = false,
    opts?: { autoOpened?: boolean; previewOpen?: boolean },
  ): OpenEditorTab => ({
    id: path,
    kind: "file",
    path,
    version: "",
    dirty: false,
    binary: false,
    loadState: unloaded ? "unloaded" : "loading",
    saving: false,
    conflict: false,
    ...(opts?.autoOpened ? { autoOpened: true } : {}),
    ...(opts?.previewOpen ? { previewOpen: true } : {}),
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
    const landing = selectLandingTarget(files, gitStatus()?.files);
    if (landing && !sig.aborted && !rt.disposed && !props.navigation && !state.tabs.length)
      await openFile(landing.path, false, {
        autoOpened: true,
        openDiff: landing.openDiff,
        previewOpen: landing.previewOpen,
      });
  }

  const activeContextFile = () => {
    const tab = activeTab();
    return tab && !tab.autoOpened ? tab.path : undefined;
  };

  async function refreshOpenDiffTabs() {
    for (const tab of state.tabs) {
      if (tab.kind !== "file" || !tab.diff || tab.diff.readOnly || tab.loadState !== "ready")
        continue;
      const doc = getDoc(tab.path);
      if (!gitModifiedPaths().has(normalizePath(tab.path))) {
        updateTab(tab.id, clearDiff);
        continue;
      }
      const refreshed = await loadDiff(tab.path, tab.diff.scope ?? "working");
      if (ownsDoc(tab.path, doc))
        updateTab(tab.id, (t) => (t.diff && !t.diff.readOnly ? applyDiff(t, refreshed) : t));
    }
  }

  async function syncWorkspaceAfterAgentTurn() {
    for (const tab of state.tabs)
      if (tab.kind === "file" && !tab.dirty && !tab.binary && tab.loadState === "ready")
        void reloadFile(tab.path, true);
    const prevHead = gitStatus()?.head;
    await gitRead.reload();
    if (rt.disposed) return;
    if (gitStatus()?.head !== prevHead) gitHeadCache.clear();
    await refreshOpenDiffTabs();
    const onlyAutoOrEmpty =
      state.tabs.length === 0 ||
      state.tabs.every((t) => t.kind === "file" && Boolean(t.autoOpened) && !t.dirty);
    if (!onlyAutoOrEmpty) return;
    const firstChanged = (gitStatus()?.files ?? []).find(
      (f) => normalizePath(f.path) !== "" && !isDeletedGitStatus(f.status),
    );
    if (firstChanged)
      await openFile(firstChanged.path, false, { openDiff: firstChanged.status !== "??" });
  }

  createChangeEffect(isReady, (ready) => {
    if (!ready) return;
    if (props.active && props.allowed && !props.monaco) props.onEnsureMonaco();
    directoryReads.clear();
    setState((s) => {
      s.refreshToken += 1;
    });
    if (
      !untrack(tabsRestored) &&
      !untrack(savedTabsChecked) &&
      !props.navigation &&
      !state.tabs.length
    ) {
      const saved = readJSON<{ openTabs?: string[]; primaryPath?: string }>(
        `${TABS_PREFIX}${c.workspaceID}`,
        {},
      );
      const toRestore = (saved.openTabs ?? [])
        .filter((p) => typeof p === "string" && p.length > 0)
        .slice(0, 12);
      if (toRestore.length) {
        setSavedTabsChecked(true);
        earlyRestoredPaths = new Set(toRestore);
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
        setTabsRestored(true);
        void fetchFileTab(active);
      }
    }
    const bridge: IDECompanionBridge = {
      activeFile: activeContextFile,
      workspaceFiles: allFiles,
      openFile: (path, line, opts) =>
        void openFile(path, false, {
          ...(line !== undefined ? { line } : {}),
          ...(opts?.openDiff ? { openDiff: true } : {}),
        }),
      flushDirtyFiles: async () => {
        const dirty = state.tabs.filter(
          (tab) => tab.kind === "file" && !tab.binary && tab.loadState === "ready" && tab.dirty,
        );
        if (!dirty.length) return true;
        const results = await Promise.all(
          dirty.map((tab) => saveFileStatus(tab.path, false, false)),
        );
        return results.every((r) => r === "saved" || r === "unchanged");
      },
      onAgentTurnComplete: () => {
        void syncWorkspaceAfterAgentTurn();
      },
      draftRequest: () => state.agentDraftRequest,
      consumeDraftRequest: (seq) => {
        if (state.agentDraftRequest?.seq === seq) patchState({ agentDraftRequest: undefined });
      },
    };
    props.onRegisterBridge?.(bridge);
    return () => {
      props.onRegisterBridge?.(undefined, bridge);
    };
  });

  const [savedTabsChecked, setSavedTabsChecked] = createSignal(false);
  let earlyRestoredPaths: Set<string> | undefined;

  const pruneMissingEarlyTabs = (files: readonly string[], truncated: boolean) => {
    if (!earlyRestoredPaths) return false;
    const early = earlyRestoredPaths;
    earlyRestoredPaths = undefined;
    if (truncated) return true;
    const existing = new Set(files);
    const missing = new Set(
      state.tabs
        .filter((tab) => tab.kind === "file" && early.has(tab.path) && !existing.has(tab.path))
        .map((tab) => tab.id),
    );
    if (!missing.size) return true;
    for (const id of missing) {
      clearPathTimers(id);
      docs.delete(id);
      disposeWorkspaceModel(props.monaco, c.workspaceID, id);
    }
    setState((s) => {
      s.tabs = s.tabs.filter((tab) => !missing.has(tab.id));
      s.primaryTabIds = s.primaryTabIds.filter((id) => !missing.has(id));
      s.secondaryTabIds = s.secondaryTabIds.filter((id) => !missing.has(id));
      if (s.primaryTabId && missing.has(s.primaryTabId)) s.primaryTabId = s.primaryTabIds[0];
      if (s.secondaryTabId && missing.has(s.secondaryTabId))
        s.secondaryTabId = s.secondaryTabIds[0];
    });
    if (state.tabs.length === 0) setTabsRestored(false);
    else if (state.primaryTabId) void ensureTabLoaded(state.primaryTabId);
    return true;
  };

  createChangeEffect(
    () => filesRead.data(),
    (listed) => {
      if (!listed) return;
      void loadPackageScripts(listed.files);
      if (pruneMissingEarlyTabs(listed.files, listed.truncated)) return;
      if (untrack(tabsRestored) || untrack(savedTabsChecked)) return;
      setSavedTabsChecked(true);
      if (props.navigation || state.tabs.length) {
        setTabsRestored(true);
        return;
      }
      const saved = readJSON<{ openTabs?: string[]; primaryPath?: string }>(
        `${TABS_PREFIX}${c.workspaceID}`,
        {},
      );
      const existing = new Set(listed.files);
      const toRestore = (saved.openTabs ?? [])
        .filter((p) => listed.truncated || existing.has(p))
        .slice(0, 12);
      if (!toRestore.length) return;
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
      setTabsRestored(true);
      void fetchFileTab(active);
    },
  );

  createChangeEffect(
    () => (!tabsRestored() ? filesRead.data() : undefined),
    (listed) => {
      if (!listed) return;
      const ac = new AbortController();
      void restoreInitialTabs(listed.files, listed.truncated, ac.signal).then(() => {
        if (!ac.signal.aborted && !rt.disposed) setTabsRestored(true);
      });
      return () => ac.abort();
    },
  );

  createChangeEffect(
    () => {
      const fail = failedApp();
      return {
        active: props.active,
        ready: isReady(),
        activeFile: activePath(),
        livePreviewLabel: previewTargets()[0]?.label,
        previewTargets: previewTargets(),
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
        livePreviewTargets: snap.previewTargets.map((p) => ({
          label: p.label,
          open: () => openPreview(p.channel, p.label),
        })),
        failedServiceLabel: snap.failedServiceLabel,
        sidebarOpen: snap.sidebarOpen,
        consoleOpen: snap.consoleOpen,
        openQuickOpen: () => openQuickOpen("files"),
        openLivePreview: snap.livePreviewLabel
          ? () => {
              const p = previewTargets()[0];
              if (p) openPreview(p.channel, p.label);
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

  createChangeEffect(
    () => (isReady() ? { ...prefs } : undefined),
    (p) => {
      if (!p) return;
      debounce("persist-prefs", 200, () => writeJSON(PREFS_KEY, p));
    },
  );
  const openTabsKey = createMemo(() =>
    state.tabs
      .filter((t) => t.kind === "file" && !t.autoOpened)
      .map((t) => t.path)
      .join("\0"),
  );
  createChangeEffect(
    () =>
      isReady() && tabsRestored()
        ? {
            key: openTabsKey(),
            primaryPath:
              findTab(state.primaryTabId)?.kind === "file" &&
              !findTab(state.primaryTabId)?.autoOpened
                ? findTab(state.primaryTabId)?.path
                : undefined,
          }
        : undefined,
    (p) => {
      if (!p) return;
      debounce("persist-tabs", 300, () => {
        writeJSON(`${TABS_PREFIX}${c.workspaceID}`, {
          openTabs: p.key ? p.key.split("\0") : [],
          ...(p.primaryPath ? { primaryPath: p.primaryPath } : {}),
        });
      });
    },
  );

  const syncTabForFileEvent = (ev: SourceChange) => {
    if (ev.kind === "resync") {
      for (const tab of state.tabs)
        if (tab.kind === "file" && !tab.binary && tab.loadState === "ready")
          void reloadFile(tab.path, true);
      return;
    }
    const open = ev.path
      ? state.tabs.find((t) => t.kind === "file" && t.path === ev.path)
      : undefined;
    if (!open) return;
    if ((ev.kind === "updated" || ev.kind === "added") && open.loadState === "ready")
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

  const parentDirOf = (path: string) => {
    const clean = normalizePath(path);
    const idx = clean.lastIndexOf("/");
    return idx >= 0 ? clean.slice(0, idx) : "";
  };
  const invalidateDirectories = (
    items: ReadonlyArray<{ path: string; removeSubtree: boolean }>,
  ) => {
    const affectedParents = new Set<string>();
    const subtreeTargets: string[] = [];
    for (const item of items) {
      const parent = parentDirOf(item.path);
      const target = normalizePath(item.path);
      affectedParents.add(parent);
      directoryRevisions.set(parent, (directoryRevisions.get(parent) ?? 0) + 1);
      if (item.removeSubtree && target !== "") subtreeTargets.push(target);
    }
    const matchesSubtree = (dir: string) =>
      subtreeTargets.some((target) => dir === target || dir.startsWith(`${target}/`));
    for (const key of [...directoryReads.keys()]) {
      const sep = key.indexOf("\0");
      const dir = sep >= 0 ? key.slice(sep + 1) : key;
      if (affectedParents.has(dir) || matchesSubtree(dir)) directoryReads.delete(key);
    }
    setState((s) => {
      const next = { ...s.directoryEntries };
      for (const parent of affectedParents) delete next[parent];
      if (subtreeTargets.length) {
        for (const key of Object.keys(next)) {
          if (matchesSubtree(key)) {
            delete next[key];
            directoryRevisions.set(key, (directoryRevisions.get(key) ?? 0) + 1);
          }
        }
      }
      s.directoryEntries = next;
      s.dirtyDirs = { seq: (s.dirtyDirs?.seq ?? 0) + 1, dirs: [...affectedParents] };
    });
  };
  const pendingTreeTargets = new Map<
    string,
    { path: string; kind: "added" | "deleted"; isDir: boolean }
  >();
  const applyTreeDeltaBatch = (
    batch: ReadonlyArray<{ path: string; kind: "added" | "deleted"; isDir: boolean }>,
  ) => {
    if (batch.length > 24) {
      refreshFilesAndGit();
      return;
    }
    const needsFullReload = batch.some((item) => item.isDir);
    invalidateDirectories(
      batch.map((item) => ({
        path: item.path,
        removeSubtree: item.isDir && item.kind === "deleted",
      })),
    );
    const currentFiles = filesRead.data();
    if (needsFullReload || !currentFiles) {
      void filesRead.reload();
    } else {
      const next = new Set(currentFiles.files);
      for (const item of batch) {
        if (item.kind === "added") next.add(item.path);
        else next.delete(item.path);
      }
      filesRead.mutate({ ...currentFiles, files: [...next].sort() });
    }
    scheduleGitRefresh();
  };
  const onFileEvent = (ev: SourceChange) => {
    if (ev.kind === "resync") {
      pendingTreeTargets.clear();
      debounce("sse-tree", 250, () => {
        refreshFilesAndGit();
      });
    } else if (ev.kind === "added" || ev.kind === "deleted") {
      pendingTreeTargets.set(ev.path, {
        path: ev.path,
        kind: ev.kind,
        isDir: Boolean(ev.isDir),
      });
      debounce("sse-tree", 250, () => {
        const batch = [...pendingTreeTargets.values()];
        pendingTreeTargets.clear();
        applyTreeDeltaBatch(batch);
      });
    } else scheduleGitRefresh();
    syncTabForFileEvent(ev);
  };

  createChangeEffect(
    () => props.active,
    (active, prev) => {
      if (active && prev === false && isReady()) {
        // Reconcile events missed while hidden without resetting runtime readiness.
        directoryReads.clear();
        gitHeadCache.clear();
        setState((s) => {
          s.directoryEntries = {};
          s.refreshToken += 1;
        });
        void filesRead.reload();
        void gitRead.reload().then(() => {
          if (!rt.disposed) void refreshOpenDiffTabs();
        });
        for (const tab of state.tabs)
          if (tab.kind === "file" && !tab.dirty && !tab.binary && tab.loadState === "ready")
            void reloadFile(tab.path, true);
      }
    },
    { defer: true },
  );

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
        clearTimer("git");
        pendingTreeTargets.clear();
        stopFiles();
        stopProcs();
      };
    },
  );

  const lspRuntimeKey = createMemo(() => {
    const ctx = runtimeCtx();
    return ctx?.state === "ready"
      ? JSON.stringify([ctx.availableLanguages, ctx.languageServerExtensions ?? {}])
      : undefined;
  });
  createChangeEffect(
    () => ({ monaco: props.monaco, key: lspRuntimeKey() }),
    ({ monaco: m, key }) => {
      if (!m || key === undefined) return;
      const localLsp = createIDELspManager({
        monaco: m,
        availableLanguages: runtimeCtx()?.availableLanguages,
        languageServerExtensions: runtimeCtx()?.languageServerExtensions,
        client: c,
        getContent: readBuffer,
        onDiagnosticsChange: (diagnostics) => patchState({ diagnostics }),
        onStatusChange: (lspStatuses) => patchState({ lspStatuses }),
        onOpenLocation: (path, line, col) => void openFile(path, undefined, { line, column: col }),
      });
      rt.lsp = localLsp;
      for (const tab of state.tabs)
        if (tab.kind === "file" && !tab.binary && tab.loadState === "ready")
          openTabInLsp(localLsp, tab.path);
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
      head: gitStatus()?.head,
      mods: gitModifiedPaths(),
    }),
    ({ primary, secondary, activeFilePath }, prev) => {
      if (gitStatus()?.head !== prev?.head) gitHeadCache.clear();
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
        if (t.loadState === "unloaded") void ensureTabLoaded(t.id);
        else if (!t.binary && t.loadState === "ready") void refreshGutter(t.path);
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
  const loadDiff = (path: string, scope: DiffScope = "working", deleted = false) => {
    const doc = docs.get(path);
    const head = gitStatus()?.head;
    return resolveDiffPayload(
      c,
      path,
      scope,
      gitHeadCache,
      gitStatus()?.baseSha,
      deleted,
      () => !rt.disposed && docs.get(path) === doc && gitStatus()?.head === head,
    );
  };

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
          applyDiff({ ...makeFileTab(path, false), id, kind: "diff", loadState: "ready" }, diff),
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
    const showAt = async (p: string, ref: string) => {
      if (!ref) return "";
      const r = await c.gitShow(p, ref);
      if (!r.exists) throw new Error(`Could not read ${p} at ${ref.slice(0, 7)}.`);
      return r.content;
    };
    try {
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
    } catch (cause) {
      if (!rt.disposed)
        showNotice(
          cause instanceof Error ? cause.message : "Could not load historical commit diff.",
          "error",
        );
    }
  }

  function applyFileContent(path: string, file: Awaited<ReturnType<typeof c.readFile>>) {
    getDoc(path).saved = file.content;
    setModelBuffer(path, file.content);
    updateTab(path, (tab) => ({
      ...tab,
      version: file.version,
      binary: file.binary,
      loadState: "ready",
      dirty: false,
      conflict: false,
      error: undefined,
    }));
  }

  async function fetchFileTab(path: string, opts?: { openDiff?: boolean; diffScope?: DiffScope }) {
    const doc = getDoc(path);
    const diffRequest = opts?.openDiff ? {} : undefined;
    doc.diffRequest = diffRequest;
    doc.saved = "";
    try {
      const file = await c.readFile(path);
      if (!ownsDoc(path, doc)) return;
      applyFileContent(path, file);
      if (diffRequest && doc.diffRequest === diffRequest && !file.binary)
        void loadDiff(path, opts?.diffScope)
          .then((diff) => {
            if (ownsDoc(path, doc) && doc.diffRequest === diffRequest)
              updateTab(path, (tab) => applyDiff(tab, diff));
          })
          .catch((cause) => {
            if (ownsDoc(path, doc) && doc.diffRequest === diffRequest)
              showNotice(cause instanceof Error ? cause.message : "Could not load diff.", "error");
          });
      if (!file.binary) {
        openTabInLsp(rt.lsp, path);
        void refreshGutter(path);
      }
    } catch (cause) {
      if (ownsDoc(path, doc))
        updateTab(path, (t) => ({
          ...t,
          loadState: "failed",
          error: cause instanceof Error ? plainErrorMessage(cause.message) : "Could not read file.",
        }));
    }
  }

  function ensureTabLoaded(tabId: string, opts?: { openDiff?: boolean; diffScope?: DiffScope }) {
    const tab = findTab(tabId);
    if (tab?.kind !== "file" || (tab.loadState !== "unloaded" && tab.loadState !== "failed"))
      return Promise.resolve();
    updateTab(tabId, (t) => ({ ...t, loadState: "loading", error: undefined }));
    return fetchFileTab(tab.path, opts);
  }

  function syncExistingTabOnOpen(
    path: string,
    existing: OpenEditorTab,
    opts?: { line?: number; openDiff?: boolean; autoOpened?: boolean; previewOpen?: boolean },
  ) {
    const clearPreviewForCode = Boolean(
      opts?.previewOpen !== true &&
        (opts?.openDiff || opts?.line !== undefined || (existing.autoOpened && !opts?.autoOpened)),
    );
    const shouldClearAuto = !opts?.autoOpened && existing.autoOpened;
    const shouldUpdatePreview =
      opts?.previewOpen !== undefined || (clearPreviewForCode && existing.previewOpen);
    if (!shouldClearAuto && !shouldUpdatePreview) return;
    updateTab(path, (t) => ({
      ...t,
      autoOpened: opts?.autoOpened ? t.autoOpened : false,
      previewOpen:
        opts?.previewOpen !== undefined
          ? opts.previewOpen
          : clearPreviewForCode
            ? false
            : t.previewOpen,
    }));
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
      autoOpened?: boolean;
      previewOpen?: boolean;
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
    getDoc(path).diffRequest = undefined;
    let pendingLoad: Promise<void> | undefined;
    if (!existing) {
      let inserted = false;
      setState((s) => {
        if (s.tabs.some((t) => t.id === path)) return;
        inserted = true;
        s.tabs.push(
          makeFileTab(path, false, {
            ...(opts?.autoOpened ? { autoOpened: true } : {}),
            ...(opts?.previewOpen ? { previewOpen: true } : {}),
          }),
        );
      });
      if (inserted) pendingLoad = fetchFileTab(path, opts);
    } else {
      syncExistingTabOnOpen(path, existing, opts);
      if (existing.loadState === "unloaded") pendingLoad = ensureTabLoaded(existing.id, opts);
    }
    selectTargetPane(path, path, beside, opts?.line, opts?.column, opts?.skipRecord);
    if (pendingLoad) return pendingLoad;
    if (opts?.openDiff) {
      const doc = getDoc(path);
      const diffRequest = {};
      doc.diffRequest = diffRequest;
      const diff = await loadDiff(path, opts.diffScope, opts.deleted);
      if (ownsDoc(path, doc) && doc.diffRequest === diffRequest)
        updateTab(path, (t) => applyDiff(t, diff));
    } else if (existing?.diff) updateTab(path, clearDiff);
  }

  async function reloadFile(path: string, onlyIfClean = false) {
    const doc = getDoc(path);
    if (doc.saving) await doc.saving;
    const prevTab = findTab(path);
    if (!prevTab || !ownsDoc(path, doc)) return;
    if (prevTab.loadState === "unloaded" || prevTab.loadState === "failed")
      return onlyIfClean ? undefined : ensureTabLoaded(path);
    const savedVersion = prevTab.version;
    const altBefore = getWorkspaceModel(
      props.monaco,
      c.workspaceID,
      path,
    )?.getAlternativeVersionId();
    const file = await c
      .readFile(path, undefined, onlyIfClean ? savedVersion : undefined)
      .catch((cause) => {
        if (!onlyIfClean && ownsDoc(path, doc))
          showNotice(cause instanceof Error ? cause.message : "Could not reload file.", "error");
        return undefined;
      });
    const current = findTab(path);
    if (!file || !current || !ownsDoc(path, doc)) return;
    // A save begun during the read owns the next convergence check.
    if (onlyIfClean && docs.get(path)?.saving) return void reloadFile(path, true);
    const disposition = onlyIfClean
      ? fileReloadDisposition(
          current.version,
          file,
          current.dirty ||
            getWorkspaceModel(props.monaco, c.workspaceID, path)?.getAlternativeVersionId() !==
              altBefore,
          savedVersion,
        )
      : "reload";
    switch (disposition) {
      case "retry":
        return void reloadFile(path, true);
      case "unchanged":
        return;
      case "conflict":
        updateTab(path, (t) => ({ ...t, conflict: true }));
        return;
    }
    applyFileContent(path, file);
    rt.lsp?.changeDocument(
      path,
      detectLanguage(path, runtimeCtx()?.languageServerExtensions).lspId,
    );
    void refreshGutter(path);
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

  type SaveFileResult = "saved" | "unchanged" | "blocked" | "failed";

  const checkSaveEligibility = (
    tab: OpenEditorTab | undefined,
    path: string,
    forceOverwrite: boolean,
  ): SaveFileResult | null => {
    if (tab?.kind !== "file" || tab.binary || tab.diff?.readOnly || isCompanionRepoPath(path))
      return "unchanged";
    if (tab.loadState !== "ready" || (!forceOverwrite && !tab.version)) return "blocked";
    if (!canWrite()) return tab.dirty ? "blocked" : "unchanged";
    return null;
  };

  async function commitFileSave(
    path: string,
    d: ReturnType<typeof getDoc>,
    forceOverwrite: boolean,
    shouldFormat: boolean,
  ): Promise<SaveFileResult> {
    try {
      if (shouldFormat) await formatTab(path);
      const tab = findTab(path);
      if (!tab || !ownsDoc(path, d)) return "failed";
      const ineligible = checkSaveEligibility(tab, path, forceOverwrite);
      if (ineligible) return ineligible;
      const content = readBuffer(path);
      if (!forceOverwrite && content === d.saved) return "unchanged";
      updateTab(path, (t) => ({ ...t, saving: true, error: undefined }));
      const res = await c.writeFile(path, content, forceOverwrite ? "" : tab.version);
      if (!ownsDoc(path, d)) return "failed";
      d.saved = content;
      const stillDirty = readBuffer(path) !== content;
      updateTab(path, (t) => ({
        ...t,
        version: res.version,
        dirty: stillDirty,
        saving: false,
        conflict: false,
      }));
      rt.lsp?.saveDocument(
        path,
        detectLanguage(path, runtimeCtx()?.languageServerExtensions).lspId,
      );
      scheduleGitRefresh();
      void refreshGutter(path);
      return stillDirty ? "failed" : "saved";
    } catch (cause) {
      if (!ownsDoc(path, d)) return "failed";
      updateTab(path, (t) => ({
        ...t,
        saving: false,
        conflict: cause instanceof APIRequestError && cause.status === 409,
        error: cause instanceof Error ? plainErrorMessage(cause.message) : "Could not save file.",
      }));
      return "failed";
    } finally {
      d.saving = undefined;
    }
  }

  async function saveFileStatus(
    path: string,
    forceOverwrite = false,
    format = false,
  ): Promise<SaveFileResult> {
    const d = getDoc(path);
    if (d.saving) {
      await d.saving;
      if (!ownsDoc(path, d) || findTab(path)?.conflict) return "failed";
      return saveFileStatus(path, forceOverwrite, format);
    }
    const blocked = checkSaveEligibility(findTab(path), path, forceOverwrite);
    if (blocked) return blocked;
    clearTimer(`save:${path}`);
    const shouldFormat = format && !forceOverwrite && prefs.formatOnSave;
    const pending = Promise.resolve().then(() =>
      ownsDoc(path, d)
        ? commitFileSave(path, d, forceOverwrite, shouldFormat)
        : ("failed" as const),
    );
    d.saving = pending.then((r) => r === "saved" || r === "unchanged");
    return pending;
  }

  async function saveFile(path: string, forceOverwrite = false, format = false): Promise<boolean> {
    const result = await saveFileStatus(path, forceOverwrite, format);
    return result === "saved" || result === "unchanged";
  }

  function handleContentChange(
    path: string,
    value: string,
    changes?: Parameters<NonNullable<typeof rt.lsp>["changeDocument"]>[2],
  ) {
    const existing = findTab(path);
    if (existing?.loadState !== "ready") return;
    const d = getDoc(path);
    delete d.pending;
    const isDirty = value !== d.saved;
    if (existing.dirty !== isDirty || existing.autoOpened)
      updateTab(path, (t) => ({ ...t, dirty: isDirty, autoOpened: false }));
    rt.lsp?.changeDocument(
      path,
      detectLanguage(path, runtimeCtx()?.languageServerExtensions).lspId,
      changes,
    );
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

  const disposeClosedTab = (tabId: string, target: OpenEditorTab | undefined) => {
    if (target?.kind === "file") {
      const p = target.path;
      clearPathTimers(p);
      docs.delete(p);
      gitHeadCache.delete(p);
      if (target.loadState !== "unloaded") {
        rt.lsp?.closeDocument(p, detectLanguage(p, runtimeCtx()?.languageServerExtensions).lspId);
        disposeWorkspaceModel(props.monaco, c.workspaceID, p);
      }
    }
    paneHandles.primary?.evictViewState(tabId);
    paneHandles.secondary?.evictViewState(tabId);
  };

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
      if (s.primaryTabIds.includes(tabId) || s.secondaryTabIds.includes(tabId)) return;
      const target = s.tabs.find((tab) => tab.id === tabId);
      s.tabs = s.tabs.filter((tab) => tab.id !== tabId);
      if (s.pendingDiscardTabId === tabId) s.pendingDiscardTabId = undefined;
      if (target?.kind === "file") delete s.gutterHunks[target.path];
      disposeClosedTab(tabId, target);
    });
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
    const doc = getDoc(tab.path);
    doc.diffRequest = undefined;
    if (tab.loadState === "unloaded") return ensureTabLoaded(tabId, { openDiff: true });
    if (tab.diff) return updateTab(tabId, clearDiff);
    const diffRequest = {};
    doc.diffRequest = diffRequest;
    const diff = await loadDiff(tab.path);
    if (ownsDoc(tab.path, doc) && doc.diffRequest === diffRequest)
      updateTab(tabId, (t) => ({ ...applyDiff(t, diff), autoOpened: false, previewOpen: false }));
  }

  function renameOpenTabs(path: string, nextPath: string) {
    const matches = (p: string) => p === path || p.startsWith(`${path}/`);
    const rw = (p: string) => (p === path ? nextPath : `${nextPath}${p.slice(path.length)}`);
    for (const tab of state.tabs) {
      if (tab.kind !== "file" || !matches(tab.path) || tab.loadState === "unloaded") continue;
      const [renamed, content] = [rw(tab.path), readBuffer(tab.path)];
      getDoc(renamed).saved = docs.get(tab.path)?.saved ?? "";
      docs.delete(tab.path);
      rt.lsp?.closeDocument(
        tab.path,
        detectLanguage(tab.path, runtimeCtx()?.languageServerExtensions).lspId,
      );
      disposeWorkspaceModel(props.monaco, c.workspaceID, tab.path);
      setModelBuffer(renamed, content);
      paneHandles.primary?.evictViewState(tab.id);
      paneHandles.secondary?.evictViewState(tab.id);
      clearPathTimers(tab.path);
      if (!tab.binary && tab.loadState === "ready") openTabInLsp(rt.lsp, renamed);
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

  const openAgentWithPrompt = (prompt?: string, contextItem?: ContextItem) => {
    props.onFocusCompanion?.();
    patchState({
      agentDraftRequest: {
        seq: ++rt.seq,
        text: prompt ?? "",
        ...(contextItem ? { contextItem } : {}),
      },
    });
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
    ["mod+t", () => openQuickOpen("workspace-symbols"), ideNonTerm],
    [
      "mod+s",
      () => {
        const tab = untrack(activeTab);
        if (tab?.kind === "file") void saveFile(tab.path, false, true);
      },
      ideReady,
    ],
    ["mod+shift+f", openSearch, ideNonTerm],
    ["mod+b", toggleSidebar, ideNonTerm],
    ["ctrl+`", toggleConsole, ideReady],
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
      if (tab.kind === "file" && !tab.binary && tab.loadState === "ready")
        openTabInLsp(rt.lsp, tab.path, lspId);
    showNotice(lspId ? `Restarted ${lspId} language server.` : "Restarted language servers.");
  };
  const activeLang = () =>
    activePath()
      ? detectLanguage(activePath() as string, runtimeCtx()?.languageServerExtensions)
      : undefined;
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

  const addFileToChat = (path: string) => {
    const clean = normalizePath(path);
    if (!clean) return;
    openAgentWithPrompt("", {
      kind: "file",
      id: clean,
      label: baseName(clean),
      subtitle: clean,
    });
  };
  const toggleTabPreview = (tabId: string) => {
    const tab = findTab(tabId);
    if (tab?.kind !== "file") return;
    updateTab(tabId, (t) => ({ ...t, autoOpened: false, previewOpen: !t.previewOpen }));
  };

  const ideCommands = createMemo(() =>
    buildIDECommands({
      prefs,
      splitOpen: state.splitOpen,
      hasActiveFile: Boolean(activePath()),
      hasLocalIDE: Boolean(props.onOpenLocalIDE),
      patchPrefs,
      addActiveFileToChat: () => {
        const path = activePath();
        if (path) addFileToChat(path);
      },
      formatDocument: () => {
        const path = activePath();
        if (!path || isCompanionRepoPath(path)) return;
        void focusedHandle()?.format();
      },
      openWorkspaceSymbols: () => openQuickOpen("workspace-symbols"),
      cycleIndent,
      toggleSplit,
      toggleDiff: () => {
        const id = activeTabId();
        if (id) void toggleDiff(id);
      },
      toggleConsole,
      gitFetch: () => {
        if (!canWrite()) return;
        void mutateGit("fetch")
          .then(() => {
            showNotice("Fetched from origin.", "success");
          })
          .catch((e) => showNotice(e instanceof Error ? e.message : "Fetch failed.", "error"));
      },
      reloadActiveFile: () => {
        const tab = activeTab();
        if (tab?.kind === "file") void reloadFile(tab.path, false);
      },
      restartLsp: () => restartLsp(activeLang()?.lspId),
      openLocalIDE: props.onOpenLocalIDE,
    }),
  );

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
    gitStatus,
    refreshGit,
    mutateGit,
    ensureModel,
    loadDirectory,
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
    toggleSidebar,
    toggleTabPreview,
    toggleDiff,
    saveFile: (path, force) => saveFile(path, force, true),
    reloadFile: (path) => reloadFile(path, false),
    setSelectionText: (txt) => {
      rt.selection = txt;
    },
    askCoding: (path, s, e, _snippet) => {
      const lines = s === e ? `${s}` : `${s}-${e}`;
      openAgentWithPrompt("", {
        kind: "file",
        id: path,
        label: `${path.split("/").pop() ?? path}:${lines}`,
        subtitle: path,
        meta: { lines },
      });
    },
    addFileToChat,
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
      refreshFilesAndGit();
      for (const p of paths) {
        const tab = findTab(p);
        if (tab?.loadState === "ready") void reloadFile(p, true);
      }
    },
    showNotice,
    openAgentWithPrompt,
    openPreview,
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
                    ["explorer", "folder", t("workspace.ideExplorer"), undefined],
                    ["search", "search", t("workspace.ideSearch"), "mod+shift+f"],
                    ["git", "git-branch", t("workspace.ideSourceControl"), undefined],
                  ] as const
                ).map(([id, icon, label, kbd]) => (
                  <Button
                    variant="ghost"
                    size="xs"
                    aria-label={label}
                    data-tip={label}
                    data-tip-kbd={kbd ? formatShortcut(kbd) : undefined}
                    data-tip-speed="quick"
                    aria-pressed={props.sidebarTab() === id ? "true" : "false"}
                    class={`relative h-6 min-h-0 justify-center gap-1 rounded-sm px-1.5 text-2xs font-medium [&_svg]:size-3.5 ${props.sidebarTab() === id ? "bg-accent text-river-deep" : "text-ink-muted"}`}
                    onClick={() => (id === "search" ? openSearch() : props.setSidebarTab(id))}
                  >
                    <Icon name={icon} />
                    <Show when={id === "git" && (gitStatus()?.files.length ?? 0) > 0}>
                      <span class="inline-flex min-w-3.5 items-center justify-center rounded-pill bg-river-deep px-1 font-mono text-[9px] font-semibold tabular-nums text-ink-inverse">
                        {gitStatus()?.files.length}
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
                  class="flex flex-none items-center justify-between gap-2 border-b border-warning/35 bg-warning-soft/55 px-3 py-1 text-xs text-ink"
                >
                  <span class="flex min-w-0 items-center gap-2">
                    <span class="size-2 flex-none rounded-full bg-warning" aria-hidden="true" />
                    <span class="truncate">{t("workspace.ideAgentEditingBanner")}</span>
                  </span>
                  <Show when={props.onFocusCompanion}>
                    {(focusCompanion) => (
                      <Button
                        variant="ghost"
                        size="2xs"
                        class="h-5 flex-none px-2 text-2xs font-medium text-ink"
                        onClick={() => focusCompanion()()}
                      >
                        {t("workspace.ideAgentFocusChat")}
                      </Button>
                    )}
                  </Show>
                </div>
              </Show>
              <Show
                when={
                  runtimeCtx()?.writerState !== "agent" &&
                  runtimeCtx()?.environmentDrift?.drifted &&
                  runtimeCtx()?.environmentDrift
                }
              >
                {(drift) => (
                  <div
                    role="status"
                    data-testid="workspace-environment-drift-banner"
                    class="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-line-accent/40 bg-accent/35 px-3 py-1 text-xs text-ink"
                  >
                    <span class="flex min-w-0 items-center gap-2">
                      <span
                        class="size-2 flex-none rounded-full bg-river-deep"
                        aria-hidden="true"
                      />
                      <span class="truncate">
                        {confirmingRebuild() && hasDirtyOrUnpushedGit()
                          ? t("workspace.ideEnvironmentDriftDirtyWarn")
                          : t("workspace.ideEnvironmentDriftBanner", {
                              branch: drift().targetBranch,
                              summary: driftSummary(),
                            })}
                      </span>
                    </span>
                    <div class="flex flex-none items-center gap-1.5">
                      <Show
                        when={confirmingRebuild()}
                        fallback={
                          <Button
                            variant="quiet"
                            size="2xs"
                            disabled={rebuildingWorkspace()}
                            class="h-5 flex-none px-2 text-2xs font-medium text-ink"
                            onClick={() => {
                              if (hasDirtyOrUnpushedGit() || runtimeCtx()?.kind === "personal")
                                setConfirmingRebuild(true);
                              else void rebuildWorkspaceEnvironment(false);
                            }}
                          >
                            {rebuildingWorkspace()
                              ? t("workspace.ideEnvironmentRebuilding")
                              : t("workspace.ideEnvironmentRebuild")}
                          </Button>
                        }
                      >
                        <Button
                          variant="quiet"
                          size="2xs"
                          disabled={rebuildingWorkspace()}
                          class="h-5 flex-none px-2 text-2xs font-medium text-ink"
                          onClick={() => setConfirmingRebuild(false)}
                        >
                          {t("common.cancel")}
                        </Button>
                        <Button
                          variant="quiet"
                          size="2xs"
                          disabled={rebuildingWorkspace()}
                          class="h-5 flex-none px-2 text-2xs font-medium text-warning"
                          onClick={() => void rebuildWorkspaceEnvironment(hasDirtyOrUnpushedGit())}
                        >
                          {hasDirtyOrUnpushedGit()
                            ? t("workspace.ideEnvironmentRebuildForce")
                            : t("workspace.ideEnvironmentRebuild")}
                        </Button>
                      </Show>
                    </div>
                  </div>
                )}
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
                    onStep={(delta) =>
                      patchState({
                        splitRatio: Math.min(75, Math.max(25, state.splitRatio + delta * 5)),
                      })
                    }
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

          <IDEStatusBar
            writerBadge={writerBadge()}
            errorCount={errorCount()}
            warningCount={warningCount()}
            failedProcessCount={failedProcessCount()}
            activeLang={activeLang()}
            onOpenGit={() => openSidebar("git")}
            onOpenProblems={() => openConsoleTab("problems")}
            onOpenServices={() => openConsoleTab("services")}
            onGoToLine={() => focusedHandle()?.goToLine()}
            onCycleIndent={cycleIndent}
            onRestartLsp={(lspId) => restartLsp(lspId)}
          />

          <IDEQuickOpen
            open={state.quickOpenVisible}
            initialMode={state.quickOpenMode}
            files={allFiles()}
            recentFiles={
              state.mruPaths.length
                ? state.mruPaths
                : state.tabs.filter((t) => t.kind === "file").map((t) => t.path)
            }
            activeFile={activePath()}
            truncated={filesRead.data()?.truncated}
            commands={ideCommands()}
            loadSymbols={async () => {
              const tab = untrack(activeTab);
              return tab?.kind === "file" && rt.lsp
                ? rt.lsp.getDocumentSymbols(
                    tab.path,
                    detectLanguage(tab.path, runtimeCtx()?.languageServerExtensions).lspId,
                  )
                : [];
            }}
            loadWorkspaceSymbols={(query) => rt.lsp?.workspaceSymbols(query) ?? Promise.resolve([])}
            onSelectFile={(p, beside, line) =>
              void openFile(p, beside, line ? { line, column: 1 } : undefined)
            }
            onJumpSymbol={(line, column) => {
              const tab = untrack(activeTab);
              if (tab?.kind === "file") void openFile(tab.path, undefined, { line, column });
            }}
            onJumpWorkspaceSymbol={(path, line, column) =>
              void openFile(path, undefined, { line, column })
            }
            onClose={() => patchState({ quickOpenVisible: false })}
          />
        </div>
      </IDEContext>
    </Show>
  );
}
