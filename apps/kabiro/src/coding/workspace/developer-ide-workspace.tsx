import type * as MonacoNS from "monaco-editor";
import { createMemo, createSignal, onCleanup, Show, untrack } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { resolvedTheme } from "../../app/ui/theme";
import { rpc } from "../../platform/rpc/client";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import {
  baseName,
  createWorkspaceIDEClient,
  IDERequestError,
  normalizePath,
  type RuntimeProcess,
  type WorkspaceGitStatus,
  type WorkspaceIDEClient,
  type WorkspaceRuntimeContext,
} from "../ide/ide-client";
import { type ConsoleTab, IDEConsoleDrawer } from "../ide/ide-console";
import {
  disposeAllWorkspaceModels,
  disposeWorkspaceModel,
  type EditorCursor,
  IDEEditorPane,
  type OpenEditorTab,
} from "../ide/ide-editor";
import { IDEExplorer } from "../ide/ide-explorer";
import { detectLanguage, extractFallbackSymbols } from "../ide/ide-languages";
import {
  createIDELspManager,
  type IDEDiagnostic,
  type IDELspManager,
  type IDESymbol,
} from "../ide/ide-lsp";
import { loadMonaco } from "../ide/ide-monaco";
import { IDEQuickOpen } from "../ide/ide-quick-open";
import { IDEGitSidebar, IDEOutlineSidebar, IDESearchSidebar } from "../ide/ide-sidebars";
import type { ActivityNavigationRequest, DevelopmentPreviewMessage } from "./ide-messages";

type SidebarTab = "explorer" | "search" | "git" | "outline";

