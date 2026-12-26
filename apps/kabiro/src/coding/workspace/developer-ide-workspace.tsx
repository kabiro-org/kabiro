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
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { resolvedTheme } from "../../app/ui/theme";
import { notify } from "../../app/ui/toast";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import type { IDEChromeState } from "../ide/ide-chrome";
import {
  baseName,
  createWorkspaceIDEClient,
  IDERequestError,
  normalizePath,
  type RuntimeProcess,
  type SourceChange,
  type WorkspaceGitStatus,
  type WorkspaceIDEClient,
  type WorkspaceRuntimeContext,
} from "../ide/ide-client";
import { type ConsoleTab, IDEConsoleDrawer } from "../ide/ide-console";
import {
  disposeAllWorkspaceModels,
  disposeWorkspaceModel,
  type EditorCursor,
  type EditorHandle,
  IDEEditorPane,
  type OpenEditorTab,
} from "../ide/ide-editor";
import { IDEExplorer } from "../ide/ide-explorer";
import { computeGitGutterHunks, type GitGutterHunks } from "../ide/ide-git-graph";
import { detectLanguage } from "../ide/ide-languages";
import { createIDELspManager, type IDEDiagnostic, type IDELspManager } from "../ide/ide-lsp";
import { loadMonaco } from "../ide/ide-monaco";
import { type IDECommandAction, IDEQuickOpen, type QuickOpenMode } from "../ide/ide-quick-open";
import { IDEGitSidebar, IDESearchSidebar } from "../ide/ide-sidebars";
import type { ActivityNavigationRequest, DevelopmentPreviewMessage } from "./ide-messages";

import { IDEAgentSidebar } from "./ide-agent-sidebar";

type SidebarTab = "explorer" | "search" | "git" | "agent";
type DiffScope = "staged" | "unstaged" | "working" | "base";

type IDEPrefs = {
  sidebarOpen: boolean;
  sidebarWidth: number;
  agentPosition: "left" | "right";
  agentWidth: number;
  consoleHeight: number;
  wordWrap: boolean;
  autoSave: boolean;
  formatOnSave: boolean;
  fontSize: number;
  tabSize: number;
  insertSpaces: boolean;
};

type NavLocation = { readonly path: string; readonly line: number; readonly column: number };

type DiffPayload = {
  readonly original: string;
  readonly modified?: string | undefined;
  readonly readOnly: boolean;
  readonly label: string;
};

const DEFAULT_PREFS: IDEPrefs = {
  sidebarOpen: true,
  sidebarWidth: 248,
  agentPosition: "left",
  agentWidth: 340,
  consoleHeight: 230,
  wordWrap: false,
  autoSave: true,
  formatOnSave: false,
  fontSize: 13,
  tabSize: 2,
  insertSpaces: true,
};

const PREFS_STORAGE_KEY = "kabiro:ide-prefs:v1";
const TABS_STORAGE_PREFIX = "kabiro:ide-tabs:";

