import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createMemo, createSignal, onSettled, untrack } from "solid-js";
import type { DesktopBackgroundKey } from "#domain/interface";
import { plainErrorMessage } from "../../shared/command-error";
import {
  type ProjectWorkspaceState,
  selectedWorkspaceTab,
  type WorkspaceView,
} from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import type { PlanningClient } from "../realtime/planning-state";
import { createChangeEffect } from "../realtime/reads";
import {
  orderedDesktopBackgrounds,
  projectIDFromPathname,
  readCachedDesktopBackground,
  writeCachedDesktopBackground,
} from "./artworks";
import type { DesktopMutation, DesktopProject } from "./contracts";
import {
  type ChatDock,
  isSplitSwappable,
  type RuntimeSplitMode,
  resolveDesktopSpace,
  resolveSplitLayout,
  type SplitPaneSlot,
  type StageSecondaryPane,
  type TicketArtifactMode,
} from "./desktop-space-state";

export type DesktopMenuOverlay = "none" | "project-menu" | "wallpaper-menu" | "profile-menu";

export interface DesktopChromeState {
  readonly activeMenu: DesktopMenuOverlay;
  readonly narrowViewport: boolean;
}

export type DesktopChromeEvent =
  | { type: "toggle-menu"; menu: Exclude<DesktopMenuOverlay, "none"> }
  | { type: "set-menu"; menu: DesktopMenuOverlay }
  | { type: "close-menus" }
  | { type: "viewport-changed"; narrow: boolean };

export function createInitialDesktopChromeState(): DesktopChromeState {
  return {
    activeMenu: "none",
    narrowViewport: false,
  };
}

export function transitionDesktopChrome(
  state: DesktopChromeState,
  event: DesktopChromeEvent,
): DesktopChromeState {
  switch (event.type) {
    case "toggle-menu":
      return {
        ...state,
        activeMenu: state.activeMenu === event.menu ? "none" : event.menu,
      };
    case "set-menu":
      return state.activeMenu === event.menu ? state : { ...state, activeMenu: event.menu };
    case "close-menus":
      return state.activeMenu === "none" ? state : { ...state, activeMenu: "none" };
    case "viewport-changed":
      return {
        activeMenu: "none",
        narrowViewport: event.narrow,
      };
  }
}

interface DesktopDomRefs {
  workspaceElement: HTMLElement | undefined;
  desktopElement: HTMLElement | undefined;
}

function createDesktopDomRefs(): DesktopDomRefs {
  return {
    workspaceElement: undefined,
    desktopElement: undefined,
  };
}

interface FocusOpenerState {
  workspace: HTMLElement | undefined;
}

function createFocusOpenerState(): FocusOpenerState {
  return {
    workspace: undefined,
  };
}

export interface BackgroundPickerState {
  readonly firstKey: DesktopBackgroundKey;
  readonly expanded: boolean;
}

export function createBackgroundPickerState(firstKey: DesktopBackgroundKey): BackgroundPickerState {
  return { firstKey, expanded: false };
}

export function updateBackgroundPickerExpanded(
  state: BackgroundPickerState,
  next: boolean | ((previous: boolean) => boolean),
): BackgroundPickerState {
  const expanded = typeof next === "function" ? next(state.expanded) : next;
  return expanded === state.expanded ? state : { ...state, expanded };
}

export function shouldRestoreWorkspaceFocus(
  nextVisible: boolean,
  wasVisible: boolean,
  focusInsideWorkspaceOrBody: boolean,
): boolean {
  return !nextVisible && wasVisible && focusInsideWorkspaceOrBody;
}

export function selectWorkspaceFocusSelector(view: WorkspaceView | undefined): string | null {
  if (view === "ticket-draft") return '.ticket-inline-title, [aria-label="Ticket title"]';
  if (view === "ticket") return "article.ticket-document:not([hidden])";
  return null;
}

export function shouldCancelWorkspaceFocusHandoff(params: {
  panelContainsActive: boolean;
  activeMenu: DesktopMenuOverlay;
  activeIsExternalControl: boolean;
}): boolean {
  return (
    params.panelContainsActive || params.activeMenu !== "none" || params.activeIsExternalControl
  );
}

