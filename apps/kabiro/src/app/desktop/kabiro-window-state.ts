import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createMemo, createSignal, onSettled, untrack } from "solid-js";
import { type DesktopBackgroundKey, defaultDesktopBackgroundKey } from "#domain/interface";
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
  closePane as closeLayoutPane,
  createInitialDesktopLayout,
  type DesktopLayoutState,
  type DesktopSpaceKind,
  defaultStageSlot,
  dockChat as dockLayoutChat,
  openBeside as openLayoutBeside,
  openSolo as openLayoutSolo,
  openStageSpace as openLayoutStageSpace,
  resolveDesktopSpace,
  resolvePaneLayout,
  type SplitPaneSlot,
  type StagePaneSlot,
  swapPanes as swapLayoutPanes,
} from "./desktop-space-state";

export type DesktopMenuOverlay = "none" | "project-menu" | "wallpaper-menu" | "profile-menu";

function isFocusableElement(element: HTMLElement | undefined): boolean {
  return Boolean(
    element?.isConnected && !element.closest("[inert]") && element.getClientRects().length > 0,
  );
}

function restoreOpenerFocus(opener: HTMLElement | undefined, workspaceVisible: () => boolean) {
  requestAnimationFrame(() => {
    if (workspaceVisible()) return;
    // Cached Board updates and responsive navigation can replace the original button.
    const label = opener?.getAttribute("aria-label");
    const replacement = label
      ? Array.from(
          document.querySelectorAll<HTMLElement>(`button[aria-label="${CSS.escape(label)}"]`),
        ).find(isFocusableElement)
      : undefined;
    (isFocusableElement(opener) ? opener : replacement)?.focus({ preventScroll: true });
  });
}