function readPersistedPrefs(): Partial<IDEPrefs> {
  try {
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<IDEPrefs>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writePersistedPrefs(prefs: IDEPrefs) {
  try {
    localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {}
}

function readPersistedTabs(wsID: string): { openTabs?: string[]; primaryPath?: string } {
  try {
    const raw = localStorage.getItem(`${TABS_STORAGE_PREFIX}${wsID}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as { openTabs?: string[]; primaryPath?: string };
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function writePersistedTabs(
  wsID: string,
  state: { openTabs: string[]; primaryPath?: string | undefined },
) {
  try {
    localStorage.setItem(`${TABS_STORAGE_PREFIX}${wsID}`, JSON.stringify(state));
  } catch {}
}

function clampPrefs(saved: Partial<IDEPrefs>): IDEPrefs {
  return {
    sidebarOpen:
      typeof saved.sidebarOpen === "boolean" ? saved.sidebarOpen : DEFAULT_PREFS.sidebarOpen,
    sidebarWidth:
      typeof saved.sidebarWidth === "number"
        ? Math.min(440, Math.max(180, saved.sidebarWidth))
        : DEFAULT_PREFS.sidebarWidth,
    agentPosition: saved.agentPosition === "right" ? "right" : "left",
    agentWidth:
      typeof saved.agentWidth === "number"
        ? Math.min(540, Math.max(260, saved.agentWidth))
        : DEFAULT_PREFS.agentWidth,
    consoleHeight:
      typeof saved.consoleHeight === "number"
        ? Math.min(540, Math.max(140, saved.consoleHeight))
        : DEFAULT_PREFS.consoleHeight,
    wordWrap: typeof saved.wordWrap === "boolean" ? saved.wordWrap : DEFAULT_PREFS.wordWrap,
    autoSave: typeof saved.autoSave === "boolean" ? saved.autoSave : DEFAULT_PREFS.autoSave,
    formatOnSave:
      typeof saved.formatOnSave === "boolean" ? saved.formatOnSave : DEFAULT_PREFS.formatOnSave,
    fontSize:
      typeof saved.fontSize === "number"
        ? Math.min(20, Math.max(11, saved.fontSize))
        : DEFAULT_PREFS.fontSize,
    tabSize: saved.tabSize === 4 ? 4 : 2,
    insertSpaces:
      typeof saved.insertSpaces === "boolean" ? saved.insertSpaces : DEFAULT_PREFS.insertSpaces,
  };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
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
    if (ref === "HEAD") {
      const cached = headCache.get(path);
      if (cached !== undefined) return cached;
    }
    try {
      const r = await c.gitShow(path, ref);
      if (ref === "HEAD") headCache.set(path, r.content);
      return r.content;
    } catch {
      return "";
    }
  };
  if (deleted) {
    const orig =
      scope === "unstaged" ? (await show(":0:")) || (await show("HEAD")) : await show("HEAD");
    return { original: orig, modified: "", readOnly: true, label: "Deleted" };
  }
  if (scope === "staged") {
    const [original, modified] = await Promise.all([show("HEAD"), show(":0:")]);
    return { original, modified, readOnly: true, label: "Staged" };
  }
  if (scope === "base") {
    const [original, modified] = await Promise.all([show(baseSha || "HEAD"), show("HEAD")]);
    return { original, modified, readOnly: true, label: "Branch" };
  }
  if (scope === "unstaged") {
    const idx = await c
      .gitShow(path, ":0:")
      .then((r) => (r.exists === false ? undefined : r.content))
      .catch(() => undefined);
    return {
      original: idx !== undefined ? idx : await show("HEAD"),
      readOnly: false,
      label: "Diff",
    };
  }
  return { original: await show("HEAD"), readOnly: false, label: "Diff" };
}

const applyDiffToTab = (tab: OpenEditorTab, diff: DiffPayload): OpenEditorTab => ({
  ...tab,
  diffMode: true,
  diffOriginal: diff.original,
  diffModified: diff.modified,
  diffReadOnly: diff.readOnly,
  diffLabel: diff.label,
});

const clearDiffFromTab = (tab: OpenEditorTab): OpenEditorTab => ({
  ...tab,
  diffMode: false,
  diffReadOnly: false,
  diffModified: undefined,
});

const mergeFastGitStatus = (
  prev: WorkspaceGitStatus | undefined,
  next: WorkspaceGitStatus,
): WorkspaceGitStatus => ({
  ...next,
  ...(next.stashCount !== undefined
    ? {}
    : prev?.stashCount !== undefined
      ? { stashCount: prev.stashCount }
      : {}),
  ...(next.branches ? {} : prev?.branches ? { branches: prev.branches } : {}),
  ...(next.baseFiles ? {} : prev?.baseFiles ? { baseFiles: prev.baseFiles } : {}),
  ...(next.commits ? {} : prev?.commits ? { commits: prev.commits } : {}),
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
        const decKey = isVert() ? "ArrowLeft" : "ArrowDown";
        const incKey = isVert() ? "ArrowRight" : "ArrowUp";
        if (e.key === decKey) {
          e.preventDefault();
          props.onStep(-1);
        } else if (e.key === incKey) {
          e.preventDefault();
          props.onStep(1);
        }
      }}
    />
  );
}

type DeveloperIDEProps = {
  projectID: string | undefined;
  allowed: boolean;
  preparingSelection?: boolean;
  workspaceID: string | undefined;
  preparationFailure?: string | undefined;
  onRetrySelection?: (() => void) | undefined;
  active: boolean;
  onDevelopmentPreview: (message: DevelopmentPreviewMessage) => void;
  navigation?: ActivityNavigationRequest | undefined;
  onNavigationOutcome?: ((id: string, error?: string) => void) | undefined;
  focusServiceLogs?: { id: string; process?: string | undefined } | undefined;
  onFocusServiceLogsHandled?: ((id: string) => void) | undefined;
  onActiveFile?: ((workspaceID: string, path: string | undefined) => void) | undefined;
  onChromeState?: ((state: IDEChromeState) => void) | undefined;
  onOpenLocalIDE?: (() => void) | undefined;
  onConfigureRuntime?: (() => void) | undefined;
  onOpenTicket?: ((ticketID: string) => void) | undefined;
};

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

export function DeveloperIDEWorkspace(props: DeveloperIDEProps) {
  const [monacoMod, setMonacoMod] = createSignal<typeof MonacoNS | undefined>(undefined);
  const [monacoError, setMonacoError] = createSignal("");
  const [sidebarTab, setSidebarTab] = createSignal<SidebarTab>("explorer");

  const ensureMonaco = () => {
    if (untrack(monacoMod)) return;
    void loadMonaco()
      .then((m) => setMonacoMod(m))
      .catch((cause) =>
        setMonacoError(cause instanceof Error ? cause.message : "Could not load code editor."),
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
          <div class="flex min-h-0 flex-1 overflow-hidden">
            <Show when={props.allowed}>
              <aside class="flex min-h-0 w-[260px] flex-none flex-col overflow-hidden border-e border-line-subtle bg-subpane">
                <nav
                  aria-label="IDE views"
                  class="grid h-9 flex-none grid-cols-4 items-center gap-0.5 border-b border-line-subtle px-1.5"
                >
                  {(
                    [
                      ["explorer", "folder", t("workspace.ideExplorer")],
                      ["search", "search", t("workspace.ideSearch")],
                      ["git", "git-branch", t("workspace.ideSourceControl")],
                      ["agent", "agent", t("workspace.ideTabAgent")],
                    ] as const
                  ).map(([id, icon, label]) => (
                    <button
                      type="button"
                      aria-label={label}
                      aria-pressed={sidebarTab() === id ? "true" : "false"}
                      data-tip={label}
                      disabled={id !== "agent"}
                      class={`inline-flex h-7 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-ink-muted transition-colors hover:not-disabled:bg-row-hover hover:not-disabled:text-ink disabled:opacity-35 [&_svg]:size-4 ${sidebarTab() === id ? "bg-accent text-river-deep" : ""}`}
                      onClick={() => setSidebarTab(id)}
                    >
                      <Icon name={icon} />
                    </button>
                  ))}
                </nav>
                <div
                  class="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
                  hidden={sidebarTab() !== "agent"}
                >
                  <IDEAgentSidebar
                    projectID={() => props.projectID}
                    workspaceID={() => props.workspaceID}
                    canDevelop={() => props.allowed}
                    active={() => props.active && sidebarTab() === "agent"}
                    onOpenTicket={props.onOpenTicket}
                    onWakeWorkspace={props.onRetrySelection}
                  />
                </div>
              </aside>
            </Show>
            <div class="flex min-h-0 min-w-0 flex-1 flex-col">
              <EmptyIDEState
                message={t("workspace.idePreparingEditor")}
                error={plainErrorMessage(props.preparationFailure || monacoError() || "")}
                onConfigureRuntime={props.onConfigureRuntime}
                onRetry={props.onRetrySelection}
              />
            </div>
          </div>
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
  const [runtimeCtx, setRuntimeCtx] = createSignal<WorkspaceRuntimeContext | undefined>(undefined);
  const [bootError, setBootError] = createSignal("");
  const [booting, setBooting] = createSignal(false);
  const [prefs, setPrefs] = createStore<IDEPrefs>(clampPrefs(readPersistedPrefs()));
  const patchPrefs = (partial: Partial<IDEPrefs>) =>
    setPrefs((s) => {
      Object.assign(s, partial);
    });

  const sidebarTab = () => props.sidebarTab();
  const setSidebarTab = (tab: SidebarTab) => props.setSidebarTab(tab);
  const [agentDraftRequest, setAgentDraftRequest] = createSignal<
    { seq: number; text: string } | undefined
  >();
  let agentDraftSeq = 0;
  const [searchFocusNonce, setSearchFocusNonce] = createSignal(0);
  const [searchSeed, setSearchSeed] = createSignal("");
  const [consoleOpen, setConsoleOpen] = createSignal(false);
  const [consoleTab, setConsoleTab] = createSignal<ConsoleTab>("terminal");
  const [consoleMaximized, setConsoleMaximized] = createSignal(false);
  const [focusedService, setFocusedService] = createSignal<string | undefined>(undefined);
  const [quickOpenVisible, setQuickOpenVisible] = createSignal(false);
  const [quickOpenMode, setQuickOpenMode] = createSignal<QuickOpenMode>("files");
  const [tabs, setTabs] = createSignal<OpenEditorTab[]>([]);
  const [primaryTabIds, setPrimaryTabIds] = createSignal<string[]>([]);
  const [secondaryTabIds, setSecondaryTabIds] = createSignal<string[]>([]);
  const [primaryTabId, setPrimaryTabId] = createSignal<string | undefined>(undefined);
  const [secondaryTabId, setSecondaryTabId] = createSignal<string | undefined>(undefined);
  const [focusedPane, setFocusedPane] = createSignal<"primary" | "secondary">("primary");
  const [splitOpen, setSplitOpen] = createSignal(false);
  const [splitRatio, setSplitRatio] = createSignal(50);
  const [themeRevision, setThemeRevision] = createSignal(0);
  const [pendingDiscardTabId, setPendingDiscardTabId] = createSignal<string | undefined>(undefined);
  const [navHistory, setNavHistory] = createSignal<NavLocation[]>([]);
  const [navIndex, setNavIndex] = createSignal(-1);
  const [mruPaths, setMruPaths] = createSignal<string[]>([]);
  const [gutterHunksByPath, setGutterHunksByPath] = createSignal<Record<string, GitGutterHunks>>(
    {},
  );
  const [packageScripts, setPackageScripts] = createSignal<Record<string, string>>({});
  const [cursor, setCursor] = createSignal<EditorCursor>({ line: 1, column: 1 });
  const [allFiles, setAllFiles] = createSignal<string[]>([]);
  const [filesTruncated, setFilesTruncated] = createSignal(false);
  const [gitStatus, setGitStatus] = createSignal<WorkspaceGitStatus | undefined>(undefined);
  const [processes, setProcesses] = createSignal<RuntimeProcess[]>([]);
  const [processStatus, setProcessStatus] = createSignal<string | null>(null);
  const [diagnostics, setDiagnostics] = createSignal<IDEDiagnostic[]>([]);
  const [lspStatuses, setLspStatuses] = createSignal<
    Record<string, "connecting" | "ready" | "unavailable">
  >({});
  const [refreshToken, setRefreshToken] = createSignal(0);

  // Non-reactive buffer maps & imperative pane handles -> zero per-keystroke re-renders & deterministic awaits!
  const contentBuffers = new Map<string, string>();
  const savedBuffers = new Map<string, string>();
  const gitHeadCache = new Map<string, string>();
  const recentSelfSaves = new Map<string, number>();
  const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const gutterTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const resavePending = new Set<string>();
  const editRevisions = new Map<string, number>();
  const paneHandles: { primary?: EditorHandle | undefined; secondary?: EditorHandle | undefined } =
    {};

  let disposed = false;
  let editorStageEl: HTMLDivElement | undefined;
  let lastSelectionText = "";
  let lsp: IDELspManager | undefined;
  let sseTreeTimer: ReturnType<typeof setTimeout> | undefined;
  let gitRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let bootAbort: AbortController | undefined;
  let activeDragCleanup: (() => void) | undefined;
  let tabsRestored = false;
  let lastNavID: string | undefined;
  let lastFocusedLogID: string | undefined;

  const showNotice = (msg: string, tone: "info" | "success" | "error" = "info") => {
    const clean = plainErrorMessage(msg);
    if (!clean) return;
    if (tone === "error") notify.error(clean);
    else if (tone === "success") notify.success(clean);
    else notify.info(clean);
  };

  const canWrite = () => runtimeCtx()?.canWrite !== false && runtimeCtx()?.state === "ready";
  const effectiveError = () =>
    plainErrorMessage(
      bootError() || props.monacoError || props.preparationFailure || runtimeCtx()?.failure || "",
    );
  const isReady = () =>
    Boolean(runtimeCtx()?.state === "ready" && !bootError() && !props.monacoError);

  const gitModifiedPaths = createMemo(() => {
    const set = new Set<string>();
    for (const f of gitStatus()?.files ?? []) set.add(normalizePath(f.path));
    return set;
  });

  const dirtyPaths = createMemo(() => {
    const set = new Set<string>();
    for (const tab of tabs()) if (tab.kind === "file" && tab.dirty) set.add(tab.path);
    return set;
  });

  const findTab = (id: string | undefined) =>
    id ? tabs().find((tab) => tab.id === id) : undefined;

  const activeFocusedTabId = () =>
    focusedPane() === "secondary" && splitOpen()
      ? (secondaryTabId() ?? primaryTabId())
      : primaryTabId();

  const activeFocusedTab = () => findTab(activeFocusedTabId());
  const activeFocusedPath = () => activeFocusedTab()?.path;
  const focusedHandle = () =>
    focusedPane() === "secondary" && splitOpen()
      ? (paneHandles.secondary ?? paneHandles.primary)
      : paneHandles.primary;

  const openQuickOpen = (mode: QuickOpenMode = "files") => {
    setQuickOpenMode(mode);
    setQuickOpenVisible(true);
  };
  const toggleSidebar = () => patchPrefs({ sidebarOpen: !prefs.sidebarOpen });
  const toggleConsole = () => setConsoleOpen((v) => !v);
  const getBufferContent = (path: string) => contentBuffers.get(path) ?? "";

  const markSelfMutation = (paths: readonly string[]) => {
    const now = Date.now();
    for (const p of paths) {
      const clean = normalizePath(p);
      if (clean) recentSelfSaves.set(clean, now);
    }
  };

  const runningAppProcess = createMemo(() =>
    processes().find((p) => p.state === "running" && p.name.startsWith("app")),
  );
  const failedAppProcess = createMemo(() =>
    processes().find((p) => p.state === "failed" && p.name.startsWith("app")),
  );
  const failedProcessCount = createMemo(
    () => processes().filter((p) => p.state === "failed").length,
  );
  const scriptRunner = createMemo<"bun" | "pnpm" | "yarn" | "npm">(() => {
    const files = allFiles();
    if (files.includes("bun.lock") || files.includes("bun.lockb")) return "bun";
    if (files.includes("pnpm-lock.yaml")) return "pnpm";
    if (files.includes("yarn.lock")) return "yarn";
    if (files.includes("package-lock.json")) return "npm";
    return "bun";
  });

  const openLivePreview = () => {
    const proc = runningAppProcess();
    const attemptID = runtimeCtx()?.attemptID;
    if (!proc || !attemptID) return;
    props.onDevelopmentPreview({
      type: "kabiro:open-development-preview",
      attemptID,
      workspaceID: c.workspaceID,
      process: proc.name,
      label: proc.label ?? proc.name,
    });
  };

  const openFailedServiceLogs = () => {
    const proc = failedAppProcess();
    if (!proc) return;
    setFocusedService(proc.name);
    setConsoleOpen(true);
    setConsoleTab("services");
  };

  // Observe desktop background/theme attributes (never class!) so Monaco & XTerm sync surface colors live.
  onSettled(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (untrack(dirtyPaths).size > 0) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    const mo = new MutationObserver(() => setThemeRevision((n) => n + 1));
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-background", "data-theme"],
    });
    const bodyBg = document.querySelector("body [data-background]");
    if (bodyBg) mo.observe(bodyBg, { attributes: true, attributeFilter: ["data-background"] });
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      mo.disconnect();
    };
  });

  createChangeEffect(
    () => ({
      ready: isReady(),
      activeFile: activeFocusedPath(),
      activeDirty: Boolean(activeFocusedTab()?.dirty),
      branch: gitStatus()?.branch,
      ahead: gitStatus()?.ahead,
      behind: gitStatus()?.behind,
      livePreviewLabel: runningAppProcess()
        ? (runningAppProcess()?.label ?? runningAppProcess()?.name)
        : undefined,
      failedServiceLabel: failedAppProcess()
        ? (failedAppProcess()?.label ?? failedAppProcess()?.name)
        : undefined,
      sidebarOpen: prefs.sidebarOpen,
      consoleOpen: consoleOpen(),
    }),
    (state) => {
      props.onChromeState?.({
        ...state,
        openQuickOpen: () => openQuickOpen("files"),
        openLivePreview: state.livePreviewLabel ? openLivePreview : undefined,
        openFailedServiceLogs: state.failedServiceLabel ? openFailedServiceLogs : undefined,
        openLocalIDE: props.onOpenLocalIDE,
        toggleSidebar,
        toggleConsole,
      });
    },
  );

  createChangeEffect(
    () => ({ wsID: props.workspaceID, path: activeFocusedPath() }),
    ({ wsID, path }) => {
      if (wsID) props.onActiveFile?.(wsID, path);
    },
  );

  // Debounced, flat-keyed persistence (never fires on typing or before initial restore finishes!)
  const openTabPathsKey = createMemo(() =>
    tabs()
      .filter((tab) => tab.kind === "file")
      .map((tab) => tab.path)
      .join("\0"),
  );

  createChangeEffect(
    () => {
      if (!isReady()) return undefined;
      const primaryTab = findTab(primaryTabId());
      return {
        ...prefs,
        openTabPathsKey: openTabPathsKey(),
        primaryPath: primaryTab?.kind === "file" ? primaryTab.path : undefined,
      };
    },
    (p) => {
      if (!p || !tabsRestored) return;
      clearTimeout(persistTimer);
      persistTimer = setTimeout(() => {
        if (disposed) return;
        const { openTabPathsKey: key, primaryPath, ...rest } = p;
        writePersistedPrefs(rest);
        writePersistedTabs(c.workspaceID, {
          openTabs: key ? key.split("\0") : [],
          ...(primaryPath ? { primaryPath } : {}),
        });
      }, 300);
    },
  );

  createChangeEffect(
    () => Boolean(props.active && props.allowed && isReady()),
    (shouldLoad) => {
      if (shouldLoad && !props.monaco) props.onEnsureMonaco();
    },
  );

  const scheduleGitRefresh = (fast = false) => {
    clearTimeout(gitRefreshTimer);
    gitRefreshTimer = setTimeout(() => {
      if (disposed) return;
      void c
        .gitStatus(fast)
        .then((st) => {
          if (!disposed) setGitStatus((prev) => (fast ? mergeFastGitStatus(prev, st) : st));
        })
        .catch(() => {});
    }, 200);
  };

  const refreshFilesAndGit = () => {
    void c
      .listAllFiles()
      .then((res) => {
        if (disposed) return;
        setAllFiles(res.files);
        setFilesTruncated(res.truncated);
      })
      .catch(() => {});
    scheduleGitRefresh(false);
  };

  async function awaitReadyRuntime(signal: AbortSignal) {
    let ctx = await c.getRuntime(signal);
    if (ctx.state === "ready") return ctx;
    if (ctx.state !== "starting" && ctx.state !== "reconnecting") {
      ctx = await c.ensureRuntime(signal);
    }
    for (
      let i = 0;
      i < 45 && !signal.aborted && (ctx.state === "starting" || ctx.state === "reconnecting");
      i++
    ) {
      setRuntimeCtx(ctx);
      await sleepAbortable(1_000, signal);
      if (signal.aborted) return ctx;
      ctx = await c.getRuntime(signal);
    }
    if (!signal.aborted && ctx.state !== "ready")
      throw new Error(ctx.failure || "Workspace could not start. Click Retry.");
    return ctx;
  }

  function startBoot() {
    bootAbort?.abort();
    const ctrl = new AbortController();
    bootAbort = ctrl;
    void bootWorkspace(ctrl.signal);
  }

  async function loadPackageScripts(files: readonly string[]) {
    if (!files.includes("package.json")) return;
    try {
      const res = await c.readFile("package.json");
      if (disposed || res.binary) return;
      const parsed = JSON.parse(res.content) as { scripts?: Record<string, unknown> };
      const scripts: Record<string, string> = {};
      if (parsed.scripts && typeof parsed.scripts === "object") {
        for (const [k, v] of Object.entries(parsed.scripts)) {
          if (typeof v === "string") scripts[k] = v;
        }
      }
      setPackageScripts(scripts);
    } catch {}
  }

  async function refreshGutterForPath(path: string) {
    const clean = normalizePath(path);
    if (!untrack(gitModifiedPaths).has(clean)) {
      setGutterHunksByPath((prev) => {
        if (!prev[clean]) return prev;
        const next = { ...prev };
        delete next[clean];
        return next;
      });
      return;
    }
    let headText = gitHeadCache.get(clean);
    if (headText === undefined) {
      try {
        const res = await c.gitShow(clean, "HEAD");
        if (disposed) return;
        headText = res.content;
        gitHeadCache.set(clean, headText);
      } catch {
        // Never poison gitHeadCache with "" on transient HTTP error!
        return;
      }
    }
    const currentText = contentBuffers.get(clean);
    if (currentText === undefined) return;
    const hunks = computeGitGutterHunks(headText, currentText);
    setGutterHunksByPath((prev) => ({ ...prev, [clean]: hunks }));
  }

  const refreshVisibleGutters = () => {
    const visible = new Set<string>();
    const pTab = untrack(() => findTab(primaryTabId()));
    if (pTab?.kind === "file" && !pTab.binary && !pTab.loading) visible.add(pTab.path);
    if (untrack(splitOpen)) {
      const sTab = untrack(() => findTab(secondaryTabId()));
      if (sTab?.kind === "file" && !sTab.binary && !sTab.loading) visible.add(sTab.path);
    }
    for (const p of visible) void refreshGutterForPath(p);
  };

  async function openInitialWorkspaceTabs(signal: AbortSignal) {
    const saved = readPersistedTabs(c.workspaceID);
    const listedAll = await c.listAllFiles(signal).catch(() => ({ files: [], truncated: false }));
    if (signal.aborted || disposed) return;
    setAllFiles(listedAll.files);
    setFilesTruncated(listedAll.truncated);
    void loadPackageScripts(listedAll.files);
    // Respect an incoming explicit navigation (e.g. Popout ?file=...) so initial restore never steals focus.
    if (props.navigation || untrack(tabs).length > 0) return;
    const existingSet = new Set(listedAll.files);

    if (saved.openTabs?.length) {
      const toRestore = saved.openTabs
        .filter((p) => listedAll.truncated || existingSet.has(p))
        .slice(0, 12);
      if (toRestore.length > 0) {
        await runBounded(toRestore, 4, (p) => openFile(p, false));
        if (
          !signal.aborted &&
          !disposed &&
          !props.navigation &&
          saved.primaryPath &&
          toRestore.includes(saved.primaryPath)
        ) {
          setPrimaryTabId(saved.primaryPath);
        }
        return;
      }
    }
    const rootFiles = listedAll.files.filter((f) => !f.includes("/"));
    const landing =
      rootFiles.find((f) => /^readme\.md$/i.test(f)) ??
      rootFiles.find((f) => f === "package.json") ??
      rootFiles[0] ??
      listedAll.files[0];
    if (landing && !signal.aborted && !disposed && !props.navigation && untrack(tabs).length === 0)
      await openFile(landing, false);
  }

  async function bootWorkspace(signal: AbortSignal) {
    setBooting(true);
    setBootError("");
    tabsRestored = false;
    try {
      const ctx = await awaitReadyRuntime(signal);
      if (signal.aborted || disposed) return;
      setRuntimeCtx(ctx);
      scheduleGitRefresh(false);
      setRefreshToken((n) => n + 1);
      await openInitialWorkspaceTabs(signal);
      if (!signal.aborted && !disposed) tabsRestored = true;
    } catch (cause) {
      if (!signal.aborted && !disposed) {
        setBootError(
          cause instanceof Error ? plainErrorMessage(cause.message) : "Workspace is unavailable.",
        );
      }
    } finally {
      if (!signal.aborted && !disposed) setBooting(false);
    }
  }

  createChangeEffect(
    () => ({ active: props.active, allowed: props.allowed }),
    ({ active, allowed }) => {
      if (!active) {
        for (const p of Array.from(saveTimers.keys())) void saveFile(p);
        return;
      }
      if (!allowed) return;
      if (untrack(runtimeCtx)?.state === "ready" || untrack(booting)) return;
      startBoot();
    },
  );

  const syncOpenTabForFileEvent = (ev: SourceChange) => {
    if (ev.kind === "resync") {
      for (const tab of untrack(tabs)) {
        if (tab.kind === "file" && !tab.dirty && !tab.saving && !tab.binary)
          void reloadFile(tab.path, true);
      }
      return;
    }
    if (!ev.path) return;
    const open = untrack(tabs).find((tab) => tab.kind === "file" && tab.path === ev.path);
    if (!open) return;
    if ((ev.kind === "updated" || ev.kind === "added") && !open.dirty && !open.saving) {
      void reloadFile(ev.path, true);
    } else if (ev.kind === "deleted") {
      if (!open.dirty) forceCloseTab(open.id);
      else {
        setTabs((prev) =>
          prev.map((tab) =>
            tab.id === open.id
              ? {
                  ...tab,
                  conflict: true,
                  error: "File was deleted on disk. Save to recreate or close tab.",
                }
              : tab,
          ),
        );
      }
    }
  };

  const handleWatchedFileEvent = (ev: SourceChange) => {
    // Suppress self-echoes from saves, explorer mutations, and search-replace writes.
    const isSelfEcho =
      ev.kind !== "resync" &&
      Boolean(ev.path && Date.now() - (recentSelfSaves.get(ev.path) ?? 0) < 3_000);
    if (isSelfEcho) return;

    if (ev.kind === "added" || ev.kind === "deleted" || ev.kind === "resync") {
      clearTimeout(sseTreeTimer);
      sseTreeTimer = setTimeout(() => {
        if (disposed) return;
        setRefreshToken((n) => n + 1);
        refreshFilesAndGit();
      }, 250);
    } else {
      scheduleGitRefresh(true);
    }
    syncOpenTabForFileEvent(ev);
  };

  // Live SSE watchers pause cleanly when IDE pane is hidden (!props.active) so closed IDE creates zero background traffic!
  createChangeEffect(
    () => {
      const attemptID = runtimeCtx()?.state === "ready" ? runtimeCtx()?.attemptID : null;
      return props.active && attemptID ? attemptID : undefined;
    },
    (attemptID) => {
      if (!attemptID) return;
      const stopFiles = c.watchFiles(handleWatchedFileEvent);
      const stopProcs = c.subscribeProcesses(attemptID, setProcesses, setProcessStatus);
      return () => {
        clearTimeout(sseTreeTimer);
        stopFiles();
        stopProcs();
      };
    },
  );

  // LSP lifecycle bound cleanly to props.monaco + active workspace attemptID
  createChangeEffect(
    () => {
      const attemptID = runtimeCtx()?.state === "ready" ? runtimeCtx()?.attemptID : null;
      const m = props.monaco;
      return attemptID && m ? { attemptID, m } : undefined;
    },
    (live) => {
      if (!live) return;
      const localLsp = createIDELspManager({
        monaco: live.m,
        client: c,
        getAttemptID: () => untrack(runtimeCtx)?.attemptID ?? null,
        onDiagnosticsChange: setDiagnostics,
        onStatusChange: setLspStatuses,
        onOpenLocation: (path, line, col) => void openFile(path, undefined, { line, column: col }),
      });
      lsp = localLsp;
      for (const tab of untrack(tabs)) {
        if (tab.kind === "file" && !tab.binary && !tab.loading) {
          const lang = detectLanguage(tab.path);
          localLsp.openDocument(
            tab.path,
            lang.monacoId,
            lang.lspId,
            getBufferContent(tab.path),
            lang.lspLanguageId,
          );
        }
      }
      return () => {
        localLsp.dispose();
        if (lsp === localLsp) lsp = undefined;
      };
    },
  );

  createChangeEffect(
    () => (isReady() ? props.navigation : undefined),
    (nav) => {
      if (!nav || nav.id === lastNavID || nav.workspaceID !== props.workspaceID) return;
      lastNavID = nav.id;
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
      if (!req || req.id === lastFocusedLogID) return;
      lastFocusedLogID = req.id;
      setConsoleOpen(true);
      setConsoleTab("services");
      if (req.process) setFocusedService(req.process);
      props.onFocusServiceLogsHandled?.(req.id);
    },
  );

  // Keep MRU list & Git Gutter hunks fresh whenever active file, HEAD, or Git modified set changes
  createChangeEffect(
    () => activeFocusedTab(),
    (tab) => {
      if (tab?.kind !== "file") return;
      setMruPaths((prev) => [tab.path, ...prev.filter((p) => p !== tab.path)].slice(0, 20));
      if (isReady() && !tab.binary && !tab.loading) void refreshGutterForPath(tab.path);
    },
  );

  createChangeEffect(
    () => gitStatus()?.head,
    () => {
      gitHeadCache.clear();
      if (isReady()) refreshVisibleGutters();
    },
  );

  createChangeEffect(
    () => gitModifiedPaths(),
    () => {
      if (isReady()) refreshVisibleGutters();
    },
  );

  const recordNavLocation = (path: string, line = 1, column = 1) => {
    const list = untrack(navHistory);
    const idx = untrack(navIndex);
    const cur = list[idx];
    if (cur && cur.path === path && Math.abs(cur.line - line) <= 1) return;
    const next = [...list.slice(0, idx + 1), { path, line, column }].slice(-50);
    setNavHistory(next);
    setNavIndex(next.length - 1);
  };

  const captureDepartureLocation = (nextPath: string) => {
    const curTab = untrack(activeFocusedTab);
    if (curTab?.kind !== "file" || curTab.path === nextPath) return;
    const pos = focusedHandle()?.getCursor();
    recordNavLocation(curTab.path, pos?.line ?? 1, pos?.column ?? 1);
  };

  const navigateHistory = (delta: -1 | 1) => {
    const list = untrack(navHistory);
    const nextIdx = untrack(navIndex) + delta;
    const target = list[nextIdx];
    if (!target) return;
    setNavIndex(nextIdx);
    void openFile(target.path, undefined, {
      line: target.line,
      column: target.column,
      skipRecord: true,
    });
  };

  function selectPaneTab(pane: "primary" | "secondary", tabId: string) {
    const nextTab = findTab(tabId);
    if (nextTab?.kind === "file") captureDepartureLocation(nextTab.path);
    if (pane === "secondary") setSecondaryTabId(tabId);
    else setPrimaryTabId(tabId);
    setFocusedPane(pane);
    if (nextTab?.kind === "file") recordNavLocation(nextTab.path, 1, 1);
  }

  const paneTabIds = (pane: "primary" | "secondary") =>
    pane === "secondary" ? secondaryTabIds() : primaryTabIds();

  const paneTabs = (pane: "primary" | "secondary") => {
    const byId = new Map(tabs().map((tab) => [tab.id, tab] as const));
    return paneTabIds(pane)
      .map((id) => byId.get(id))
      .filter((tab): tab is OpenEditorTab => Boolean(tab));
  };

  function addTabToPane(pane: "primary" | "secondary", tabId: string) {
    const setList = pane === "secondary" ? setSecondaryTabIds : setPrimaryTabIds;
    setList((prev) => (prev.includes(tabId) ? prev : [...prev, tabId]));
  }

  function toggleSplit() {
    const next = !splitOpen();
    setSplitOpen(next);
    if (next) {
      if (secondaryTabIds().length === 0) {
        const alt = primaryTabIds().find((id) => id !== primaryTabId()) ?? primaryTabId();
        if (alt) {
          setSecondaryTabIds([alt]);
          setSecondaryTabId(alt);
        }
      } else if (!secondaryTabId()) {
        setSecondaryTabId(secondaryTabIds()[0]);
      }
    } else {
      // Merge any secondary-only tabs back into primary so nothing is lost when closing split.
      const prevSecActive = secondaryTabId();
      const secOnly = secondaryTabIds().filter((id) => !primaryTabIds().includes(id));
      if (secOnly.length > 0) setPrimaryTabIds((prev) => [...prev, ...secOnly]);
      if (!primaryTabId() && (prevSecActive || secOnly[0])) {
        setPrimaryTabId(prevSecActive ?? secOnly[0]);
      }
      setSecondaryTabIds([]);
      setSecondaryTabId(undefined);
      setFocusedPane("primary");
    }
  }

  function openTabBeside(tabId: string) {
    if (!untrack(tabs).some((tab) => tab.id === tabId)) return;
    addTabToPane("secondary", tabId);
    setSplitOpen(true);
    setSecondaryTabId(tabId);
    setFocusedPane("secondary");
  }

  function selectTargetPane(
    tabId: string,
    navPath: string | undefined,
    beside?: boolean,
    line?: number,
    column?: number,
    skipRecord = false,
  ) {
    if (navPath && !skipRecord) captureDepartureLocation(navPath);
    const targetPane: "primary" | "secondary" =
      beside === true
        ? "secondary"
        : beside === false
          ? "primary"
          : untrack(splitOpen) && untrack(focusedPane) === "secondary"
            ? "secondary"
            : "primary";

    addTabToPane(targetPane, tabId);
    if (targetPane === "secondary") {
      setSplitOpen(true);
      setSecondaryTabId(tabId);
      setFocusedPane("secondary");
    } else {
      setPrimaryTabId(tabId);
      setFocusedPane("primary");
    }
    if (line) paneHandles[targetPane]?.jumpTo(tabId, line, column ?? 1);
    if (navPath && !skipRecord) recordNavLocation(navPath, line ?? 1, column ?? 1);
  }

  function upsertReadOnlyDiffTab(id: string, path: string, diff: DiffPayload) {
    setTabs((prev) => {
      const existing = prev.find((tab) => tab.id === id);
      if (existing) {
        return prev.map((tab) => (tab.id === id ? applyDiffToTab(tab, diff) : tab));
      }
      return [
        ...prev,
        applyDiffToTab(
          {
            id,
            kind: "diff",
            path,
            version: "",
            dirty: false,
            binary: false,
            loading: false,
            saving: false,
            conflict: false,
            contentRevision: 1,
          },
          diff,
        ),
      ];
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
    const prevPath = oldPath ? normalizePath(oldPath) : path;
    const showAt = (targetPath: string, ref: string) =>
      ref
        ? c
            .gitShow(targetPath, ref)
            .then((r) => r.content)
            .catch(() => "")
        : Promise.resolve("");
    const [original, modified] = await Promise.all([
      status === "A" ? Promise.resolve("") : showAt(prevPath, parentSha),
      status === "D" ? Promise.resolve("") : showAt(path, commitSha),
    ]);
    if (disposed) return;
    upsertReadOnlyDiffTab(`diff:commit:${commitSha}:${path}`, path, {
      original,
      modified,
      readOnly: true,
      label: commitSha.slice(0, 7),
    });
  }

  async function updateExistingTabMode(
    existing: OpenEditorTab,
    opts?: { openDiff?: boolean; diffScope?: DiffScope; deleted?: boolean },
  ) {
    if (opts?.openDiff) {
      const diff = await resolveDiffPayload(
        c,
        existing.path,
        opts.diffScope ?? "working",
        gitHeadCache,
        untrack(gitStatus)?.baseSha,
        opts.deleted,
      );
      if (disposed) return;
      setTabs((prev) =>
        prev.map((tab) => (tab.id === existing.id ? applyDiffToTab(tab, diff) : tab)),
      );
    } else if (existing.diffMode) {
      setTabs((prev) => prev.map((tab) => (tab.id === existing.id ? clearDiffFromTab(tab) : tab)));
    }
  }

  function commitLoadedTab(
    path: string,
    file: { content: string; version: string; binary: boolean },
    diff: DiffPayload | undefined,
  ) {
    // Guard against tab closed while readFile was in flight so buffers & LSP docs never leak.
    if (!untrack(tabs).some((tab) => tab.id === path)) return;
    contentBuffers.set(path, file.content);
    savedBuffers.set(path, file.content);
    setTabs((prev) =>
      prev.map((tab) => {
        if (tab.id !== path) return tab;
        const loaded: OpenEditorTab = {
          ...tab,
          version: file.version,
          dirty: false,
          binary: file.binary,
          loading: false,
          contentRevision: tab.contentRevision + 1,
        };
        return diff ? applyDiffToTab(loaded, diff) : loaded;
      }),
    );
    if (!file.binary) {
      const lang = detectLanguage(path);
      lsp?.openDocument(path, lang.monacoId, lang.lspId, file.content, lang.lspLanguageId);
      void refreshGutterForPath(path);
    }
  }

  async function loadAndCommitNewTab(
    path: string,
    opts?: { openDiff?: boolean; diffScope?: DiffScope },
  ) {
    contentBuffers.set(path, "");
    savedBuffers.set(path, "");
    setTabs((prev) => [
      ...prev,
      {
        id: path,
        kind: "file",
        path,
        version: "",
        dirty: false,
        binary: false,
        loading: true,
        saving: false,
        conflict: false,
        contentRevision: 0,
      },
    ]);
    try {
      const file = await c.readFile(path);
      if (disposed) return;
      const diff = opts?.openDiff
        ? await resolveDiffPayload(
            c,
            path,
            opts.diffScope ?? "working",
            gitHeadCache,
            untrack(gitStatus)?.baseSha,
          )
        : undefined;
      if (disposed) return;
      commitLoadedTab(path, file, diff);
    } catch (cause) {
      if (disposed) return;
      const msg =
        cause instanceof Error ? plainErrorMessage(cause.message) : "Could not read file.";
      setTabs((prev) =>
        prev.map((tab) => (tab.id === path ? { ...tab, loading: false, error: msg } : tab)),
      );
    }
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
      const diff = await resolveDiffPayload(
        c,
        path,
        scope,
        gitHeadCache,
        untrack(gitStatus)?.baseSha,
        true,
      );
      if (!disposed) upsertReadOnlyDiffTab(`diff:deleted:${scope}:${path}`, path, diff);
      return;
    }

    selectTargetPane(path, path, beside, opts?.line, opts?.column, opts?.skipRecord);
    const existing = untrack(tabs).find((tab) => tab.id === path);
    if (existing) return updateExistingTabMode(existing, opts);
    return loadAndCommitNewTab(path, opts);
  }

  async function reloadFile(path: string, onlyIfClean = false) {
    const revBefore = editRevisions.get(path) ?? 0;
    const prevTab = untrack(tabs).find((tab) => tab.id === path);
    try {
      const file = await c.readFile(path, undefined, onlyIfClean ? prevTab?.version : undefined);
      if (disposed || file.notModified) return;
      if (onlyIfClean) {
        const cur = untrack(tabs).find((tab) => tab.id === path);
        if (
          !cur ||
          cur.saving ||
          cur.dirty ||
          (editRevisions.get(path) ?? 0) !== revBefore ||
          (file.version && file.version === cur.version)
        ) {
          return;
        }
      }
      contentBuffers.set(path, file.content);
      savedBuffers.set(path, file.content);
      setTabs((prev) =>
        prev.map((tab) =>
          tab.id === path
            ? {
                ...tab,
                version: file.version,
                dirty: false,
                conflict: false,
                error: undefined,
                contentRevision: tab.contentRevision + 1,
              }
            : tab,
        ),
      );
      lsp?.changeDocument(path, detectLanguage(path).lspId, file.content);
      void refreshGutterForPath(path);
    } catch (cause) {
      if (!onlyIfClean && !disposed) {
        showNotice(cause instanceof Error ? cause.message : "Could not reload file.", "error");
      }
    }
  }

  function finishPendingResave(path: string) {
    if (!resavePending.delete(path) || disposed) return;
    const latest = untrack(tabs).find((item) => item.id === path);
    if (latest && !latest.saving && !latest.conflict && latest.dirty) void saveFile(path);
  }

  async function saveFile(path: string, forceOverwrite = false): Promise<boolean> {
    const tab = untrack(tabs).find((item) => item.id === path);
    if (tab?.kind !== "file" || tab.binary || tab.diffReadOnly || !canWrite()) return true;
    clearTimeout(saveTimers.get(path));
    saveTimers.delete(path);
    if (tab.saving) {
      resavePending.add(path);
      return false;
    }
    const contentToSave = contentBuffers.get(path) ?? "";
    if (!forceOverwrite && contentToSave === (savedBuffers.get(path) ?? "")) return true;

    setTabs((prev) =>
      prev.map((item) => (item.id === path ? { ...item, saving: true, error: undefined } : item)),
    );
    // Record self-save timestamp BEFORE writeFile so SSE events arriving before HTTP response are suppressed too.
    recentSelfSaves.set(path, Date.now());
    try {
      const res = await c.writeFile(path, contentToSave, forceOverwrite ? "" : tab.version);
      if (disposed) return false;
      recentSelfSaves.set(path, Date.now());
      savedBuffers.set(path, contentToSave);
      const stillDirty = (contentBuffers.get(path) ?? "") !== contentToSave;
      setTabs((prev) =>
        prev.map((item) =>
          item.id === path
            ? { ...item, version: res.version, dirty: stillDirty, saving: false, conflict: false }
            : item,
        ),
      );
      lsp?.saveDocument(path, detectLanguage(path).lspId);
      scheduleGitRefresh(true);
      void refreshGutterForPath(path);
      return !stillDirty;
    } catch (cause) {
      recentSelfSaves.delete(path);
      if (disposed) return false;
      const isConflict = cause instanceof IDERequestError && cause.status === 409;
      const msg =
        cause instanceof Error ? plainErrorMessage(cause.message) : "Could not save file.";
      setTabs((prev) =>
        prev.map((item) =>
          item.id === path ? { ...item, saving: false, conflict: isConflict, error: msg } : item,
        ),
      );
      return false;
    } finally {
      finishPendingResave(path);
    }
  }

  async function saveWithFormat(path: string, forceOverwrite = false): Promise<boolean> {
    const tab = untrack(tabs).find((item) => item.id === path);
    if (tab?.kind !== "file") return true;
    if (!forceOverwrite && prefs.formatOnSave && !tab.binary && !tab.diffReadOnly && canWrite()) {
      const handle =
        untrack(primaryTabId) === path
          ? paneHandles.primary
          : untrack(secondaryTabId) === path
            ? paneHandles.secondary
            : undefined;
      if (handle) await handle.format().catch(() => {});
    }
    return saveFile(path, forceOverwrite);
  }

  function handleContentChange(path: string, value: string) {
    editRevisions.set(path, (editRevisions.get(path) ?? 0) + 1);
    contentBuffers.set(path, value);
    const isDirty = value !== (savedBuffers.get(path) ?? "");
    const existing = untrack(tabs).find((tab) => tab.id === path);
    // Only mutate tabs() when dirty state actually transitions — zero per-keystroke Solid updates!
    if (existing && existing.dirty !== isDirty) {
      setTabs((prev) => prev.map((tab) => (tab.id === path ? { ...tab, dirty: isDirty } : tab)));
    }
    lsp?.changeDocument(path, detectLanguage(path).lspId, value);
    // Live in-memory Git gutter refresh while typing (0 network calls when HEAD is cached).
    const cachedHead = gitHeadCache.get(path);
    if (cachedHead !== undefined) {
      clearTimeout(gutterTimers.get(path));
      gutterTimers.set(
        path,
        setTimeout(() => {
          gutterTimers.delete(path);
          if (disposed) return;
          const latest = contentBuffers.get(path);
          if (latest === undefined) return;
          setGutterHunksByPath((prev) => ({
            ...prev,
            [path]: computeGitGutterHunks(cachedHead, latest),
          }));
        }, 400),
      );
    }
    clearTimeout(saveTimers.get(path));
    if (prefs.autoSave) {
      saveTimers.set(
        path,
        setTimeout(() => void saveFile(path), 900),
      );
    }
  }

  function disposeTabResources(tabId: string) {
    const target = untrack(tabs).find((tab) => tab.id === tabId);
    paneHandles.primary?.evictViewState(tabId);
    paneHandles.secondary?.evictViewState(tabId);
    if (untrack(pendingDiscardTabId) === tabId) setPendingDiscardTabId(undefined);
    if (target?.kind === "file") {
      const p = target.path;
      clearTimeout(saveTimers.get(p));
      saveTimers.delete(p);
      clearTimeout(gutterTimers.get(p));
      gutterTimers.delete(p);
      resavePending.delete(p);
      editRevisions.delete(p);
      contentBuffers.delete(p);
      savedBuffers.delete(p);
      gitHeadCache.delete(p);
      setGutterHunksByPath((prev) => {
        if (!prev[p]) return prev;
        const next = { ...prev };
        delete next[p];
        return next;
      });
      lsp?.closeDocument(p, detectLanguage(p).lspId);
      disposeWorkspaceModel(props.monaco, c.workspaceID, p);
    }
    setTabs((prev) => prev.filter((tab) => tab.id !== tabId));
  }

  function forceCloseTab(tabId: string, pane?: "primary" | "secondary") {
    if (pane === "primary" || !pane) {
      const nextPrimary = untrack(primaryTabIds).filter((id) => id !== tabId);
      setPrimaryTabIds(nextPrimary);
      if (untrack(primaryTabId) === tabId) setPrimaryTabId(nextPrimary[0]);
    }
    if (pane === "secondary" || !pane) {
      const nextSec = untrack(secondaryTabIds).filter((id) => id !== tabId);
      setSecondaryTabIds(nextSec);
      if (untrack(secondaryTabId) === tabId) setSecondaryTabId(nextSec[0]);
    }
    if (untrack(splitOpen)) {
      const pIds = untrack(primaryTabIds);
      const sIds = untrack(secondaryTabIds);
      if (pIds.length === 0 && sIds.length > 0) {
        // Promote remaining secondary tabs to primary and collapse empty split.
        setPrimaryTabIds(sIds);
        setPrimaryTabId(untrack(secondaryTabId) ?? sIds[0]);
        setSecondaryTabIds([]);
        setSecondaryTabId(undefined);
        setSplitOpen(false);
        setFocusedPane("primary");
      } else if (sIds.length === 0) {
        setSecondaryTabId(undefined);
        setSplitOpen(false);
        setFocusedPane("primary");
      }
    }
    // Dispose backing model & buffer ONLY once no pane references this tab anymore.
    const stillOpen =
      untrack(primaryTabIds).includes(tabId) || untrack(secondaryTabIds).includes(tabId);
    if (!stillOpen) disposeTabResources(tabId);
  }

  function closeTab(tabId: string, pane?: "primary" | "secondary") {
    const otherPane =
      pane === "primary" ? "secondary" : pane === "secondary" ? "primary" : undefined;
    const stillInOtherPane = Boolean(
      otherPane && untrack(() => paneTabIds(otherPane)).includes(tabId),
    );
    if (stillInOtherPane) {
      forceCloseTab(tabId, pane);
      return;
    }
    const tab = untrack(tabs).find((item) => item.id === tabId);
    if (tab && tab.kind === "file" && !tab.binary && tab.dirty && canWrite()) {
      if (prefs.autoSave) {
        // Close ONLY if save succeeds — never discard unsaved changes on 409 conflict or network error!
        void saveWithFormat(tab.path).then((saved) => {
          if (saved) forceCloseTab(tabId, pane);
        });
        return;
      }
      selectTargetPane(tabId, undefined, pane === "secondary", undefined, undefined, true);
      setPendingDiscardTabId(tabId);
      return;
    }
    forceCloseTab(tabId, pane);
  }

  function saveAndCloseTab(tabId: string, pane: "primary" | "secondary") {
    const tab = untrack(tabs).find((item) => item.id === tabId);
    if (tab?.kind !== "file") {
      forceCloseTab(tabId, pane);
      return;
    }
    void saveWithFormat(tab.path).then((saved) => {
      if (saved) forceCloseTab(tabId, pane);
    });
  }

  function closeOtherTabs(pane: "primary" | "secondary", keepTabId: string) {
    for (const id of [...untrack(() => paneTabIds(pane))]) {
      if (id !== keepTabId) closeTab(id, pane);
    }
  }

  function closeTabsToRight(pane: "primary" | "secondary", tabId: string) {
    const list = untrack(() => paneTabIds(pane));
    const idx = list.indexOf(tabId);
    if (idx < 0) return;
    for (const id of list.slice(idx + 1)) closeTab(id, pane);
  }

  function closeAllTabs(pane: "primary" | "secondary") {
    for (const id of [...untrack(() => paneTabIds(pane))]) closeTab(id, pane);
  }

  function reorderTab(pane: "primary" | "secondary", fromTabId: string, toTabId: string) {
    const setList = pane === "secondary" ? setSecondaryTabIds : setPrimaryTabIds;
    setList((prev) => {
      const fromIdx = prev.indexOf(fromTabId);
      const toIdx = prev.indexOf(toTabId);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      if (moved) next.splice(toIdx, 0, moved);
      return next;
    });
  }

  async function toggleDiff(tabId: string, scope: DiffScope = "working") {
    const tab = untrack(tabs).find((item) => item.id === tabId);
    if (tab?.kind !== "file") return;
    if (tab.diffMode) {
      setTabs((prev) => prev.map((item) => (item.id === tabId ? clearDiffFromTab(item) : item)));
      return;
    }
    const diff = await resolveDiffPayload(
      c,
      tab.path,
      scope,
      gitHeadCache,
      untrack(gitStatus)?.baseSha,
    );
    if (disposed) return;
    setTabs((prev) => prev.map((item) => (item.id === tabId ? applyDiffToTab(item, diff) : item)));
  }

  function pruneNavAndMru(matcher: (p: string) => boolean, rewriter?: (p: string) => string) {
    if (rewriter) {
      setMruPaths((prev) => prev.map((p) => (matcher(p) ? rewriter(p) : p)));
      setNavHistory((prev) =>
        prev.map((loc) => (matcher(loc.path) ? { ...loc, path: rewriter(loc.path) } : loc)),
      );
      return;
    }
    setMruPaths((prev) => prev.filter((p) => !matcher(p)));
    const nextHist = untrack(navHistory).filter((loc) => !matcher(loc.path));
    setNavHistory(nextHist);
    setNavIndex((idx) => Math.min(idx, nextHist.length - 1));
  }

  function renameOpenTabs(path: string, nextPath: string) {
    const matches = (p: string) => p === path || p.startsWith(`${path}/`);
    const rewrite = (p: string) =>
      p === path ? nextPath : p.startsWith(`${path}/`) ? `${nextPath}${p.slice(path.length)}` : p;
    for (const tab of untrack(tabs)) {
      if (tab.kind !== "file" || !matches(tab.path)) continue;
      const renamed = rewrite(tab.path);
      const content = contentBuffers.get(tab.path) ?? "";
      const saved = savedBuffers.get(tab.path) ?? "";
      contentBuffers.delete(tab.path);
      savedBuffers.delete(tab.path);
      contentBuffers.set(renamed, content);
      savedBuffers.set(renamed, saved);
      lsp?.closeDocument(tab.path, detectLanguage(tab.path).lspId);
      disposeWorkspaceModel(props.monaco, c.workspaceID, tab.path);
      paneHandles.primary?.evictViewState(tab.id);
      paneHandles.secondary?.evictViewState(tab.id);
      clearTimeout(saveTimers.get(tab.path));
      saveTimers.delete(tab.path);
      clearTimeout(gutterTimers.get(tab.path));
      gutterTimers.delete(tab.path);
      if (!tab.binary && !tab.loading) {
        const lang = detectLanguage(renamed);
        lsp?.openDocument(renamed, lang.monacoId, lang.lspId, content, lang.lspLanguageId);
      }
    }
    setTabs((prev) =>
      prev.map((tab) =>
        tab.kind === "file" && matches(tab.path)
          ? { ...tab, id: rewrite(tab.path), path: rewrite(tab.path) }
          : tab,
      ),
    );
    setPrimaryTabIds((prev) => prev.map((id) => (matches(id) ? rewrite(id) : id)));
    setSecondaryTabIds((prev) => prev.map((id) => (matches(id) ? rewrite(id) : id)));
    const pId = untrack(primaryTabId);
    if (pId && matches(pId)) setPrimaryTabId(rewrite(pId));
    const sId = untrack(secondaryTabId);
    if (sId && matches(sId)) setSecondaryTabId(rewrite(sId));
    const pend = untrack(pendingDiscardTabId);
    if (pend && matches(pend)) setPendingDiscardTabId(rewrite(pend));
    pruneNavAndMru(matches, rewrite);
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
      for (const tab of [...untrack(tabs)]) {
        if (matches(tab.path)) forceCloseTab(tab.id);
      }
      pruneNavAndMru(matches);
    } else if (kind === "rename" && nextPath) {
      renameOpenTabs(path, nextPath);
    }
  }

  function openAgentWithPrompt(prompt?: string) {
    if (prefs.agentPosition === "left") {
      patchPrefs({ sidebarOpen: true });
      setSidebarTab("agent");
    }
    if (prompt) {
      agentDraftSeq += 1;
      setAgentDraftRequest({ seq: agentDraftSeq, text: prompt });
    }
  }

  function handleAskCoding(path: string, startLine: number, endLine: number, snippet: string) {
    const loc = startLine === endLine ? `${path}:${startLine}` : `${path}:${startLine}-${endLine}`;
    const prompt = snippet.trim()
      ? `In \`${loc}\`:\n\`\`\`\n${snippet.trim()}\n\`\`\`\n`
      : `Regarding \`${path}\`: `;
    openAgentWithPrompt(prompt);
  }

  async function refreshCleanTabsAfterAgent() {
    scheduleGitRefresh(true);
    const openCleanPaths = untrack(tabs)
      .filter((tab) => !tab.dirty && !tab.binary && !tab.loading)
      .map((tab) => tab.path);
    await Promise.all(openCleanPaths.map((p) => reloadFile(p, true)));
  }

  function beginDrag(onMove: (ev: PointerEvent) => void) {
    activeDragCleanup?.();
    document.body.classList.add("select-none");
    const cleanup = () => {
      document.body.classList.remove("select-none");
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      if (activeDragCleanup === cleanup) activeDragCleanup = undefined;
    };
    activeDragCleanup = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  }

  const ideShortcutsReady = () => Boolean(props.active && isReady());
  const inXterm = () =>
    Boolean(
      document.activeElement instanceof HTMLElement && document.activeElement.closest(".xterm"),
    );
  const ideNonTerm = () => ideShortcutsReady() && !inXterm();

  const openSearchSidebar = () => {
    setSearchSeed(lastSelectionText);
    patchPrefs({ sidebarOpen: true });
    setSidebarTab("search");
    setSearchFocusNonce((n) => n + 1);
  };

  const switchRecentTab = () => {
    const next = untrack(mruPaths).find(
      (p) => p !== untrack(activeFocusedPath) && untrack(tabs).some((tab) => tab.id === p),
    );
    if (next) void openFile(next);
  };

  // Single declarative shortcut table:
  // - mod+p / mod+s stay active in xterm so pressing them never triggers Browser Print / Save Page!
  // - mod+e provides browser-safe MRU tab switching (browsers swallow ctrl+tab).
  // - no alt+1..9 which hijacks [ ] | { } on European macOS.
  const shortcutBindings: readonly (readonly [string, () => void, () => boolean])[] = [
    ["mod+p", () => openQuickOpen("files"), ideShortcutsReady],
    ["mod+shift+p", () => openQuickOpen("commands"), ideShortcutsReady],
    ["mod+shift+o", () => openQuickOpen("symbols"), ideNonTerm],
    ["ctrl+-", () => navigateHistory(-1), ideNonTerm],
    ["ctrl+shift+-", () => navigateHistory(1), ideNonTerm],
    ["mod+e", switchRecentTab, ideNonTerm],
    ["mod+=", () => patchPrefs({ fontSize: Math.min(20, prefs.fontSize + 1) }), ideNonTerm],
    ["mod+-", () => patchPrefs({ fontSize: Math.max(11, prefs.fontSize - 1) }), ideNonTerm],
    [
      "mod+s",
      () => {
        const tab = untrack(activeFocusedTab);
        if (tab?.kind === "file") void saveWithFormat(tab.path);
      },
      ideShortcutsReady,
    ],
    ["mod+shift+f", openSearchSidebar, ideNonTerm],
    [
      "mod+shift+e",
      () => {
        patchPrefs({ sidebarOpen: true });
        setSidebarTab("explorer");
      },
      ideNonTerm,
    ],
    [
      "ctrl+shift+g",
      () => {
        patchPrefs({ sidebarOpen: true });
        setSidebarTab("git");
      },
      ideNonTerm,
    ],
    [
      "mod+shift+m",
      () => {
        setConsoleOpen(true);
        setConsoleTab("problems");
      },
      ideNonTerm,
    ],
    ["mod+b", toggleSidebar, ideNonTerm],
    ["mod+shift+a", () => openAgentWithPrompt(), ideNonTerm],
    ["ctrl+`", toggleConsole, ideShortcutsReady],
    ["alt+`", toggleConsole, ideShortcutsReady],
    ["mod+\\", toggleSplit, ideNonTerm],
    [
      "alt+w",
      () => {
        const id = untrack(activeFocusedTabId);
        if (id) closeTab(id, untrack(focusedPane));
      },
      ideNonTerm,
    ],
    ["alt+z", () => patchPrefs({ wordWrap: !prefs.wordWrap }), ideNonTerm],
  ];
  for (const [keys, run, when] of shortcutBindings) {
    useShortcut(keys, run, { allowInInput: true, when });
  }

  onCleanup(() => {
    disposed = true;
    activeDragCleanup?.();
    bootAbort?.abort();
    clearTimeout(persistTimer);
    clearTimeout(sseTreeTimer);
    clearTimeout(gitRefreshTimer);
    for (const timer of saveTimers.values()) clearTimeout(timer);
    saveTimers.clear();
    for (const timer of gutterTimers.values()) clearTimeout(timer);
    gutterTimers.clear();
    disposeAllWorkspaceModels(props.monaco, c.workspaceID);
  });

  const restartLanguageServer = (lspId?: string) => {
    if (!lsp) return;
    lsp.restart(lspId);
    for (const tab of untrack(tabs)) {
      if (tab.kind !== "file" || tab.binary || tab.loading) continue;
      const lang = detectLanguage(tab.path);
      if (lang.lspId && (!lspId || lang.lspId === lspId)) {
        lsp.openDocument(
          tab.path,
          lang.monacoId,
          lang.lspId,
          getBufferContent(tab.path),
          lang.lspLanguageId,
        );
      }
    }
    showNotice(
      lspId ? `Restarted ${lspId} language server.` : "Restarted language servers.",
      "info",
    );
  };

  const activeLang = () => {
    const p = activeFocusedPath();
    return p ? detectLanguage(p) : undefined;
  };
  const errorCount = () => diagnostics().filter((d) => d.severity === "error").length;
  const warningCount = () => diagnostics().filter((d) => d.severity === "warning").length;

  const cycleIndentation = () => {
    if (prefs.insertSpaces && prefs.tabSize === 2) patchPrefs({ tabSize: 4 });
    else if (prefs.insertSpaces && prefs.tabSize === 4) patchPrefs({ insertSpaces: false });
    else patchPrefs({ insertSpaces: true, tabSize: 2 });
  };

  const ideCommands = createMemo<IDECommandAction[]>(() => [
    {
      id: "format",
      category: "Editor",
      label: t("workspace.ideFormatDocument"),
      icon: "code",
      shortcut: formatShortcut("alt+shift+f"),
      run: () => void focusedHandle()?.format(),
    },
    {
      id: "toggle-format-on-save",
      category: "Editor",
      label: `${t("workspace.ideFormatOnSave")}: ${prefs.formatOnSave ? "On" : "Off"}`,
      icon: "check",
      run: () => patchPrefs({ formatOnSave: !prefs.formatOnSave }),
    },
    {
      id: "toggle-wrap",
      category: "Editor",
      label: t("workspace.ideWordWrap"),
      icon: "divider",
      shortcut: formatShortcut("alt+z"),
      run: () => patchPrefs({ wordWrap: !prefs.wordWrap }),
    },
    {
      id: "cycle-indent",
      category: "Editor",
      label: `Indentation (${prefs.insertSpaces ? `Spaces: ${prefs.tabSize}` : `Tabs: ${prefs.tabSize}`})`,
      icon: "code",
      run: cycleIndentation,
    },
    {
      id: "font-inc",
      category: "Editor",
      label: "Zoom In (Increase Font Size)",
      icon: "plus",
      shortcut: formatShortcut("mod+="),
      run: () => patchPrefs({ fontSize: Math.min(20, prefs.fontSize + 1) }),
    },
    {
      id: "font-dec",
      category: "Editor",
      label: "Zoom Out (Decrease Font Size)",
      icon: "minus",
      shortcut: formatShortcut("mod+-"),
      run: () => patchPrefs({ fontSize: Math.max(11, prefs.fontSize - 1) }),
    },
    {
      id: "font-reset",
      category: "Editor",
      label: "Reset Font Size (13px)",
      icon: "refresh",
      run: () => patchPrefs({ fontSize: 13 }),
    },
    {
      id: "toggle-split",
      category: "View",
      label: splitOpen() ? t("workspace.ideCloseSplit") : t("workspace.ideSplitEditor"),
      icon: "columns",
      shortcut: formatShortcut("mod+\\"),
      run: toggleSplit,
    },
    {
      id: "toggle-diff",
      category: "Git",
      label: t("workspace.ideCompareWithHead"),
      icon: "git-diff",
      run: () => {
        const id = activeFocusedTabId();
        if (id) void toggleDiff(id);
      },
    },
    {
      id: "toggle-terminal",
      category: "Terminal",
      label: t("workspace.ideToggleConsole"),
      icon: "terminal",
      shortcut: formatShortcut("ctrl+`"),
      run: toggleConsole,
    },
    {
      id: "git-fetch",
      category: "Git",
      label: "Fetch from origin",
      icon: "git-branch",
      run: () => {
        if (!canWrite()) return;
        const head = untrack(gitStatus)?.head;
        void c
          .gitMutate("fetch", head ? { expectedHead: head } : {})
          .then((st) => {
            if (!disposed) setGitStatus(st);
            showNotice("Fetched from origin.", "success");
          })
          .catch((e) => showNotice(e instanceof Error ? e.message : "Fetch failed.", "error"));
      },
    },
    {
      id: "reload-file",
      category: "File",
      label: "Reload active file from disk",
      icon: "refresh",
      run: () => {
        const tab = activeFocusedTab();
        if (tab?.kind === "file") void reloadFile(tab.path, false);
      },
    },
    {
      id: "restart-lsp",
      category: "LSP",
      label: "Restart language servers",
      icon: "refresh",
      run: () => restartLanguageServer(activeLang()?.lspId),
    },
    ...(props.onOpenLocalIDE
      ? [
          {
            id: "open-local-ide",
            category: "Remote",
            label: t("workspace.localAgentTitle"),
            icon: "monitor" as const,
            run: () => props.onOpenLocalIDE?.(),
          },
        ]
      : []),
  ]);

  const renderEditorPane = (pane: "primary" | "secondary") => {
    const isPrimary = pane === "primary";
    const paneTabId = () => (isPrimary ? primaryTabId() : secondaryTabId());
    const paneTab = () => findTab(paneTabId());
    return (
      <IDEEditorPane
        monaco={props.monaco}
        client={c}
        workspaceID={c.workspaceID}
        tabs={paneTabs(pane)}
        activeTabId={paneTabId()}
        getContent={getBufferContent}
        gutterHunks={
          paneTab()?.kind === "file" ? gutterHunksByPath()[paneTab()?.path as string] : undefined
        }
        pendingDiscardTabId={pendingDiscardTabId()}
        gitModifiedPaths={gitModifiedPaths()}
        isPrimary={isPrimary}
        isSplit={splitOpen()}
        theme={resolvedTheme()}
        themeRevision={themeRevision()}
        canWrite={canWrite()}
        wordWrap={prefs.wordWrap}
        formatOnSave={prefs.formatOnSave}
        fontSize={prefs.fontSize}
        tabSize={prefs.tabSize}
        insertSpaces={prefs.insertSpaces}
        canGoBack={navIndex() > 0}
        canGoForward={navIndex() >= 0 && navIndex() < navHistory().length - 1}
        onHandle={(h) => {
          paneHandles[pane] = h;
        }}
        onSelectTab={(id) => selectPaneTab(pane, id)}
        onOpenFile={(p, beside) => void openFile(p, beside)}
        onOpenTabToSide={openTabBeside}
        onGoBack={() => navigateHistory(-1)}
        onGoForward={() => navigateHistory(1)}
        onCloseTab={(id) => closeTab(id, pane)}
        onSaveAndCloseTab={(id) => saveAndCloseTab(id, pane)}
        onConfirmDiscardClose={(id) => forceCloseTab(id, pane)}
        onCancelDiscardClose={() => setPendingDiscardTabId(undefined)}
        onCloseOtherTabs={(keepId) => closeOtherTabs(pane, keepId)}
        onCloseTabsToRight={(id) => closeTabsToRight(pane, id)}
        onCloseAllTabs={() => closeAllTabs(pane)}
        onReorderTab={(fromId, toId) => reorderTab(pane, fromId, toId)}
        onToggleSplit={toggleSplit}
        onToggleDiff={(id) => void toggleDiff(id)}
        onToggleWordWrap={() => patchPrefs({ wordWrap: !prefs.wordWrap })}
        onToggleFormatOnSave={() => patchPrefs({ formatOnSave: !prefs.formatOnSave })}
        onContentChange={handleContentChange}
        onSave={(p, force) => void saveWithFormat(p, force)}
        onReload={(p) => void reloadFile(p)}
        onCursorChange={setCursor}
        onSelectionText={(txt) => {
          lastSelectionText = txt;
        }}
        onFocusPane={() => setFocusedPane(pane)}
        onAskCoding={handleAskCoding}
        onQuickOpen={() => openQuickOpen("files")}
        onCopyPath={(p) =>
          void navigator.clipboard
            ?.writeText(p)
            .then(() => showNotice(`Copied "${p}"`))
            .catch(() => {})
        }
      />
    );
  };

  const toggleAutoSave = () => {
    const next = !prefs.autoSave;
    patchPrefs({ autoSave: next });
    if (next) {
      for (const tab of untrack(tabs))
        if (tab.kind === "file" && tab.dirty) void saveFile(tab.path);
    }
  };

  const lspStatusSuffix = (lspId: string | undefined) => {
    const st = lspId ? lspStatuses()[lspId] : undefined;
    if (st === "ready") return " · LSP";
    if (st === "connecting") return " · LSP…";
    if (st === "unavailable") return " · LSP ⚠";
    return "";
  };

  const renderStatusBarLeft = () => (
    <div class="flex min-w-0 items-center gap-1.5 overflow-hidden">
      <span class="flex flex-none items-center gap-1.5 px-1">
        <span
          class={[
            "size-1.5 rounded-full",
            runtimeCtx()?.writerState === "agent"
              ? "bg-warning"
              : canWrite()
                ? "bg-success"
                : "bg-ink-faint",
          ]}
        />
        <span class="hidden sm:inline">
          {runtimeCtx()?.writerState === "agent"
            ? "Agent editing"
            : canWrite()
              ? "Remote"
              : "Read-only"}
        </span>
      </span>
      <Show when={gitStatus()?.branch}>
        {(branch) => (
          <Button
            variant="ghost"
            size="xs"
            data-tip={t("workspace.ideSourceControl")}
            data-tip-speed="quick"
            class="h-5 min-h-0 max-w-[160px] gap-1 rounded-xs px-1.5 font-mono text-[10.5px] font-normal tabular-nums [&_svg]:size-3"
            onClick={() => {
              patchPrefs({ sidebarOpen: true });
              setSidebarTab("git");
            }}
          >
            <Icon name="git-branch" />
            <span class="truncate">{branch()}</span>
            <Show when={(gitStatus()?.ahead ?? 0) > 0}>
              <span class="text-river-deep">↑{gitStatus()?.ahead}</span>
            </Show>
            <Show when={(gitStatus()?.behind ?? 0) > 0}>
              <span class="text-warning">↓{gitStatus()?.behind}</span>
            </Show>
          </Button>
        )}
      </Show>
      <Button
        variant="ghost"
        size="xs"
        data-tip={t("workspace.ideProblems")}
        data-tip-kbd={formatShortcut("mod+shift+m")}
        data-tip-speed="quick"
        class="h-5 min-h-0 flex-none gap-1.5 rounded-xs px-1.5 font-mono text-[10.5px] font-normal tabular-nums [&_svg]:size-3"
        onClick={() => {
          setConsoleOpen(true);
          setConsoleTab("problems");
        }}
      >
        <span class={["inline-flex items-center gap-0.5", errorCount() > 0 ? "text-danger" : ""]}>
          <Icon name="x-circle" />
          <span>{errorCount()}</span>
        </span>
        <span
          class={["inline-flex items-center gap-0.5", warningCount() > 0 ? "text-warning" : ""]}
        >
          <Icon name="warning" />
          <span>{warningCount()}</span>
        </span>
      </Button>
    </div>
  );

  const renderStatusBar = () => (
    <footer class="flex h-6 flex-none items-center justify-between gap-2 overflow-hidden border-t border-line-subtle bg-subpane px-2 font-mono text-[10.5px] text-ink-muted">
      {renderStatusBarLeft()}
      <div class="flex min-w-0 flex-none items-center gap-1 tabular-nums">
        <Show when={activeFocusedPath()}>
          <Button
            variant="ghost"
            size="xs"
            data-tip="Go to line"
            data-tip-speed="quick"
            class="h-5 min-h-0 rounded-xs px-1.5 font-mono text-[10.5px] font-normal"
            onClick={() => focusedHandle()?.goToLine()}
          >
            Ln {cursor().line}, Col {cursor().column}
          </Button>
        </Show>
        <Button
          variant="ghost"
          size="xs"
          data-tip="Cycle indentation"
          data-tip-speed="quick"
          class="hidden h-5 min-h-0 rounded-xs px-1.5 font-mono text-[10.5px] font-normal md:inline-flex"
          onClick={cycleIndentation}
        >
          {prefs.insertSpaces ? `Spaces: ${prefs.tabSize}` : `Tabs: ${prefs.tabSize}`}
        </Button>
        <Show when={canWrite()}>
          <Button
            variant="ghost"
            size="xs"
            data-tip={prefs.autoSave ? t("workspace.ideAutoSaveOn") : t("workspace.ideAutoSaveOff")}
            data-tip-speed="quick"
            class={`hidden h-5 min-h-0 rounded-xs px-1.5 font-mono text-[10.5px] font-normal sm:inline-flex ${prefs.autoSave ? "" : "text-warning"}`}
            onClick={toggleAutoSave}
          >
            {prefs.autoSave ? t("workspace.ideAutoSaveOn") : t("workspace.ideAutoSaveOff")}
          </Button>
        </Show>
        <Show when={activeLang()}>
          {(lang) => {
            const isUnavailable = () =>
              Boolean(lang().lspId && lspStatuses()[lang().lspId as string] === "unavailable");
            return (
              <Button
                variant="ghost"
                size="xs"
                data-tip={
                  lang().lspId
                    ? isUnavailable()
                      ? "Language server unavailable — click to restart"
                      : "Click to restart language server"
                    : baseName(activeFocusedPath() ?? "")
                }
                data-tip-speed="quick"
                class={`hidden h-5 min-h-0 rounded-xs px-1.5 font-mono text-[10.5px] font-normal sm:inline-flex ${isUnavailable() ? "text-warning" : ""}`}
                onClick={() => {
                  if (lang().lspId) restartLanguageServer(lang().lspId);
                }}
              >
                {lang().label}
                {lspStatusSuffix(lang().lspId)}
              </Button>
            );
          }}
        </Show>
        <Button
          variant="ghost"
          size="xs"
          data-tip={
            failedProcessCount() > 0
              ? `${failedProcessCount()} service(s) failed — view logs`
              : t("workspace.ideServices")
          }
          data-tip-speed="quick"
          class={`h-5 min-h-0 gap-1 rounded-xs px-1.5 font-mono text-[10.5px] font-normal ${failedProcessCount() > 0 ? "text-danger" : ""}`}
          onClick={() => {
            setConsoleOpen(true);
            setConsoleTab("services");
          }}
        >
          <Show when={failedProcessCount() > 0}>
            <span class="size-1.5 rounded-full bg-danger" aria-hidden="true" />
          </Show>
          <span>
            {t("workspace.ideServices")} ({processes().filter((p) => p.state === "running").length}/
            {processes().length})
          </span>
        </Button>
      </div>
    </footer>
  );

  const bootSubtext = () => {
    const st = runtimeCtx()?.state;
    if (st === "starting") return "Starting remote workspace container…";
    if (st === "reconnecting") return "Reconnecting to remote runtime…";
    return booting() ? "Connecting to remote workspace…" : undefined;
  };

  return (
    <Show
      when={isReady()}
      fallback={
        <div class="flex min-h-0 flex-1 overflow-hidden">
          <Show when={props.allowed}>
            <aside
              hidden={!prefs.sidebarOpen}
              class="flex min-h-0 flex-none flex-col overflow-hidden border-e border-line-subtle bg-subpane [&[hidden]]:hidden"
              style={{ width: `${prefs.sidebarWidth}px` }}
            >
              <nav
                aria-label="IDE views"
                class="grid h-9 flex-none grid-cols-4 items-center gap-0.5 border-b border-line-subtle px-1.5"
              >
                {(
                  [
                    ["explorer", "folder", t("workspace.ideExplorer")],
                    ["search", "search", t("workspace.ideSearch")],
                    ["git", "git-branch", t("workspace.ideSourceControl")],
                    ["agent", "agent", t("workspace.ideTabAgent")],
                  ] as const
                ).map(([id, icon, label]) => (
                  <button
                    type="button"
                    aria-label={label}
                    aria-pressed={sidebarTab() === id ? "true" : "false"}
                    data-tip={label}
                    disabled={id !== "agent"}
                    class={`inline-flex h-7 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent text-ink-muted transition-colors hover:not-disabled:bg-row-hover hover:not-disabled:text-ink disabled:opacity-35 [&_svg]:size-4 ${sidebarTab() === id ? "bg-accent text-river-deep" : ""}`}
                    onClick={() => setSidebarTab(id)}
                  >
                    <Icon name={icon} />
                  </button>
                ))}
              </nav>
              <div
                class="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
                hidden={sidebarTab() !== "agent"}
              >
                <IDEAgentSidebar
                  projectID={() => props.projectID}
                  workspaceID={() => props.workspaceID}
                  canDevelop={() => props.allowed}
                  active={() => props.active && prefs.sidebarOpen && sidebarTab() === "agent"}
                  draftRequest={agentDraftRequest}
                  onOpenTicket={props.onOpenTicket}
                  onWakeWorkspace={props.onRetrySelection}
                />
              </div>
            </aside>
          </Show>
          <div class="flex min-h-0 min-w-0 flex-1 flex-col">
            <EmptyIDEState
              message={
                booting()
                  ? t("workspace.ideOpeningYourWorkspace")
                  : t("workspace.idePreparingEditor")
              }
              subtext={bootSubtext()}
              loading={
                booting() ||
                runtimeCtx()?.state === "starting" ||
                runtimeCtx()?.state === "reconnecting"
              }
              error={effectiveError()}
              onConfigureRuntime={props.onConfigureRuntime}
              onRetry={startBoot}
            />
          </div>
        </div>
      }
    >
      <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <div class="flex min-h-0 flex-1 overflow-hidden">
          {/* Persistent Resizable Sidebar (3-tab segmented header replaces 40px vertical Activity Rail) */}
          <aside
            hidden={!prefs.sidebarOpen}
            class="flex min-h-0 flex-none flex-col overflow-hidden border-e border-line-subtle bg-subpane [&[hidden]]:hidden"
            style={{ width: `${prefs.sidebarWidth}px` }}
          >
            <nav
              aria-label="IDE views"
              class={`grid h-9 flex-none items-center gap-0.5 border-b border-line-subtle px-1.5 ${
                prefs.agentPosition === "left" ? "grid-cols-4" : "grid-cols-3"
              }`}
            >
              {(
                [
                  ["explorer", "folder", t("workspace.ideExplorer"), formatShortcut("mod+shift+e")],
                  ["search", "search", t("workspace.ideSearch"), formatShortcut("mod+shift+f")],
                  [
                    "git",
                    "git-branch",
                    t("workspace.ideSourceControl"),
                    formatShortcut("ctrl+shift+g"),
                  ],
                  ...(prefs.agentPosition === "left"
                    ? ([
                        [
                          "agent",
                          "agent",
                          t("workspace.ideTabAgent"),
                          formatShortcut("mod+shift+a"),
                        ],
                      ] as const)
                    : []),
                ] as const
              ).map(([id, icon, label, kbd]) => (
                <Button
                  variant="ghost"
                  size="xs"
                  aria-label={label}
                  data-tip={label}
                  data-tip-kbd={kbd}
                  data-tip-speed="quick"
                  aria-pressed={sidebarTab() === id ? "true" : "false"}
                  class={`relative h-6 min-h-0 justify-center gap-1 rounded-sm px-1.5 text-[11px] font-medium [&_svg]:size-3.5 ${sidebarTab() === id ? "bg-accent text-river-deep" : "text-ink-muted"}`}
                  onClick={() => {
                    if (id === "search") openSearchSidebar();
                    else setSidebarTab(id);
                  }}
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
            <div
              class="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
              hidden={sidebarTab() !== "explorer"}
            >
              <IDEExplorer
                client={c}
                activePath={activeFocusedPath()}
                canWrite={canWrite()}
                gitStatus={gitStatus()}
                refreshToken={refreshToken()}
                onOpenFile={(p, beside) => void openFile(p, beside)}
                onFileMutated={handleFileMutated}
                onNotice={showNotice}
              />
            </div>
            <div
              class="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
              hidden={sidebarTab() !== "search"}
            >
              <IDESearchSidebar
                client={c}
                canWrite={canWrite()}
                dirtyPaths={dirtyPaths()}
                focusNonce={searchFocusNonce()}
                seedQuery={searchSeed()}
                onJump={(p, line, col) => void openFile(p, undefined, { line, column: col })}
                onFilesReplaced={(paths) => {
                  markSelfMutation(paths);
                  refreshFilesAndGit();
                  for (const p of paths) {
                    if (untrack(tabs).some((tab) => tab.id === p)) void reloadFile(p, true);
                  }
                }}
                onNotice={showNotice}
              />
            </div>
            <div
              class="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
              hidden={sidebarTab() !== "git"}
            >
              <IDEGitSidebar
                client={c}
                status={gitStatus()}
                canWrite={canWrite()}
                unsavedCount={dirtyPaths().size}
                onStatusChange={(next, fast) =>
                  setGitStatus((prev) => (fast ? mergeFastGitStatus(prev, next) : next))
                }
                onOpenDiff={(p, scope, deleted) =>
                  void openFile(p, undefined, {
                    openDiff: true,
                    diffScope: scope,
                    ...(deleted ? { deleted } : {}),
                  })
                }
                onOpenCommitFileDiff={(p, parentSha, commitSha, st, oldPath) =>
                  void openCommitFileDiff(p, parentSha, commitSha, st, oldPath)
                }
                onOpenFile={(p) => void openFile(p, undefined)}
                onNotice={showNotice}
              />
            </div>
            <Show when={prefs.agentPosition === "left"}>
              <div
                class="flex min-h-0 flex-1 flex-col [&[hidden]]:hidden"
                hidden={sidebarTab() !== "agent"}
              >
                <IDEAgentSidebar
                  projectID={() => props.projectID}
                  workspaceID={() => props.workspaceID}
                  canDevelop={() => props.allowed}
                  active={() => props.active && prefs.sidebarOpen && sidebarTab() === "agent"}
                  activeFile={activeFocusedPath}
                  workspaceFiles={allFiles}
                  dockPosition={() => prefs.agentPosition}
                  onToggleDockPosition={() => {
                    patchPrefs({ agentPosition: "right" });
                    if (sidebarTab() === "agent") setSidebarTab("explorer");
                  }}
                  draftRequest={agentDraftRequest}
                  onOpenFile={(path, line, opts) => {
                    void openFile(path, false, {
                      ...(line !== undefined ? { line } : {}),
                      ...(opts?.openDiff ? { openDiff: true } : {}),
                    });
                  }}
                  onOpenTicket={props.onOpenTicket}
                  onWakeWorkspace={props.onRetrySelection}
                  onAgentTurnComplete={() => void refreshCleanTabsAfterAgent()}
                />
              </div>
            </Show>
          </aside>
          <ResizeHandle
            orientation="vertical"
            label="Resize sidebar"
            hidden={!prefs.sidebarOpen}
            onPointerDown={(e) => {
              e.preventDefault();
              const startX = e.clientX;
              const startW = prefs.sidebarWidth;
              beginDrag((ev) =>
                patchPrefs({
                  sidebarWidth: Math.min(440, Math.max(180, startW + (ev.clientX - startX))),
                }),
              );
            }}
            onDblClick={() => patchPrefs({ sidebarWidth: DEFAULT_PREFS.sidebarWidth })}
            onStep={(d) =>
              patchPrefs({
                sidebarWidth: Math.min(440, Math.max(180, prefs.sidebarWidth + d * 20)),
              })
            }
          />

          {/* Center Column: Agent-Lock Banner + Editor Stage + Bottom Console */}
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
              hidden={consoleOpen() && consoleMaximized()}
            >
              <div
                class="flex min-h-0 min-w-0 flex-col overflow-hidden"
                style={{ flex: splitOpen() ? `0 0 ${splitRatio()}%` : "1 1 0%" }}
              >
                {renderEditorPane("primary")}
              </div>
              <Show when={splitOpen()}>
                <ResizeHandle
                  orientation="vertical"
                  label="Resize split editor"
                  tinted
                  onPointerDown={(e) => {
                    e.preventDefault();
                    const rect = editorStageEl?.getBoundingClientRect();
                    if (!rect || rect.width <= 0) return;
                    beginDrag((ev) => {
                      const pct = ((ev.clientX - rect.left) / rect.width) * 100;
                      setSplitRatio(Math.min(75, Math.max(25, Math.round(pct * 10) / 10)));
                    });
                  }}
                  onDblClick={() => setSplitRatio(50)}
                />
                <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                  {renderEditorPane("secondary")}
                </div>
              </Show>
            </div>

            {/* Resizable Bottom Console Drawer (100% flex-1 when maximized) */}
            <ResizeHandle
              orientation="horizontal"
              label="Resize console"
              hidden={!consoleOpen() || consoleMaximized()}
              onPointerDown={(e) => {
                e.preventDefault();
                setConsoleMaximized(false);
                const startY = e.clientY;
                const startH = prefs.consoleHeight;
                beginDrag((ev) =>
                  patchPrefs({
                    consoleHeight: Math.min(540, Math.max(140, startH - (ev.clientY - startY))),
                  }),
                );
              }}
              onDblClick={() => {
                setConsoleMaximized(false);
                patchPrefs({ consoleHeight: DEFAULT_PREFS.consoleHeight });
              }}
              onStep={(d) => {
                setConsoleMaximized(false);
                patchPrefs({
                  consoleHeight: Math.min(540, Math.max(140, prefs.consoleHeight + d * 20)),
                });
              }}
            />
            <div
              class={[
                "overflow-hidden [&[hidden]]:hidden",
                consoleMaximized() ? "min-h-0 flex-1" : "flex-none",
              ]}
              hidden={!consoleOpen()}
              style={consoleMaximized() ? undefined : { height: `${prefs.consoleHeight}px` }}
            >
              <IDEConsoleDrawer
                open={consoleOpen()}
                maximized={consoleMaximized()}
                client={c}
                attemptID={runtimeCtx()?.attemptID ?? null}
                canWrite={canWrite()}
                theme={resolvedTheme()}
                themeRevision={themeRevision()}
                activeTab={consoleTab()}
                focusProcess={focusedService()}
                packageScripts={packageScripts()}
                scriptRunner={scriptRunner()}
                onTabChange={setConsoleTab}
                onToggleMaximize={() => setConsoleMaximized((v) => !v)}
                diagnostics={diagnostics()}
                processes={processes()}
                processStatus={processStatus()}
                onJumpDiagnostic={(p, line, col) =>
                  void openFile(p, undefined, { line, column: col })
                }
                onFixDiagnostic={(diag) =>
                  openAgentWithPrompt(
                    `Fix this ${diag.severity} in \`${diag.path}:${diag.line}:${diag.column}\`:\n${diag.message}`,
                  )
                }
                onFixProcessLogs={(name, logs) =>
                  openAgentWithPrompt(
                    `Investigate these logs from service \`${name}\`:\n\`\`\`\n${logs}\n\`\`\``,
                  )
                }
                onOpenPreview={(process, label) => {
                  const attemptID = runtimeCtx()?.attemptID;
                  if (attemptID) {
                    props.onDevelopmentPreview({
                      type: "kabiro:open-development-preview",
                      attemptID,
                      workspaceID: c.workspaceID,
                      process,
                      label,
                    });
                  }
                }}
                onClose={() => setConsoleOpen(false)}
                onNotice={showNotice}
              />
            </div>
          </div>

          {/* Optional Right-Hand Coding Agent Column (Cursor / VS Code Secondary Side Bar) */}
          <Show when={prefs.agentPosition === "right" && props.allowed}>
            <ResizeHandle
              orientation="vertical"
              label="Resize agent sidebar"
              onPointerDown={(e) => {
                e.preventDefault();
                const startX = e.clientX;
                const startW = prefs.agentWidth;
                beginDrag((ev) =>
                  patchPrefs({
                    agentWidth: Math.min(540, Math.max(260, startW - (ev.clientX - startX))),
                  }),
                );
              }}
              onDblClick={() => patchPrefs({ agentWidth: DEFAULT_PREFS.agentWidth })}
              onStep={(d) =>
                patchPrefs({
                  agentWidth: Math.min(540, Math.max(260, prefs.agentWidth - d * 20)),
                })
              }
            />
            <aside
              class="flex min-h-0 flex-none flex-col overflow-hidden border-s border-line-subtle bg-subpane"
              style={{ width: `${prefs.agentWidth}px` }}
            >
              <IDEAgentSidebar
                projectID={() => props.projectID}
                workspaceID={() => props.workspaceID}
                canDevelop={() => props.allowed}
                active={() => props.active && prefs.agentPosition === "right"}
                activeFile={activeFocusedPath}
                workspaceFiles={allFiles}
                dockPosition={() => prefs.agentPosition}
                onToggleDockPosition={() => {
                  patchPrefs({ agentPosition: "left", sidebarOpen: true });
                  setSidebarTab("agent");
                }}
                draftRequest={agentDraftRequest}
                onOpenFile={(path, line, opts) => {
                  void openFile(path, false, {
                    ...(line !== undefined ? { line } : {}),
                    ...(opts?.openDiff ? { openDiff: true } : {}),
                  });
                }}
                onOpenTicket={props.onOpenTicket}
                onWakeWorkspace={props.onRetrySelection}
                onAgentTurnComplete={() => void refreshCleanTabsAfterAgent()}
              />
            </aside>
          </Show>
        </div>

        {renderStatusBar()}

        <IDEQuickOpen
          open={quickOpenVisible()}
          initialMode={quickOpenMode()}
          files={allFiles()}
          recentFiles={
            mruPaths().length > 0
              ? mruPaths()
              : tabs()
                  .filter((tab) => tab.kind === "file")
                  .map((tab) => tab.path)
          }
          activeFile={activeFocusedPath()}
          truncated={filesTruncated()}
          commands={ideCommands()}
          loadSymbols={async () => {
            const tab = untrack(activeFocusedTab);
            if (tab?.kind !== "file" || !lsp) return [];
            return lsp.getDocumentSymbols(tab.path, detectLanguage(tab.path).lspId);
          }}
          onSelectFile={(p, beside, line) =>
            void openFile(p, beside, line ? { line, column: 1 } : undefined)
          }
          onJumpSymbol={(line, column) => {
            const tab = untrack(activeFocusedTab);
            if (tab?.kind === "file") void openFile(tab.path, undefined, { line, column });
          }}
          onClose={() => setQuickOpenVisible(false)}
        />
      </div>
    </Show>
  );
}