export function resolveDesktopTitle(
  tabLabel: string | undefined,
  projectName: string | undefined,
): string {
  return [tabLabel, projectName, "Kabiro"].filter(Boolean).join(" · ");
}

function isFocusableElement(element: HTMLElement | undefined): boolean {
  return Boolean(
    element?.isConnected && !element.closest("[inert]") && element.getClientRects().length > 0,
  );
}

export function deferEffect(
  schedule: (callback: () => void) => void,
  setup: (signal: AbortSignal) => (() => void) | undefined,
): () => void {
  const controller = new AbortController();
  const cleanups: Array<() => void> = [];
  schedule(() => {
    if (controller.signal.aborted) return;
    const teardown = setup(controller.signal);
    if (teardown) cleanups.push(teardown);
  });
  return () => {
    controller.abort();
    for (const teardown of cleanups.splice(0)) teardown();
  };
}

export interface DesktopLifecycleGuard {
  disposed: boolean;
  ticketReadGeneration: number;
  bumpTicketReadGeneration(): number;
  beginModelAvailabilityRead(): number;
  isCurrentModelAvailabilityRead(generation: number): boolean;
  dispose(): void;
}

export function createDesktopLifecycleGuard(): DesktopLifecycleGuard {
  const state = {
    disposed: false,
    ticketReadGeneration: 0,
    modelAvailabilityReadGeneration: 0,
  };
  return {
    get disposed() {
      return state.disposed;
    },
    set disposed(value: boolean) {
      state.disposed = value;
    },
    get ticketReadGeneration() {
      return state.ticketReadGeneration;
    },
    set ticketReadGeneration(value: number) {
      state.ticketReadGeneration = value;
    },
    bumpTicketReadGeneration() {
      state.ticketReadGeneration += 1;
      return state.ticketReadGeneration;
    },
    beginModelAvailabilityRead() {
      state.modelAvailabilityReadGeneration += 1;
      return state.modelAvailabilityReadGeneration;
    },
    isCurrentModelAvailabilityRead(generation: number) {
      return !state.disposed && generation === state.modelAvailabilityReadGeneration;
    },
    dispose() {
      state.disposed = true;
    },
  };
}

export function resolveBesideCompanion(
  windowState: ReturnType<typeof createKabiroWindowState>,
): SplitPaneSlot {
  const currentSpace = windowState.desktopSpace();
  if (windowState.chatDock() !== "closed") return "chat";
  if (currentSpace === "my-ide" || windowState.secondaryPane() === "ide") return "ide";
  if (currentSpace === "live-app" || windowState.secondaryPane() === "preview") return "preview";
  return "board";
}

export function createDesktopCommandState(contextKey: () => string) {
  const [error, setError] = createSignal("");
  const [pendingContexts, setPendingContexts] = createSignal<Record<string, number>>({});
  const mutate: DesktopMutation = async (operation, contextIsCurrent, key = contextKey()) => {
    const isCurrent = contextIsCurrent ?? (() => contextKey() === key);
    setPendingContexts((contexts) => ({ ...contexts, [key]: (contexts[key] ?? 0) + 1 }));
    setError("");
    try {
      return { ok: true, value: await operation() };
    } catch (cause) {
      if (isCurrent())
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errKabiroCommandFailed"),
        );
      return { ok: false };
    } finally {
      setPendingContexts((contexts) => {
        const next = { ...contexts };
        const remaining = (contexts[key] ?? 1) - 1;
        if (remaining > 0) next[key] = remaining;
        else delete next[key];
        return next;
      });
    }
  };
  return { error, setError, pendingContexts, mutate };
}

