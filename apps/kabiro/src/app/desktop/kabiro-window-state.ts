import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createMemo, createSignal, onSettled, untrack } from "solid-js";
import { type DesktopBackgroundKey, defaultDesktopBackgroundKey } from "#domain/interface";
import { plainErrorMessage } from "../../shared/command-error";
import {
  type ProjectWorkspaceState,
  selectedWorkspaceTab,
  type WorkspaceView,
} from "../../shared/workspace-tabs";
import { type TranslationKey, t } from "../i18n/client";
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

const isFocusableElement = (el: HTMLElement | undefined): boolean =>
  Boolean(el?.isConnected && !el.closest("[inert]") && el.getClientRects().length > 0);

function restoreOpenerFocus(opener: HTMLElement | undefined, workspaceVisible: () => boolean) {
  requestAnimationFrame(() => {
    if (workspaceVisible()) return;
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
    isCurrentModelAvailabilityRead: (gen) =>
      !guard.disposed && gen === modelAvailabilityReadGeneration,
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
    setPendingContexts((c) => ({ ...c, [key]: (c[key] ?? 0) + 1 }));
    setError("");
    try {
      return { ok: true, value: await operation() };
    } catch (cause) {
      if (isCurrent()) {
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errKabiroCommandFailed"),
        );
      }
      return { ok: false };
    } finally {
      setPendingContexts((c) => {
        const next = { ...c };
        const remaining = (c[key] ?? 1) - 1;
        if (remaining > 0) next[key] = remaining;
        else delete next[key];
        return next;
      });
    }
  };
  return { error, setError, pendingContexts, mutate };
}

const LOCALIZED_TAB_TITLES: Partial<Record<WorkspaceView, TranslationKey>> = {
  settings: "common.settings",
  inbox: "common.inbox",
  knowledge: "common.wiki",
  agents: "desktop.agents",
  system: "common.system",
  trash: "common.trash",
};

type PaneLayoutOptions = {
  workspaceVisible?: boolean | undefined;
  narrowPane?: "primary" | "secondary" | undefined;
};