export function DeveloperIDEWorkspace(props: {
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
  onConfigureRuntime?: (() => void) | undefined;
  onAskCoding?: ((prompt: string) => void) | undefined;
}) {
  const [monacoMod, setMonacoMod] = createSignal<typeof MonacoNS | undefined>(undefined);
  const [runtimeCtx, setRuntimeCtx] = createSignal<WorkspaceRuntimeContext | undefined>(undefined);
  const [bootError, setBootError] = createSignal("");
  const [booting, setBooting] = createSignal(false);
  const [sidebarOpen, setSidebarOpen] = createSignal(true);
  const [sidebarTab, setSidebarTab] = createSignal<SidebarTab>("explorer");
  const [sidebarWidth, setSidebarWidth] = createSignal(240);
  const [consoleOpen, setConsoleOpen] = createSignal(false);
  const [consoleTab, setConsoleTab] = createSignal<ConsoleTab>("terminal");
  const [consoleHeight, setConsoleHeight] = createSignal(220);
  const [focusedService, setFocusedService] = createSignal<string | undefined>(undefined);
  const [quickOpenVisible, setQuickOpenVisible] = createSignal(false);
  const [tabs, setTabs] = createSignal<OpenEditorTab[]>([]);
  const [primaryPath, setPrimaryPath] = createSignal<string | undefined>(undefined);
  const [secondaryPath, setSecondaryPath] = createSignal<string | undefined>(undefined);
  const [splitOpen, setSplitOpen] = createSignal(false);
  const [cursor, setCursor] = createSignal<EditorCursor>({ line: 1, column: 1 });
  const [jumpTarget, setJumpTarget] = createSignal<
    | { path: string; line: number; column: number; nonce: number; pane: "primary" | "secondary" }
    | undefined
  >(undefined);
  const [allFiles, setAllFiles] = createSignal<string[]>([]);
  const [gitStatus, setGitStatus] = createSignal<WorkspaceGitStatus | undefined>(undefined);
  const [processes, setProcesses] = createSignal<RuntimeProcess[]>([]);
  const [processStatus, setProcessStatus] = createSignal<string | null>(null);
  const [diagnostics, setDiagnostics] = createSignal<IDEDiagnostic[]>([]);
  const [lspStatuses, setLspStatuses] = createSignal<
    Record<string, "connecting" | "ready" | "unavailable">
  >({});
  const [symbols, setSymbols] = createSignal<IDESymbol[]>([]);
  const [refreshToken, setRefreshToken] = createSignal(0);
  const [notice, setNotice] = createSignal("");

  let lsp: IDELspManager | undefined;
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let sseRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let bootAbort: AbortController | undefined;
  let activeDragCleanup: (() => void) | undefined;
  let jumpNonce = 0;
  let lastNavID: string | undefined;
  let lastFocusedLogID: string | undefined;
  const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const resavePending = new Set<string>();
  const editRevisions = new Map<string, number>();
  const preparedProjects = new Set<string>();

  const showNotice = (msg: string) => {
    setNotice(plainErrorMessage(msg));
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => setNotice(""), 4_500);
  };

  const client = createMemo<WorkspaceIDEClient | undefined>(() =>
    props.allowed && props.workspaceID ? createWorkspaceIDEClient(props.workspaceID) : undefined,
  );
  const canWrite = () => runtimeCtx()?.canWrite !== false && runtimeCtx()?.state === "ready";
  const effectiveError = () =>
    plainErrorMessage(bootError() || props.preparationFailure || runtimeCtx()?.failure || "");
  const isReady = () => Boolean(client() && runtimeCtx()?.state === "ready" && !bootError());

  // Prepare personal workspace selection if none selected yet
  createChangeEffect(
    () =>
      props.active && props.allowed && !props.preparingSelection && !props.workspaceID
        ? props.projectID
        : undefined,
    (pid) => {
      if (!pid || preparedProjects.has(pid)) return;
      preparedProjects.add(pid);
      void rpc
        .ensurePersonalSource(pid, AbortSignal.timeout(15_000))
        .catch(() => preparedProjects.delete(pid));
    },
  );

  // Lazy-load Monaco only once workspace compute is ready (avoids loading 1 MB editor on unconfigured workspaces)
  createChangeEffect(
    () => Boolean(props.active && props.allowed && isReady()),
    (shouldLoad) => {
      if (!shouldLoad || untrack(monacoMod)) return;
      void loadMonaco()
        .then((m) => setMonacoMod(m))
        .catch((cause) =>
          setBootError(cause instanceof Error ? cause.message : "Could not load code editor."),
        );
    },
  );

  const refreshFilesAndGit = (c: WorkspaceIDEClient) => {
    void c
      .listAllFiles()
      .then((res) => setAllFiles(res.files))
      .catch(() => {});
    void c
      .gitStatus(false)
      .then((st) => setGitStatus(st))
      .catch(() => {});
  };

  async function awaitReadyRuntime(c: WorkspaceIDEClient, signal: AbortSignal) {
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
      await new Promise((r) => setTimeout(r, 1_000));
      ctx = await c.getRuntime(signal);
    }
    if (!signal.aborted && ctx.state !== "ready")
      throw new Error(ctx.failure || "Workspace could not start. Click Retry.");
    return ctx;
  }

  function startBoot(c: WorkspaceIDEClient) {
    bootAbort?.abort();
    const ctrl = new AbortController();
    bootAbort = ctrl;
    void bootWorkspace(c, ctrl.signal);
  }

  async function bootWorkspace(c: WorkspaceIDEClient, signal: AbortSignal) {
    setBooting(true);
    setBootError("");
    try {
      const ctx = await awaitReadyRuntime(c, signal);
      if (signal.aborted) return;
      setRuntimeCtx(ctx);
      refreshFilesAndGit(c);
      setRefreshToken((n) => n + 1);
      if (untrack(tabs).length > 0) return;
      const listed = await c.list("").catch(() => []);
      const landing =
        listed.find((e) => e.kind === "file" && /^readme\.md$/i.test(e.name)) ??
        listed.find((e) => e.kind === "file" && e.name === "package.json") ??
        listed.find((e) => e.kind === "file");
      if (landing && !signal.aborted) void openFile(landing.name);
    } catch (cause) {
      if (!signal.aborted) {
        setBootError(
          cause instanceof Error ? plainErrorMessage(cause.message) : "Workspace is unavailable.",
        );
      }
    } finally {
      if (!signal.aborted) setBooting(false);
    }
  }

  // Reset editor buffers & models ONLY when the workspace identity itself changes (never on pane hide/show)
  createChangeEffect(
    () => client()?.workspaceID,
    (wsID) => {
      bootAbort?.abort();
      bootAbort = undefined;
      for (const timer of saveTimers.values()) clearTimeout(timer);
      saveTimers.clear();
      resavePending.clear();
      editRevisions.clear();
      setTabs([]);
      setPrimaryPath(undefined);
      setSecondaryPath(undefined);
      setSplitOpen(false);
      setGitStatus(undefined);
      setProcesses([]);
      setDiagnostics([]);
      setSymbols([]);
      setRuntimeCtx(undefined);
      setBootError("");
      setBooting(false);
      return () => {
        bootAbort?.abort();
        if (wsID) disposeAllWorkspaceModels(untrack(monacoMod), wsID);
      };
    },
  );

  // Boot lazily on first activation of a workspace; flush pending saves when hiding IDE pane
  createChangeEffect(
    () => ({ active: props.active, allowed: props.allowed, c: client() }),
    ({ active, allowed, c }) => {
      if (!active) {
        for (const p of Array.from(saveTimers.keys())) void saveFile(p);
        return;
      }
      if (!allowed || !c) return;
      if (untrack(runtimeCtx)?.state === "ready" || untrack(booting)) return;
      startBoot(c);
    },
  );

  // Live SSE watchers & LSP manager once workspace is ready
  createChangeEffect(
    () => {
      const c = client();
      const attemptID = runtimeCtx()?.state === "ready" ? runtimeCtx()?.attemptID : null;
      const m = monacoMod();
      return c && attemptID ? { c, attemptID, m } : undefined;
    },
    (live) => {
      if (!live) return;
      const { c, attemptID, m } = live;
      const stopFiles = c.watchFiles((ev) => {
        clearTimeout(sseRefreshTimer);
        sseRefreshTimer = setTimeout(() => {
          setRefreshToken((n) => n + 1);
          refreshFilesAndGit(c);
        }, 250);
        if (ev.kind === "updated" && ev.path) {
          const open = untrack(tabs).find((t) => t.path === ev.path);
          if (open && open.content === open.savedContent && !open.saving) {
            void reloadFile(ev.path, true);
          }
        }
      });
      const stopProcs = c.subscribeProcesses(attemptID, setProcesses, setProcessStatus);

      let localLsp: IDELspManager | undefined;
      if (m) {
        localLsp = createIDELspManager({
          monaco: m,
          client: c,
          getAttemptID: () => untrack(runtimeCtx)?.attemptID ?? null,
          onDiagnosticsChange: setDiagnostics,
          onStatusChange: setLspStatuses,
          onOpenLocation: (path, line, col) => void openFile(path, false, { line, column: col }),
        });
        lsp = localLsp;
        for (const tab of untrack(tabs)) {
          if (!tab.binary && !tab.loading) {
            const lang = detectLanguage(tab.path);
            localLsp.openDocument(tab.path, lang.monacoId, lang.lspId, tab.content);
          }
        }
      }

      return () => {
        clearTimeout(sseRefreshTimer);
        stopFiles();
        stopProcs();
        localLsp?.dispose();
        if (lsp === localLsp) lsp = undefined;
      };
    },
  );

  // Refresh Outline symbols when active file changes (debounced so typing never floods LSP)
  createChangeEffect(
    () => {
      const p = primaryPath();
      const tab = tabs().find((t) => t.path === p);
      return tab && !tab.loading && !tab.binary
        ? { path: tab.path, content: tab.content }
        : undefined;
    },
    (active) => {
      if (!active) {
        setSymbols([]);
        return;
      }
      if (props.workspaceID) props.onActiveFile?.(props.workspaceID, active.path);
      const fallback: IDESymbol[] = extractFallbackSymbols(active.content).map((s) => ({
        name: s.name,
        kind: s.kind,
        line: s.line,
      }));
      setSymbols(fallback);
      const lang = detectLanguage(active.path);
      if (!lang.lspId || !lsp) return;
      const timer = setTimeout(() => {
        if (!lsp || untrack(primaryPath) !== active.path) return;
        void lsp.getDocumentSymbols(active.path, lang.lspId).then((res) => {
          if (res.length > 0 && untrack(primaryPath) === active.path) setSymbols(res);
        });
      }, 400);
      return () => clearTimeout(timer);
    },
  );

  // Handle external Agent Activity Follow navigation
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

  // Handle external Focus Service Logs request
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

  async function resolveDiffOriginal(
    c: WorkspaceIDEClient,
    path: string,
    scope: "staged" | "unstaged" | "working" = "working",
  ) {
    if (scope === "unstaged") {
      return c
        .gitShow(path, ":0")
        .then((r) => r.content)
        .catch(() =>
          c
            .gitShow(path, "HEAD")
            .then((r) => r.content)
            .catch(() => ""),
        );
    }
    return c
      .gitShow(path, "HEAD")
      .then((r) => r.content)
      .catch(() => "");
  }

  async function openFile(
    rawPath: string,
    beside = false,
    opts?: {
      line?: number;
      column?: number;
      openDiff?: boolean;
      diffScope?: "staged" | "unstaged" | "working";
    },
  ) {
    const c = untrack(client);
    if (!c) return;
    const path = normalizePath(rawPath);
    if (!path) return;
    if (beside) {
      setSplitOpen(true);
      setSecondaryPath(path);
    } else {
      setPrimaryPath(path);
    }
    if (opts?.line) {
      setJumpTarget({
        path,
        line: opts.line,
        column: opts.column ?? 1,
        nonce: ++jumpNonce,
        pane: beside ? "secondary" : "primary",
      });
    }
    const existing = untrack(tabs).find((t) => t.path === path);
    if (existing) {
      if (opts?.openDiff) {
        const orig = await resolveDiffOriginal(c, path, opts.diffScope);
        setTabs((prev) =>
          prev.map((t) => (t.path === path ? { ...t, diffMode: true, diffOriginal: orig } : t)),
        );
      }
      return;
    }
    setTabs((prev) => [
      ...prev,
      {
        path,
        content: "",
        savedContent: "",
        version: "",
        binary: false,
        loading: true,
        saving: false,
        conflict: false,
      },
    ]);
    try {
      const file = await c.readFile(path);
      const diffOriginal = opts?.openDiff
        ? await resolveDiffOriginal(c, path, opts.diffScope)
        : undefined;
      setTabs((prev) =>
        prev.map((t) =>
          t.path === path
            ? {
                ...t,
                content: file.content,
                savedContent: file.content,
                version: file.version,
                binary: file.binary,
                loading: false,
                ...(opts?.openDiff ? { diffMode: true, diffOriginal } : {}),
              }
            : t,
        ),
      );
      if (!file.binary) {
        const lang = detectLanguage(path);
        lsp?.openDocument(path, lang.monacoId, lang.lspId, file.content);
      }
    } catch (cause) {
      const msg =
        cause instanceof Error ? plainErrorMessage(cause.message) : "Could not read file.";
      setTabs((prev) =>
        prev.map((t) => (t.path === path ? { ...t, loading: false, error: msg } : t)),
      );
    }
  }

  async function reloadFile(path: string, onlyIfClean = false) {
    const c = untrack(client);
    if (!c) return;
    const revBefore = editRevisions.get(path) ?? 0;
    c.invalidateCache(path);
    try {
      const file = await c.readFile(path);
      if (onlyIfClean) {
        const cur = untrack(tabs).find((t) => t.path === path);
        if (
          !cur ||
          cur.saving ||
          cur.content !== cur.savedContent ||
          (editRevisions.get(path) ?? 0) !== revBefore ||
          (file.version && file.version === cur.version)
        ) {
          return;
        }
      }
      setTabs((prev) =>
        prev.map((t) =>
          t.path === path
            ? {
                ...t,
                content: file.content,
                savedContent: file.content,
                version: file.version,
                conflict: false,
                error: undefined,
              }
            : t,
        ),
      );
      const lang = detectLanguage(path);
      lsp?.changeDocument(path, lang.lspId, file.content);
    } catch (cause) {
      if (!onlyIfClean) {
        showNotice(cause instanceof Error ? cause.message : "Could not reload file.");
      }
    }
  }

  async function saveFile(path: string, forceOverwrite = false) {
    const c = untrack(client);
    const tab = untrack(tabs).find((t) => t.path === path);
    if (!c || !tab || tab.binary || !canWrite()) return;
    clearTimeout(saveTimers.get(path));
    saveTimers.delete(path);
    if (tab.saving) {
      resavePending.add(path);
      return;
    }
    if (!forceOverwrite && tab.content === tab.savedContent) return;
    const contentToSave = tab.content;
    setTabs((prev) =>
      prev.map((t) => (t.path === path ? { ...t, saving: true, error: undefined } : t)),
    );
    try {
      const res = await c.writeFile(path, contentToSave, forceOverwrite ? "" : tab.version);
      setTabs((prev) =>
        prev.map((t) =>
          t.path === path
            ? {
                ...t,
                savedContent: contentToSave,
                version: res.version,
                saving: false,
                conflict: false,
              }
            : t,
        ),
      );
      lsp?.saveDocument(path, detectLanguage(path).lspId);
      void c
        .gitStatus(true)
        .then(setGitStatus)
        .catch(() => {});
    } catch (cause) {
      const isConflict = cause instanceof IDERequestError && cause.status === 409;
      const msg =
        cause instanceof Error ? plainErrorMessage(cause.message) : "Could not save file.";
      setTabs((prev) =>
        prev.map((t) =>
          t.path === path ? { ...t, saving: false, conflict: isConflict, error: msg } : t,
        ),
      );
    } finally {
      if (resavePending.delete(path)) {
        const latest = untrack(tabs).find((t) => t.path === path);
        if (
          latest &&
          !latest.saving &&
          !latest.conflict &&
          latest.content !== latest.savedContent
        ) {
          void saveFile(path);
        }
      }
    }
  }

  function handleContentChange(path: string, value: string) {
    editRevisions.set(path, (editRevisions.get(path) ?? 0) + 1);
    setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, content: value } : t)));
    lsp?.changeDocument(path, detectLanguage(path).lspId, value);
    clearTimeout(saveTimers.get(path));
    saveTimers.set(
      path,
      setTimeout(() => void saveFile(path), 900),
    );
  }

  function closeTab(path: string) {
    clearTimeout(saveTimers.get(path));
    saveTimers.delete(path);
    resavePending.delete(path);
    editRevisions.delete(path);
    lsp?.closeDocument(path, detectLanguage(path).lspId);
    const wsID = untrack(client)?.workspaceID;
    if (wsID) disposeWorkspaceModel(untrack(monacoMod), wsID, path);
    const remaining = untrack(tabs).filter((t) => t.path !== path);
    setTabs(remaining);
    if (untrack(primaryPath) === path) setPrimaryPath(remaining[0]?.path);
    if (untrack(secondaryPath) === path) {
      const nextSec = remaining.find((t) => t.path !== untrack(primaryPath))?.path;
      setSecondaryPath(nextSec);
      if (!nextSec) setSplitOpen(false);
    }
  }

  function reorderTab(fromPath: string, toPath: string) {
    setTabs((prev) => {
      const fromIdx = prev.findIndex((t) => t.path === fromPath);
      const toIdx = prev.findIndex((t) => t.path === toPath);
      if (fromIdx < 0 || toIdx < 0) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      if (moved) next.splice(toIdx, 0, moved);
      return next;
    });
  }

  async function toggleDiff(path: string, scope: "staged" | "unstaged" | "working" = "working") {
    const c = untrack(client);
    const tab = untrack(tabs).find((t) => t.path === path);
    if (!c || !tab) return;
    if (tab.diffMode) {
      setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, diffMode: false } : t)));
      return;
    }
    const orig = await resolveDiffOriginal(c, path, scope);
    setTabs((prev) =>
      prev.map((t) => (t.path === path ? { ...t, diffMode: true, diffOriginal: orig } : t)),
    );
  }

  function renameOpenTabs(path: string, nextPath: string) {
    const rewrite = (p: string | undefined) =>
      p === path ? nextPath : p?.startsWith(`${path}/`) ? `${nextPath}${p.slice(path.length)}` : p;
    const c = untrack(client);
    const m = untrack(monacoMod);
    for (const tab of untrack(tabs)) {
      const renamed = rewrite(tab.path);
      if (!renamed || renamed === tab.path) continue;
      lsp?.closeDocument(tab.path, detectLanguage(tab.path).lspId);
      if (c) disposeWorkspaceModel(m, c.workspaceID, tab.path);
      clearTimeout(saveTimers.get(tab.path));
      saveTimers.delete(tab.path);
      if (!tab.binary && !tab.loading) {
        const lang = detectLanguage(renamed);
        lsp?.openDocument(renamed, lang.monacoId, lang.lspId, tab.content);
      }
    }
    setTabs((prev) => prev.map((t) => ({ ...t, path: rewrite(t.path) ?? t.path })));
    setPrimaryPath(rewrite(untrack(primaryPath)));
    setSecondaryPath(rewrite(untrack(secondaryPath)));
  }

  function handleFileMutated(
    kind: "rename" | "delete" | "create",
    path: string,
    nextPath?: string,
  ) {
    const c = untrack(client);
    if (c) refreshFilesAndGit(c);
    if (kind === "delete") {
      for (const tab of untrack(tabs)) {
        if (tab.path === path || tab.path.startsWith(`${path}/`)) closeTab(tab.path);
      }
    } else if (kind === "rename" && nextPath) {
      renameOpenTabs(path, nextPath);
    }
  }

  function handleAskCoding(path: string, startLine: number, endLine: number, snippet: string) {
    const loc = startLine === endLine ? `${path}:${startLine}` : `${path}:${startLine}-${endLine}`;
    const prompt = snippet.trim()
      ? `In \`${loc}\`:\n\`\`\`\n${snippet.trim()}\n\`\`\`\n`
      : `Regarding \`${path}\`: `;
    props.onAskCoding?.(prompt);
  }

  function startHorizontalResize(e: PointerEvent) {
    e.preventDefault();
    activeDragCleanup?.();
    const startX = e.clientX;
    const startW = sidebarWidth();
    const onMove = (ev: PointerEvent) =>
      setSidebarWidth(Math.min(440, Math.max(160, startW + (ev.clientX - startX))));
    const cleanup = () => {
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

  function startVerticalResize(e: PointerEvent) {
    e.preventDefault();
    activeDragCleanup?.();
    const startY = e.clientY;
    const startH = consoleHeight();
    const onMove = (ev: PointerEvent) =>
      setConsoleHeight(Math.min(480, Math.max(120, startH - (ev.clientY - startY))));
    const cleanup = () => {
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

  // Cleanup timers, listeners, and models on dispose
  onCleanup(() => {
    activeDragCleanup?.();
    bootAbort?.abort();
    clearTimeout(noticeTimer);
    clearTimeout(sseRefreshTimer);
    for (const timer of saveTimers.values()) clearTimeout(timer);
    saveTimers.clear();
    const wsID = untrack(client)?.workspaceID;
    if (wsID) disposeAllWorkspaceModels(untrack(monacoMod), wsID);
  });

  const activeLang = () => {
    const p = primaryPath();
    return p ? detectLanguage(p) : undefined;
  };
  const errorCount = () => diagnostics().filter((d) => d.severity === "error").length;
  const warningCount = () => diagnostics().filter((d) => d.severity === "warning").length;

  return (
    <div
      data-kabiro-ide="native"
      data-workspace-id={props.workspaceID}
      class="runtime-workspace-tab relative col-span-full flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-transparent text-ink [&[hidden]]:hidden"
      aria-hidden={!props.active ? "true" : undefined}
      hidden={!props.active}
      inert={!props.active || !props.allowed}
      onKeyDown={(e) => {
        const mod = e.metaKey || e.ctrlKey;
        if (!mod) return;
        // Preserve Ctrl+P/B/J/\ shell, readline, and tmux bindings when focused in xterm.js
        const target = e.target instanceof HTMLElement ? e.target : null;
        if (target?.closest(".xterm") && e.ctrlKey && !e.metaKey) return;
        const k = e.key.toLowerCase();
        if (k === "p" && !e.shiftKey) {
          e.preventDefault();
          setQuickOpenVisible((v) => !v);
        } else if (k === "f" && e.shiftKey) {
          e.preventDefault();
          setSidebarOpen(true);
          setSidebarTab("search");
        } else if (k === "\\") {
          e.preventDefault();
          setSplitOpen((v) => !v);
        } else if (k === "j") {
          e.preventDefault();
          setConsoleOpen((v) => !v);
        } else if (k === "b") {
          e.preventDefault();
          setSidebarOpen((v) => !v);
        }
      }}
    >
      <Show
        when={isReady() && client()}
        fallback={
          <div
            class="empty-workspace flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-subpane p-6 text-center text-ink-muted"
            role="status"
          >
            <p class="m-0 max-w-md text-sm [overflow-wrap:anywhere]">
              {effectiveError() ||
                (booting()
                  ? t("workspace.ideOpeningYourWorkspace")
                  : t("workspace.idePreparingEditor"))}
            </p>
            <Show when={effectiveError()}>
              <div class="flex flex-wrap items-center justify-center gap-2">
                <Show
                  when={
                    props.onConfigureRuntime &&
                    /actor-template\.json|workspace start/i.test(effectiveError())
                  }
                >
                  <Button variant="primary" size="md" onClick={() => props.onConfigureRuntime?.()}>
                    {t("workspace.ideConfigureWithAssistant")}
                  </Button>
                </Show>
                <Button
                  variant="quiet"
                  size="md"
                  onClick={() => {
                    const c = client();
                    if (c) startBoot(c);
                    else props.onRetrySelection?.();
                  }}
                >
                  {t("common.retry")}
                </Button>
              </div>
            </Show>
          </div>
        }
      >
        {(liveClient) => (
          <div class="relative flex min-h-0 flex-1 flex-col overflow-hidden">
            {/* Main Horizontal Workbench (Activity Rail + Sidebar + Editor + Console) */}
            <div class="flex min-h-0 flex-1 overflow-hidden">
              {/* Activity Rail */}
              <nav
                aria-label="IDE views"
                class="flex w-10 flex-none flex-col items-center gap-1 border-e border-line-subtle bg-subpane py-2"
              >
                {(
                  [
                    ["explorer", "folder", "Explorer"],
                    ["search", "search", "Search (⌘⇧F)"],
                    ["git", "release", "Source Control"],
                    ["outline", "code", "Outline"],
                  ] as const
                ).map(([id, icon, title]) => (
                  <button
                    type="button"
                    title={title}
                    aria-label={title}
                    aria-pressed={sidebarOpen() && sidebarTab() === id ? "true" : "false"}
                    class={[
                      "relative inline-grid size-8 cursor-pointer place-items-center rounded-[6px] border-0 p-0 transition-colors [&_svg]:size-4",
                      sidebarOpen() && sidebarTab() === id
                        ? "bg-accent text-river-deep"
                        : "bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
                    ]}
                    onClick={() => {
                      if (sidebarOpen() && sidebarTab() === id) setSidebarOpen(false);
                      else {
                        setSidebarTab(id);
                        setSidebarOpen(true);
                      }
                    }}
                  >
                    <Icon name={icon} />
                    <Show when={id === "git" && (gitStatus()?.files.length ?? 0) > 0}>
                      <span class="absolute top-0.5 right-0.5 inline-flex min-w-3.5 items-center justify-center rounded-pill bg-river-deep px-1 font-mono text-[9px] font-semibold text-ink-inverse">
                        {gitStatus()?.files.length}
                      </span>
                    </Show>
                  </button>
                ))}
                <div class="mt-auto flex flex-col items-center gap-1">
                  <button
                    type="button"
                    title="Quick Open (⌘P)"
                    aria-label="Quick Open"
                    class="inline-grid size-8 cursor-pointer place-items-center rounded-[6px] border-0 bg-transparent p-0 text-ink-muted hover:bg-row-hover hover:text-ink [&_svg]:size-4"
                    onClick={() => setQuickOpenVisible(true)}
                  >
                    <Icon name="file" />
                  </button>
                  <button
                    type="button"
                    title="Toggle Terminal & Console (⌘J)"
                    aria-label="Toggle Console"
                    aria-pressed={consoleOpen() ? "true" : "false"}
                    class={[
                      "inline-grid size-8 cursor-pointer place-items-center rounded-[6px] border-0 p-0 transition-colors [&_svg]:size-4",
                      consoleOpen()
                        ? "bg-accent text-river-deep"
                        : "bg-transparent text-ink-muted hover:bg-row-hover hover:text-ink",
                    ]}
                    onClick={() => setConsoleOpen((v) => !v)}
                  >
                    <Icon name="ide" />
                  </button>
                </div>
              </nav>

              {/* Resizable Sidebar */}
              <Show when={sidebarOpen()}>
                <aside
                  class="flex min-h-0 flex-none flex-col overflow-hidden border-e border-line-subtle bg-subpane"
                  style={{ width: `${sidebarWidth()}px` }}
                >
                  <Show when={sidebarTab() === "explorer"}>
                    <IDEExplorer
                      client={liveClient()}
                      activePath={primaryPath()}
                      canWrite={canWrite()}
                      gitStatus={gitStatus()}
                      refreshToken={refreshToken()}
                      onOpenFile={(p, beside) => void openFile(p, beside)}
                      onFileMutated={handleFileMutated}
                      onNotice={showNotice}
                    />
                  </Show>
                  <Show when={sidebarTab() === "search"}>
                    <IDESearchSidebar
                      client={liveClient()}
                      onJump={(p, line, col) => void openFile(p, false, { line, column: col })}
                    />
                  </Show>
                  <Show when={sidebarTab() === "git"}>
                    <IDEGitSidebar
                      client={liveClient()}
                      status={gitStatus()}
                      canWrite={canWrite()}
                      onStatusChange={setGitStatus}
                      onOpenDiff={(p, scope) =>
                        void openFile(p, false, { openDiff: true, diffScope: scope })
                      }
                      onOpenFile={(p) => void openFile(p)}
                      onNotice={showNotice}
                    />
                  </Show>
                  <Show when={sidebarTab() === "outline"}>
                    <IDEOutlineSidebar
                      path={primaryPath()}
                      symbols={symbols()}
                      onJump={(line) => {
                        const p = primaryPath();
                        if (p)
                          setJumpTarget({
                            path: p,
                            line,
                            column: 1,
                            nonce: ++jumpNonce,
                            pane: "primary",
                          });
                      }}
                    />
                  </Show>
                </aside>
                <hr
                  tabindex={0}
                  aria-orientation="vertical"
                  aria-label="Resize sidebar"
                  class="m-0 h-auto w-1 flex-none cursor-col-resize border-0 bg-transparent transition-colors hover:bg-river-deep/35 focus-visible:bg-river-deep/50 focus-visible:outline-none"
                  onPointerDown={startHorizontalResize}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowLeft") {
                      e.preventDefault();
                      setSidebarWidth((w) => Math.max(160, w - 20));
                    } else if (e.key === "ArrowRight") {
                      e.preventDefault();
                      setSidebarWidth((w) => Math.min(440, w + 20));
                    }
                  }}
                />
              </Show>

              {/* Center Column: Editor Stage (Primary + Optional Split) + Bottom Console */}
              <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                <div class="flex min-h-0 min-w-0 flex-1 overflow-hidden">
                  <IDEEditorPane
                    monaco={monacoMod()}
                    workspaceID={liveClient().workspaceID}
                    tabs={tabs()}
                    activePath={primaryPath()}
                    isPrimary={true}
                    isSplit={splitOpen()}
                    theme={resolvedTheme()}
                    canWrite={canWrite()}
                    jumpTarget={jumpTarget()?.pane === "primary" ? jumpTarget() : undefined}
                    onSelectTab={setPrimaryPath}
                    onCloseTab={closeTab}
                    onReorderTab={reorderTab}
                    onToggleSplit={() => {
                      const next = !splitOpen();
                      setSplitOpen(next);
                      if (next && !secondaryPath()) {
                        const alt =
                          tabs().find((t) => t.path !== primaryPath())?.path ?? primaryPath();
                        setSecondaryPath(alt);
                      }
                    }}
                    onToggleDiff={(p) => void toggleDiff(p)}
                    onContentChange={handleContentChange}
                    onSave={(p, force) => void saveFile(p, force)}
                    onReload={(p) => void reloadFile(p)}
                    onCursorChange={setCursor}
                    onAskCoding={props.onAskCoding ? handleAskCoding : undefined}
                    onQuickOpen={() => setQuickOpenVisible(true)}
                  />
                  <Show when={splitOpen()}>
                    <div class="w-px flex-none bg-line-subtle" />
                    <IDEEditorPane
                      monaco={monacoMod()}
                      workspaceID={liveClient().workspaceID}
                      tabs={tabs()}
                      activePath={secondaryPath()}
                      isPrimary={false}
                      isSplit={true}
                      theme={resolvedTheme()}
                      canWrite={canWrite()}
                      jumpTarget={jumpTarget()?.pane === "secondary" ? jumpTarget() : undefined}
                      onSelectTab={setSecondaryPath}
                      onCloseTab={closeTab}
                      onReorderTab={reorderTab}
                      onToggleSplit={() => setSplitOpen(false)}
                      onToggleDiff={(p) => void toggleDiff(p)}
                      onContentChange={handleContentChange}
                      onSave={(p, force) => void saveFile(p, force)}
                      onReload={(p) => void reloadFile(p)}
                      onAskCoding={props.onAskCoding ? handleAskCoding : undefined}
                      onQuickOpen={() => setQuickOpenVisible(true)}
                    />
                  </Show>
                </div>

                {/* Resizable Bottom Console Drawer (kept mounted so terminals survive hide/show) */}
                <hr
                  tabindex={consoleOpen() ? 0 : -1}
                  hidden={!consoleOpen()}
                  aria-orientation="horizontal"
                  aria-label="Resize console"
                  class="m-0 h-1 w-full flex-none cursor-row-resize border-0 bg-transparent transition-colors hover:bg-river-deep/35 focus-visible:bg-river-deep/50 focus-visible:outline-none [&[hidden]]:hidden"
                  onPointerDown={startVerticalResize}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setConsoleHeight((h) => Math.min(480, h + 20));
                    } else if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setConsoleHeight((h) => Math.max(120, h - 20));
                    }
                  }}
                />
                <div
                  class="flex-none overflow-hidden [&[hidden]]:hidden"
                  hidden={!consoleOpen()}
                  style={{ height: `${consoleHeight()}px` }}
                >
                  <IDEConsoleDrawer
                    open={consoleOpen()}
                    client={liveClient()}
                    attemptID={runtimeCtx()?.attemptID ?? null}
                    canWrite={canWrite()}
                    theme={resolvedTheme()}
                    activeTab={consoleTab()}
                    focusProcess={focusedService()}
                    onTabChange={setConsoleTab}
                    diagnostics={diagnostics()}
                    processes={processes()}
                    processStatus={processStatus()}
                    onJumpDiagnostic={(p, line, col) =>
                      void openFile(p, false, { line, column: col })
                    }
                    onOpenPreview={(process, label) => {
                      const attemptID = runtimeCtx()?.attemptID;
                      if (attemptID) {
                        props.onDevelopmentPreview({
                          type: "kabiro:open-development-preview",
                          attemptID,
                          workspaceID: liveClient().workspaceID,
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
            </div>

            {/* Compact Status Bar */}
            <footer class="flex h-6 flex-none items-center justify-between gap-3 border-t border-line-subtle bg-subpane px-2.5 font-mono text-[10.5px] text-ink-muted">
              <div class="flex min-w-0 items-center gap-3">
                <span class="flex items-center gap-1.5">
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
                  <span>
                    {runtimeCtx()?.writerState === "agent"
                      ? "Agent working · Observation"
                      : canWrite()
                        ? "Editing"
                        : "Read-only"}
                  </span>
                </span>
                <Show when={gitStatus()?.branch}>
                  {(branch) => (
                    <button
                      type="button"
                      class="cursor-pointer border-0 bg-transparent p-0 font-mono text-[10.5px] text-ink-muted hover:text-ink"
                      onClick={() => {
                        setSidebarOpen(true);
                        setSidebarTab("git");
                      }}
                    >
                      ⎇ {branch()}
                    </button>
                  )}
                </Show>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent p-0 font-mono text-[10.5px] tabular-nums text-ink-muted hover:text-ink"
                  onClick={() => {
                    setConsoleOpen(true);
                    setConsoleTab("problems");
                  }}
                >
                  ✕ {errorCount()} ▲ {warningCount()}
                </button>
                <Show when={notice()}>
                  {(msg) => <span class="truncate text-river-deep">{msg()}</span>}
                </Show>
              </div>
              <div class="flex flex-none items-center gap-3 tabular-nums">
                <Show when={primaryPath()}>
                  <span>
                    Ln {cursor().line}, Col {cursor().column}
                  </span>
                </Show>
                <Show when={activeLang()}>
                  {(lang) => {
                    const lspState = () => {
                      const id = lang().lspId;
                      return id ? lspStatuses()[id] : undefined;
                    };
                    return (
                      <span title={baseName(primaryPath() ?? "")}>
                        {lang().label}
                        {lspState() === "ready"
                          ? " · LSP"
                          : lspState() === "connecting"
                            ? " · LSP…"
                            : ""}
                      </span>
                    );
                  }}
                </Show>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent p-0 font-mono text-[10.5px] text-ink-muted hover:text-ink"
                  onClick={() => {
                    setConsoleOpen(true);
                    setConsoleTab("terminal");
                  }}
                >
                  Terminal
                </button>
                <button
                  type="button"
                  class="cursor-pointer border-0 bg-transparent p-0 font-mono text-[10.5px] text-ink-muted hover:text-ink"
                  onClick={() => {
                    setConsoleOpen(true);
                    setConsoleTab("services");
                  }}
                >
                  Services ({processes().filter((p) => p.state === "running").length}/
                  {processes().length})
                </button>
              </div>
            </footer>

            {/* Quick Open (⌘P) */}
            <IDEQuickOpen
              open={quickOpenVisible()}
              files={allFiles()}
              onSelect={(p, beside) => void openFile(p, beside)}
              onClose={() => setQuickOpenVisible(false)}
            />
          </div>
        )}
      </Show>
    </div>
  );
}