function createDesktopFocusController(options: {
  refs: DesktopDomRefs;
  openers: FocusOpenerState;
  workspaceVisible: SourceAccessor<boolean>;
  setWorkspaceVisibleSignal: Setter<boolean>;
  setWorkspaceFocusTarget: Setter<string | undefined>;
}) {
  const { refs, openers, workspaceVisible, setWorkspaceVisibleSignal, setWorkspaceFocusTarget } =
    options;

  function setWorkspaceVisible(value: boolean) {
    const restore = shouldRestoreWorkspaceFocus(
      value,
      untrack(workspaceVisible),
      Boolean(
        refs.workspaceElement?.contains(document.activeElement) ||
          document.activeElement === document.body,
      ),
    );
    setWorkspaceVisibleSignal(value);
    if (!value) setWorkspaceFocusTarget(undefined);
    if (restore)
      requestAnimationFrame(() => {
        if (workspaceVisible()) return;
        // Cached Board updates and responsive navigation can replace the original button.
        const label = openers.workspace?.getAttribute("aria-label");
        const replacement = label
          ? Array.from(
              document.querySelectorAll<HTMLElement>(`button[aria-label="${CSS.escape(label)}"]`),
            ).find(isFocusableElement)
          : undefined;
        const target = isFocusableElement(openers.workspace) ? openers.workspace : replacement;
        target?.focus({ preventScroll: true });
      });
  }

  function captureWorkspaceOpener() {
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      !refs.workspaceElement?.contains(document.activeElement)
    )
      openers.workspace = document.activeElement;
  }

  function captureReopenOpener() {
    if (document.activeElement instanceof HTMLElement) openers.workspace = document.activeElement;
  }

  return {
    setWorkspaceVisible,
    captureWorkspaceOpener,
    captureReopenOpener,
  };
}

export interface KabiroWindowStateDependencies {
  currentWorkspaceState: Accessor<ProjectWorkspaceState | undefined>;
  selectedProjectID: SourceAccessor<string | undefined>;
  selectedProject: Accessor<DesktopProject | undefined>;
  setProjectMenuOpen: Setter<boolean>;
  canManageProject: () => boolean;
  defaultBackgroundKey: () => DesktopBackgroundKey;
  planningStore: PlanningClient;
  setError: Setter<string>;
}