type OpenDocumentPaneOptions = {
  beside?: boolean | undefined;
  space?: DesktopSpaceKind | undefined;
  companion?: SplitPaneSlot | null | undefined;
  leftSlot?: SplitPaneSlot | undefined;
};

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
    const cur = layout();
    return cur.primary === slot || cur.secondary === slot;
  };
  const currentStageSlot = (): StagePaneSlot => defaultStageSlot(untrack(desktopSpace));

  function updateLayout(updater: (current: DesktopLayoutState) => DesktopLayoutState) {
    const prev = untrack(layoutState);
    const next = updater(prev);
    const restore =
      !next.workspaceVisible &&
      prev.workspaceVisible &&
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

  const openSolo = (slot: SplitPaneSlot, options?: PaneLayoutOptions) =>
    void updateLayout((cur) => openLayoutSolo(cur, slot, options));
  const openBeside = (
    left: SplitPaneSlot,
    right: SplitPaneSlot | null,
    options?: PaneLayoutOptions,
  ) => void updateLayout((cur) => openLayoutBeside(cur, left, right, options));
  const dockChat = (options?: { openOnlyIfClosed?: boolean | undefined }) =>
    void updateLayout((cur) =>
      dockLayoutChat(cur, currentStageSlot(), {
        narrow: untrack(narrowViewport),
        openOnlyIfClosed: options?.openOnlyIfClosed,
      }),
    );
  const closeChat = () =>
    void updateLayout((cur) => closeLayoutPane(cur, "chat", currentStageSlot()));
  const clearStageSplit = () =>
    void updateLayout((cur) => {
      const slot = currentStageSlot();
      return cur.primary === "chat"
        ? openLayoutBeside(cur, "chat", slot)
        : openLayoutSolo(cur, slot);
    });

  function applySplitCompanion(
    companion: SplitPaneSlot | null,
    ownSlot: StagePaneSlot,
    leftSlot?: SplitPaneSlot,
  ) {
    if (companion === "chat") openBeside("chat", ownSlot);
    else if (!companion || companion === ownSlot) openSolo(ownSlot);
    else if (leftSlot === companion) openBeside(companion, ownSlot);
    else openBeside(ownSlot, companion);
  }

  function openDocumentPane(openTab: () => void, options?: OpenDocumentPaneOptions): void;
  function openDocumentPane(
    openTab: () => Promise<void>,
    options?: OpenDocumentPaneOptions,
  ): Promise<void>;
  function openDocumentPane(
    openTab: () => void | Promise<void>,
    options?: OpenDocumentPaneOptions,
  ): void | Promise<void> {
    const nextCompanion = !options?.beside
      ? undefined
      : options.companion !== undefined
        ? options.companion
        : !options.space || desktopSpace() !== options.space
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

  const setActiveMenu = (menu: DesktopMenuOverlay) => {
    setActiveMenuSignal(menu);
    dependencies.setProjectMenuOpen(menu === "project-menu");
  };
  const closeMenus = () => {
    if (untrack(activeMenu) !== "none") setActiveMenu("none");
  };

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

  const FOCUS_SELECTORS: Partial<Record<WorkspaceView, string>> = {
    "ticket-draft": '.ticket-inline-title, [aria-label="Ticket title"]',
    ticket: "article.ticket-document:not([hidden])",
  };

  createChangeEffect(
    () => [workspaceVisible(), activeWorkspaceTab()?.id, workspaceFocusTarget()] as const,
    ([visible, id, requested]) => {
      if (!visible || !id || requested !== id) return;
      return deferEffect(onSettled, (signal) => {
        const panel = document.getElementById("workspace-view-panel");
        if (!panel) return undefined;
        const handoff = () => {
          const tab = activeWorkspaceTab();
          if (signal.aborted || !workspaceVisible() || tab?.id !== id) return;
          const active = document.activeElement;
          const external =
            active instanceof HTMLElement && active !== document.body && active !== workspaceOpener;
          if (panel.contains(active) || activeMenu() !== "none" || external) {
            setWorkspaceFocusTarget(undefined);
            return;
          }
          const selector = FOCUS_SELECTORS[tab.view];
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
    () => {
      const tab = workspaceVisible() ? activeWorkspaceTab() : undefined;
      const titleKey = tab ? LOCALIZED_TAB_TITLES[tab.view] : undefined;
      return [titleKey ? t(titleKey) : tab?.label, dependencies.selectedProject()?.name] as const;
    },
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
      setBackgroundPickerFirstKey(untrack(desktopBackgroundKey));
      setBackgroundPickerExpanded(false);
    },
  );

  return {
    layoutState,
    layout,
    hasPane,
    workspaceVisible,
    setWorkspaceVisible: (value: boolean) =>
      void updateLayout((cur) => {
        if (!value) return openLayoutStageSpace(cur, "board", false);
        const tab = selectedWorkspaceTab(dependencies.currentWorkspaceState());
        return openLayoutStageSpace(cur, defaultStageSlot(resolveDesktopSpace(true, tab)), true);
      }),
    workspaceFocusTarget,
    setWorkspaceFocusTarget,
    activeWorkspaceTab,
    workspaceView,
    desktopSpace,
    agentOpen,
    chatExpanded,
    setAgentOpen(value: boolean | ((previous: boolean) => boolean)) {
      const next = typeof value === "function" ? value(untrack(agentOpen)) : value;
      if (next) dockChat({ openOnlyIfClosed: true });
      else closeChat();
      return next;
    },
    openStageTab: (view: WorkspaceView) =>
      void updateLayout((cur) =>
        openLayoutStageSpace(
          cur,
          view === "ide" ? "ide" : view === "preview" ? "preview" : "document",
          true,
        ),
      ),
    openStageBoard: () => void updateLayout((cur) => openLayoutStageSpace(cur, "board", false)),
    openSolo,
    openBeside,
    swapPanes: () => void updateLayout(swapLayoutPanes),
    dockChat,
    closeChat,
    clearStageSplit,
    applySplitCompanion,
    openDocumentPane,
    narrowSplitPane,
    setNarrowSplitPane: (pane: "primary" | "secondary") =>
      setLayoutState((cur) => (cur.narrowPane === pane ? cur : { ...cur, narrowPane: pane })),
    narrowViewport,
    activeMenu,
    setActiveMenu,
    toggleMenu: (menu: Exclude<DesktopMenuOverlay, "none">) =>
      setActiveMenu(untrack(activeMenu) === menu ? "none" : menu),
    closeMenus,
    projectMenuOpen,
    setProjectMenuOpen(value: boolean | ((previous: boolean) => boolean)) {
      const next = typeof value === "function" ? value(untrack(projectMenuOpen)) : value;
      if (next) setActiveMenu("project-menu");
      else if (untrack(activeMenu) === "project-menu") closeMenus();
      return next;
    },
    captureWorkspaceOpener() {
      if (
        typeof document !== "undefined" &&
        document.activeElement instanceof HTMLElement &&
        document.activeElement !== document.body &&
        !refs.workspaceElement?.contains(document.activeElement)
      )
        workspaceOpener = document.activeElement;
    },
    captureReopenOpener() {
      if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement)
        workspaceOpener = document.activeElement;
    },
    desktopBackgroundKey,
    backgroundSaves,
    backgroundPickerExpanded,
    setBackgroundPickerExpanded,
    backgroundChoices,
    async chooseDesktopBackground(key: DesktopBackgroundKey) {
      const project = dependencies.selectedProject();
      if (
        !project ||
        !dependencies.canManageProject() ||
        backgroundSaves()[project.id] ||
        key === project.desktopBackgroundKey
      )
        return;
      writeCachedDesktopBackground(key, project.id);
      setBackgroundSaves((c) => ({ ...c, [project.id]: true }));
      try {
        await dependencies.planningStore.mutate.projects.setBackground({
          projectId: project.id,
          desktopBackgroundKey: key,
        });
      } catch (cause) {
        dependencies.setError(
          t("desktop.backgroundSaveFailed", {
            project: project.name,
            reason:
              cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.tryAgain"),
          }),
        );
      } finally {
        setBackgroundSaves(({ [project.id]: _cleared, ...rest }) => rest);
      }
    },
    refs,
  };
}