export function deferEffect(
  schedule: (callback: () => void) => void,
  setup: (signal: AbortSignal) => (() => void) | undefined,
): () => void {
  const controller = new AbortController();
  let teardown: (() => void) | undefined;
  schedule(() => {
    if (!controller.signal.aborted) teardown = setup(controller.signal);
  });
  return () => {
    controller.abort();
    teardown?.();
    teardown = undefined;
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
  let modelAvailabilityReadGeneration = 0;
  const guard: DesktopLifecycleGuard = {
    disposed: false,
    ticketReadGeneration: 0,
    bumpTicketReadGeneration: () => ++guard.ticketReadGeneration,
    beginModelAvailabilityRead: () => ++modelAvailabilityReadGeneration,
    isCurrentModelAvailabilityRead: (generation) =>
      !guard.disposed && generation === modelAvailabilityReadGeneration,
    dispose: () => {
      guard.disposed = true;
    },
  };
  return guard;
}

export function resolveBesideCompanion(layout: DesktopLayoutState): SplitPaneSlot {
  if (layout.primary === "chat") return "chat";
  if (layout.primary === "ide" || layout.secondary === "ide") return "ide";
  if (layout.primary === "preview" || layout.secondary === "preview") return "preview";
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

export interface KabiroWindowStateDependencies {
  currentWorkspaceState: Accessor<ProjectWorkspaceState | undefined>;
  selectedProjectID: SourceAccessor<string | undefined>;
  selectedProject: Accessor<DesktopProject | undefined>;
  setProjectMenuOpen: Setter<boolean>;
  canManageProject: () => boolean;
  planningStore: PlanningClient;
  setError: Setter<string>;
}

export function createKabiroWindowState(dependencies: KabiroWindowStateDependencies) {
  const [layoutState, setLayoutState] = createSignal<DesktopLayoutState>(
    createInitialDesktopLayout(),
  );
  const [workspaceFocusTarget, setWorkspaceFocusTarget] = createSignal<string>();
  const [activeMenu, setActiveMenuSignal] = createSignal<DesktopMenuOverlay>("none");
  const [narrowViewport, setNarrowViewport] = createSignal(false);
  const refs: {
    workspaceElement: HTMLElement | undefined;
    desktopElement: HTMLElement | undefined;
  } = { workspaceElement: undefined, desktopElement: undefined };
  let workspaceOpener: HTMLElement | undefined;

  const workspaceVisible = () => layoutState().workspaceVisible;
  const agentOpen = () => layoutState().primary === "chat";
  const chatExpanded = () => layoutState().primary === "chat" && layoutState().secondary === null;
  const narrowSplitPane = () => layoutState().narrowPane;
  const projectMenuOpen = () => activeMenu() === "project-menu";

  const activeWorkspaceTab = () =>
    workspaceVisible() ? selectedWorkspaceTab(dependencies.currentWorkspaceState()) : undefined;
  const workspaceView = () => activeWorkspaceTab()?.view;
  const desktopSpace = createMemo(() =>
    resolveDesktopSpace(workspaceVisible(), activeWorkspaceTab()),
  );
  const layout = createMemo(() => resolvePaneLayout(layoutState(), desktopSpace()));
  const hasPane = (slot: SplitPaneSlot) => {
    const current = layout();
    return current.primary === slot || current.secondary === slot;
  };
  const currentStageSlot = (): StagePaneSlot => defaultStageSlot(untrack(desktopSpace));

  function updateLayout(updater: (current: DesktopLayoutState) => DesktopLayoutState) {
    const previous = untrack(layoutState);
    const next = updater(previous);
    const restore =
      !next.workspaceVisible &&
      previous.workspaceVisible &&
      typeof document !== "undefined" &&
      Boolean(
        refs.workspaceElement?.contains(document.activeElement) ||
          document.activeElement === document.body,
      );
    setLayoutState(next);
    if (!next.workspaceVisible) setWorkspaceFocusTarget(undefined);
    if (restore) restoreOpenerFocus(workspaceOpener, workspaceVisible);
    return next;
  }

  function setNarrowSplitPane(pane: "primary" | "secondary") {
    setLayoutState((current) =>
      current.narrowPane === pane ? current : { ...current, narrowPane: pane },
    );
  }

  function setWorkspaceVisible(value: boolean) {
    updateLayout((current) => {
      if (!value) return openLayoutStageSpace(current, "board", false);
      const tab = selectedWorkspaceTab(dependencies.currentWorkspaceState());
      const slot = defaultStageSlot(resolveDesktopSpace(true, tab));
      return openLayoutStageSpace(current, slot, true);
    });
  }

  function openStageTab(view: WorkspaceView) {
    const slot: StagePaneSlot =
      view === "ide" ? "ide" : view === "preview" ? "preview" : "document";
    updateLayout((current) => openLayoutStageSpace(current, slot, true));
  }

  function openStageBoard() {
    updateLayout((current) => openLayoutStageSpace(current, "board", false));
  }

  function openSolo(
    slot: SplitPaneSlot,
    options?: {
      workspaceVisible?: boolean | undefined;
      narrowPane?: "primary" | "secondary" | undefined;
    },
  ) {
    updateLayout((current) => openLayoutSolo(current, slot, options));
  }

  function openBeside(
    left: SplitPaneSlot,
    right: SplitPaneSlot | null,
    options?: {
      workspaceVisible?: boolean | undefined;
      narrowPane?: "primary" | "secondary" | undefined;
    },
  ) {
    updateLayout((current) => openLayoutBeside(current, left, right, options));
  }

  function swapPanes() {
    updateLayout(swapLayoutPanes);
  }

  function dockChat(options?: { openOnlyIfClosed?: boolean | undefined }) {
    updateLayout((current) =>
      dockLayoutChat(current, currentStageSlot(), {
        narrow: untrack(narrowViewport),
        openOnlyIfClosed: options?.openOnlyIfClosed,
      }),
    );
  }

  function closeChat() {
    updateLayout((current) => closeLayoutPane(current, "chat", currentStageSlot()));
  }

  function setAgentOpen(value: boolean | ((previous: boolean) => boolean)) {
    const next = typeof value === "function" ? value(untrack(agentOpen)) : value;
    if (next) dockChat({ openOnlyIfClosed: true });
    else closeChat();
    return next;
  }

  function clearStageSplit() {
    updateLayout((current) => {
      const slot = currentStageSlot();
      return current.primary === "chat"
        ? openLayoutBeside(current, "chat", slot)
        : openLayoutSolo(current, slot);
    });
  }

  function applySplitCompanion(
    companion: SplitPaneSlot | null,
    ownSlot: StagePaneSlot,
    leftSlot?: SplitPaneSlot,
  ) {
    if (companion === "chat") {
      openBeside("chat", ownSlot);
      return;
    }
    if (!companion || companion === ownSlot) {
      openSolo(ownSlot);
      return;
    }
    if (leftSlot === companion) openBeside(companion, ownSlot);
    else openBeside(ownSlot, companion);
  }

  function openDocumentPane(
    openTab: () => void,
    options?: {
      beside?: boolean | undefined;
      space?: DesktopSpaceKind | undefined;
      companion?: SplitPaneSlot | null | undefined;
      leftSlot?: SplitPaneSlot | undefined;
    },
  ): void;
  function openDocumentPane(
    openTab: () => Promise<void>,
    options?: {
      beside?: boolean | undefined;
      space?: DesktopSpaceKind | undefined;
      companion?: SplitPaneSlot | null | undefined;
      leftSlot?: SplitPaneSlot | undefined;
    },
  ): Promise<void>;
  function openDocumentPane(
    openTab: () => void | Promise<void>,
    options?: {
      beside?: boolean | undefined;
      space?: DesktopSpaceKind | undefined;
      companion?: SplitPaneSlot | null | undefined;
      leftSlot?: SplitPaneSlot | undefined;
    },
  ): void | Promise<void> {
    const beside = options?.beside ?? false;
    const nextCompanion = !beside
      ? undefined
      : options?.companion !== undefined
        ? options.companion
        : !options?.space || desktopSpace() !== options.space
          ? resolveBesideCompanion(layoutState())
          : undefined;
    if (nextCompanion === undefined) {
      clearStageSplit();
      return openTab();
    }
    const result = openTab();
    if (result && typeof result.then === "function") {
      return result.then(() => applySplitCompanion(nextCompanion, "document", options?.leftSlot));
    }
    applySplitCompanion(nextCompanion, "document", options?.leftSlot);
  }

  function setActiveMenu(menu: DesktopMenuOverlay) {
    setActiveMenuSignal(menu);
    dependencies.setProjectMenuOpen(menu === "project-menu");
  }

  function toggleMenu(menu: Exclude<DesktopMenuOverlay, "none">) {
    setActiveMenu(untrack(activeMenu) === menu ? "none" : menu);
  }

  function closeMenus() {
    if (untrack(activeMenu) !== "none") setActiveMenu("none");
  }

  function setProjectMenuOpen(value: boolean | ((previous: boolean) => boolean)) {
    const next = typeof value === "function" ? value(untrack(projectMenuOpen)) : value;
    if (next) setActiveMenu("project-menu");
    else if (untrack(activeMenu) === "project-menu") closeMenus();
    return next;
  }

  function captureWorkspaceOpener() {
    if (
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      !refs.workspaceElement?.contains(document.activeElement)
    )
      workspaceOpener = document.activeElement;
  }

  function captureReopenOpener() {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement)
      workspaceOpener = document.activeElement;
  }

  onSettled(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(max-width: 760px)");
    const update = () => {
      setActiveMenu("none");
      setNarrowViewport(query.matches);
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  });

  function tryFocusWorkspacePanel(panel: HTMLElement): boolean {
    const active = document.activeElement;
    const activeIsExternalControl =
      active instanceof HTMLElement && active !== document.body && active !== workspaceOpener;
    // A late document read must not steal a later control's focus.
    if (panel.contains(active) || activeMenu() !== "none" || activeIsExternalControl) {
      setWorkspaceFocusTarget(undefined);
      return true;
    }
    const view = activeWorkspaceTab()?.view;
    const selector =
      view === "ticket-draft"
        ? '.ticket-inline-title, [aria-label="Ticket title"]'
        : view === "ticket"
          ? "article.ticket-document:not([hidden])"
          : null;
    const target = selector ? panel.querySelector<HTMLElement>(selector) : panel;
    if (!target || target.closest("[inert]")) return false;
    target.focus({ preventScroll: true });
    setWorkspaceFocusTarget(undefined);
    return true;
  }

  createChangeEffect(
    () => [workspaceVisible(), activeWorkspaceTab()?.id, workspaceFocusTarget()] as const,
    ([visible, id, requested]) => {
      if (!visible || !id || requested !== id) return;
      return deferEffect(onSettled, (signal) => {
        const panel = document.getElementById("workspace-view-panel");
        if (!panel) return undefined;
        const handoff = () => {
          if (signal.aborted || !workspaceVisible() || activeWorkspaceTab()?.id !== id) return;
          tryFocusWorkspacePanel(panel);
        };
        const observer = new MutationObserver(handoff);
        observer.observe(panel, { childList: true, subtree: true });
        handoff();
        return () => observer.disconnect();
      });
    },
  );

  function localizedTabTitle(tab: ReturnType<typeof activeWorkspaceTab>): string | undefined {
    if (!tab) return undefined;
    switch (tab.view) {
      case "settings":
        return t("common.settings");
      case "inbox":
        return t("common.inbox");
      case "knowledge":
        return t("common.wiki");
      case "agents":
        return t("desktop.agents");
      case "system":
        return t("common.system");
      case "trash":
        return t("common.trash");
      default:
        return tab.label;
    }
  }

  createChangeEffect(
    () =>
      [
        workspaceVisible() ? localizedTabTitle(activeWorkspaceTab()) : undefined,
        dependencies.selectedProject()?.name,
      ] as const,
    ([tab, project]) => {
      document.title = [tab, project, "Kabiro"].filter(Boolean).join(" · ");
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
    defaultDesktopBackgroundKey;

  createChangeEffect(
    () =>
      [
        dependencies.selectedProject()?.id,
        dependencies.selectedProject()?.desktopBackgroundKey,
        desktopBackgroundKey(),
      ] as const,
    ([projectID, savedKey, activeKey]) => {
      if (savedKey) writeCachedDesktopBackground(savedKey, projectID);
      if (typeof document !== "undefined") {
        document.documentElement.dataset["background"] = activeKey;
      }
    },
  );

  const [backgroundSaves, setBackgroundSaves] = createSignal<Record<string, boolean>>({});
  const [backgroundPickerFirstKey, setBackgroundPickerFirstKey] =
    createSignal<DesktopBackgroundKey>(defaultDesktopBackgroundKey);
  const [backgroundPickerExpanded, setBackgroundPickerExpanded] = createSignal(false);
  const backgroundChoices = createMemo(() => orderedDesktopBackgrounds(backgroundPickerFirstKey()));

  createChangeEffect(
    () => [activeMenu(), dependencies.selectedProjectID()] as const,
    ([menu]) => {
      if (menu !== "wallpaper-menu") return;
      // Snapshot on open, not on selection, so saving never moves the focused choice.
      setBackgroundPickerFirstKey(untrack(desktopBackgroundKey));
      setBackgroundPickerExpanded(false);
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
      });
    } catch (cause) {
      dependencies.setError(
        t("desktop.backgroundSaveFailed", {
          project: project.name,
          reason: cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.tryAgain"),
        }),
      );
    } finally {
      setBackgroundSaves(({ [project.id]: _cleared, ...rest }) => rest);
    }
  }

  return {
    layoutState,
    layout,
    hasPane,
    workspaceVisible,
    setWorkspaceVisible,
    workspaceFocusTarget,
    setWorkspaceFocusTarget,
    activeWorkspaceTab,
    workspaceView,
    desktopSpace,
    agentOpen,
    chatExpanded,
    setAgentOpen,
    openStageTab,
    openStageBoard,
    openSolo,
    openBeside,
    swapPanes,
    dockChat,
    closeChat,
    clearStageSplit,
    applySplitCompanion,
    openDocumentPane,
    narrowSplitPane,
    setNarrowSplitPane,
    narrowViewport,
    activeMenu,
    setActiveMenu,
    toggleMenu,
    closeMenus,
    projectMenuOpen,
    setProjectMenuOpen,
    captureWorkspaceOpener,
    captureReopenOpener,
    desktopBackgroundKey,
    backgroundSaves,
    backgroundPickerExpanded,
    setBackgroundPickerExpanded,
    backgroundChoices,
    chooseDesktopBackground,
    refs,
  };
}