export function createKabiroWindowState(dependencies: KabiroWindowStateDependencies) {
  const [workspaceVisible, setWorkspaceVisibleSignal] = createSignal(false);
  const [workspaceFocusTarget, setWorkspaceFocusTarget] = createSignal<string>();
  const [chatDock, setChatDock] = createSignal<ChatDock>("closed");
  const [runtimeSplit, setRuntimeSplit] = createSignal<RuntimeSplitMode>("none");
  const [ticketArtifactMode, setTicketArtifactMode] = createSignal<TicketArtifactMode>("document");
  const [secondaryPane, setSecondaryPane] = createSignal<StageSecondaryPane | null>(null);
  const [panesSwapped, setPanesSwapped] = createSignal(false);
  const [narrowSplitPane, setNarrowSplitPane] = createSignal<"primary" | "secondary">("primary");
  const [chrome, setChrome] = createSignal(createInitialDesktopChromeState());
  const refs = createDesktopDomRefs();
  const openers = createFocusOpenerState();

  const agentOpen = createMemo(() => chatDock() !== "closed");

  function setAgentOpen(value: boolean | ((previous: boolean) => boolean)) {
    const next = typeof value === "function" ? value(untrack(agentOpen)) : value;
    if (next) {
      if (untrack(chatDock) === "closed") setChatDock("docked");
      setRuntimeSplit("none");
      setSecondaryPane(null);
      if (untrack(ticketArtifactMode) === "split-ide-preview") {
        setTicketArtifactMode("document");
      }
      if (untrack(narrowViewport)) {
        setNarrowSplitPane("primary");
      }
    } else {
      setChatDock("closed");
    }
    return next;
  }

  function dockChatIfExpanded() {
    if (untrack(chatDock) === "expanded") setChatDock("docked");
  }

  function clearStageSplit() {
    dockChatIfExpanded();
    setSecondaryPane(null);
    setRuntimeSplit("none");
    setPanesSwapped(false);
  }

  function applySplitCompanion(companion: SplitPaneSlot | null, ownSlot?: StageSecondaryPane) {
    setRuntimeSplit("none");
    if (companion === "chat") {
      setSecondaryPane(null);
      setChatDock("docked");
      return;
    }
    setChatDock("closed");
    setSecondaryPane(companion === ownSlot ? null : companion);
  }

  function dispatchChrome(event: DesktopChromeEvent) {
    const next = transitionDesktopChrome(untrack(chrome), event);
    setChrome(next);
    dependencies.setProjectMenuOpen(next.activeMenu === "project-menu");
    return next;
  }

  const activeMenu = createMemo(() => chrome().activeMenu);
  const narrowViewport = createMemo(() => chrome().narrowViewport);
  const projectMenuOpen = () => activeMenu() === "project-menu";

  const setActiveMenu = (menu: DesktopMenuOverlay) => dispatchChrome({ type: "set-menu", menu });
  const toggleMenu = (menu: Exclude<DesktopMenuOverlay, "none">) =>
    dispatchChrome({ type: "toggle-menu", menu });
  const closeMenus = () => dispatchChrome({ type: "close-menus" });

  function setProjectMenuOpen(value: boolean | ((previous: boolean) => boolean)) {
    const next = typeof value === "function" ? value(untrack(projectMenuOpen)) : value;
    if (next) setActiveMenu("project-menu");
    else if (untrack(activeMenu) === "project-menu") closeMenus();
    return next;
  }

  const focus = createDesktopFocusController({
    refs,
    openers,
    workspaceVisible,
    setWorkspaceVisibleSignal,
    setWorkspaceFocusTarget,
  });

  const activeWorkspaceTab = () => {
    if (!workspaceVisible()) return undefined;
    return selectedWorkspaceTab(dependencies.currentWorkspaceState());
  };
  const workspaceView = () => activeWorkspaceTab()?.view;
  const desktopSpace = createMemo(() =>
    resolveDesktopSpace(workspaceVisible(), activeWorkspaceTab()),
  );
  const stageLayout = createMemo(() =>
    resolveSplitLayout({
      space: desktopSpace(),
      chatDock: chatDock(),
      runtimeSplit: runtimeSplit(),
      ticketArtifactMode: ticketArtifactMode(),
      secondaryPane: secondaryPane(),
      panesSwapped: panesSwapped(),
    }),
  );
  const stageSwappable = createMemo(() => isSplitSwappable(stageLayout()));

  createEffect(stageSwappable, (swappable) => {
    if (!swappable) setPanesSwapped(false);
  });

  onSettled(() => {
    const query = window.matchMedia("(max-width: 760px)");
    const update = () => {
      dispatchChrome({ type: "viewport-changed", narrow: query.matches });
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  });

  createChangeEffect(
    () => [workspaceVisible(), activeWorkspaceTab()?.id, workspaceFocusTarget()] as const,
    ([visible, id, requested]) => {
      if (!visible || !id || requested !== id) return;
      return deferEffect(onSettled, (signal) => {
        const panel = document.getElementById("workspace-view-panel");
        if (!panel) return undefined;
        const handoff = () => {
          if (signal.aborted || !workspaceVisible() || activeWorkspaceTab()?.id !== id) return;
          const active = document.activeElement;
          // A late document read must not steal a later control's focus.
          if (
            shouldCancelWorkspaceFocusHandoff({
              panelContainsActive: panel.contains(active),
              activeMenu: activeMenu(),
              activeIsExternalControl:
                active instanceof HTMLElement &&
                active !== document.body &&
                active !== openers.workspace,
            })
          ) {
            setWorkspaceFocusTarget(undefined);
            return;
          }
          const selector = selectWorkspaceFocusSelector(activeWorkspaceTab()?.view);
          const target = selector ? panel.querySelector<HTMLElement>(selector) : panel;
          if (!target || target.closest("[inert]")) return;
          target.focus({ preventScroll: true });
          setWorkspaceFocusTarget(undefined);
        };
        const observer = new MutationObserver(handoff);
        observer.observe(panel, { childList: true, subtree: true });
        handoff();
        return () => observer.disconnect();
      });
    },
  );

  createChangeEffect(
    () =>
      [
        workspaceVisible() ? activeWorkspaceTab()?.label : undefined,
        dependencies.selectedProject()?.name,
      ] as const,
    ([tab, project]) => {
      document.title = resolveDesktopTitle(tab, project);
    },
  );

  const desktopBackgroundKey = () =>
    dependencies.selectedProject()?.desktopBackgroundKey ??
    readCachedDesktopBackground(
      dependencies.selectedProjectID() ??
        (typeof window !== "undefined"
          ? projectIDFromPathname(window.location.pathname)
          : undefined),
    ) ??
    dependencies.defaultBackgroundKey();

  createChangeEffect(
    () =>
      [
        dependencies.selectedProject()?.id,
        dependencies.selectedProject()?.desktopBackgroundKey,
      ] as const,
    ([projectID, key]) => {
      if (key) writeCachedDesktopBackground(key, projectID);
    },
  );
  const [backgroundSaves, setBackgroundSaves] = createSignal<Record<string, boolean>>({});
  const [backgroundPicker, setBackgroundPicker] = createSignal(
    createBackgroundPickerState(untrack(dependencies.defaultBackgroundKey)),
  );
  const backgroundPickerExpanded = () => backgroundPicker().expanded;
  const setBackgroundPickerExpanded = (value: boolean | ((previous: boolean) => boolean)) =>
    setBackgroundPicker((current) => updateBackgroundPickerExpanded(current, value)).expanded;
  const backgroundChoices = createMemo(() =>
    orderedDesktopBackgrounds(backgroundPicker().firstKey),
  );

  createChangeEffect(
    () => [activeMenu(), dependencies.selectedProjectID()] as const,
    ([menu]) => {
      if (menu !== "wallpaper-menu") return;
      // Snapshot on open, not on selection, so saving never moves the focused choice.
      setBackgroundPicker(createBackgroundPickerState(untrack(desktopBackgroundKey)));
    },
  );

  async function chooseDesktopBackground(key: DesktopBackgroundKey) {
    const project = dependencies.selectedProject();
    if (!project || !dependencies.canManageProject() || backgroundSaves()[project.id]) return;
    if (key === project.desktopBackgroundKey) return;
    writeCachedDesktopBackground(key, project.id);
    setBackgroundSaves((current) => ({ ...current, [project.id]: true }));
    try {
      await dependencies.planningStore.mutate.projects.setBackground({
        projectId: project.id,
        desktopBackgroundKey: key,
      }).server;
    } catch (cause) {
      dependencies.setError(
        t("desktop.backgroundSaveFailed", {
          project: project.name,
          reason: cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.tryAgain"),
        }),
      );
    } finally {
      setBackgroundSaves((current) => {
        const next = { ...current };
        delete next[project.id];
        return next;
      });
    }
  }

  return {
    workspaceVisible,
    setWorkspaceVisible: focus.setWorkspaceVisible,
    workspaceFocusTarget,
    setWorkspaceFocusTarget,
    activeWorkspaceTab,
    workspaceView,
    desktopSpace,
    chatDock,
    setChatDock,
    dockChatIfExpanded,
    clearStageSplit,
    applySplitCompanion,
    agentOpen,
    setAgentOpen,
    runtimeSplit,
    setRuntimeSplit,
    ticketArtifactMode,
    setTicketArtifactMode,
    secondaryPane,
    setSecondaryPane,
    panesSwapped,
    setPanesSwapped,
    swapPanes: () => {
      if (untrack(stageSwappable)) setPanesSwapped((current) => !current);
    },
    narrowSplitPane,
    setNarrowSplitPane,
    narrowViewport,
    activeMenu,
    setActiveMenu,
    toggleMenu,
    closeMenus,
    projectMenuOpen,
    setProjectMenuOpen,
    captureWorkspaceOpener: focus.captureWorkspaceOpener,
    captureReopenOpener: focus.captureReopenOpener,
    desktopBackgroundKey,
    backgroundSaves,
    backgroundPickerExpanded,
    setBackgroundPickerExpanded,
    backgroundChoices,
    chooseDesktopBackground,
    refs,
  };
}
