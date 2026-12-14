import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import { z } from "zod";
import { type DesktopBackgroundKey, defaultDesktopBackgroundKey } from "#domain/interface";
import { ticketReference } from "../../planning/projects/contracts";
import { createChangeEffect } from "../../shared/change-effect";
import { plainErrorMessage } from "../../shared/command-error";
import {
  type ProjectWorkspaceState,
  selectedWorkspaceTab,
  type WorkspaceTab,
  type WorkspaceView,
} from "../../shared/workspace-tabs";
import { type TranslationKey, t } from "../i18n/client";
import type { KabiroLocation } from "../navigation/location";
import type { PlanningClient } from "../realtime/planning-state";
import { deleteLiveQueryCache } from "../realtime/reads";
import {
  projectIDFromPathname,
  readCachedDesktopBackground,
  writeCachedDesktopBackground,
} from "./artworks";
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
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type {
  DesktopCore,
  DesktopMutation,
  DesktopProject,
  ReadTicketDetail,
} from "./kabiro-workspace-state";

export type DesktopMenuOverlay = "none" | "project-menu" | "profile-menu";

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
  beginModelAvailabilityRead(): number;
  isCurrentModelAvailabilityRead(generation: number): boolean;
  dispose(): void;
}

export function createDesktopLifecycleGuard(): DesktopLifecycleGuard {
  let modelAvailabilityReadGeneration = 0;
  const guard: DesktopLifecycleGuard = {
    disposed: false,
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

export function createDesktopCommandState(
  contextKey: () => string,
  onErrorChange?: (cleanedError: string, dismiss: () => void) => void,
) {
  const [error, setErrorSignal] = createSignal("");
  const [pendingContexts, setPendingContexts] = createSignal<Record<string, number>>({});
  const clear = () => setErrorSignal("");
  const setError: Setter<string> = ((value: string | ((prev: string) => string)) => {
    const resolved = setErrorSignal(value as never);
    onErrorChange?.(resolved ? plainErrorMessage(resolved) : "", clear);
    return resolved;
  }) as Setter<string>;
  onCleanup(() => onErrorChange?.("", clear));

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

  const focusRequestKey = createMemo(() => {
    const id = activeWorkspaceTab()?.id;
    return workspaceVisible() && id && workspaceFocusTarget() === id ? id : "";
  });

  createEffect(focusRequestKey, (id) => {
    if (!id) return;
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
  });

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
    () => {
      const tab = workspaceVisible() ? activeWorkspaceTab() : undefined;
      const titleKey = tab ? LOCALIZED_TAB_TITLES[tab.view] : undefined;
      const project = dependencies.selectedProject();
      return [
        titleKey ? t(titleKey) : (tab?.label ?? ""),
        project?.name ?? "",
        project?.id ?? "",
        project?.desktopBackgroundKey ?? "",
        desktopBackgroundKey(),
      ] as const;
    },
    ([tab, projectName, projectID, savedKey, activeKey]) => {
      if (typeof document !== "undefined") {
        document.title = [tab, projectName, "Kabiro"].filter(Boolean).join(" · ");
        if (activeKey) document.documentElement.dataset["background"] = activeKey;
      }
      if (savedKey)
        writeCachedDesktopBackground(savedKey as DesktopBackgroundKey, projectID || undefined);
    },
  );

  const [backgroundSaves, setBackgroundSaves] = createSignal<Record<string, boolean>>({});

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

export interface KabiroWorkspaceActionsDependencies {
  core: Pick<
    DesktopCore,
    | "workspaces"
    | "windowState"
    | "signals"
    | "board"
    | "conversationState"
    | "projectSetup"
    | "setupVisible"
  >;
  agentState: Pick<ReturnType<typeof createKabiroAgentState>, "resetAgentView">;
  resetKnowledge: () => void;
  clearInboxNavigation: (resetQueue?: boolean) => void;
  setInboxFeedbackID: (value: string | undefined) => void;
  refreshTicketDetail: ReadTicketDetail;
  refreshConversation: (projectID?: string, ticketID?: string) => Promise<unknown>;
  publishWorkspaceLocation: (tab?: WorkspaceTab) => void;
  publishLocation: (
    location: Exclude<KabiroLocation, { view: "unavailable" }>,
    replace?: boolean,
  ) => void;
}

export function createKabiroWorkspaceActions(dependencies: KabiroWorkspaceActionsDependencies) {
  const { workspaces, windowState, signals, board, conversationState, projectSetup, setupVisible } =
    dependencies.core;

  const setSyncFailure = (fallback: () => string) => (cause: unknown) =>
    signals.setSyncError(cause instanceof Error ? plainErrorMessage(cause.message) : fallback());

  function clearSelectedTicket(ticketID: string) {
    if (signals.selectedTicketID() !== ticketID) return;
    signals.setSelectedTicketID(undefined);
    signals.setDetail(undefined);
    signals.setDelivery(undefined);
    dependencies.agentState.resetAgentView();
  }

  const ensureProposalLoaded = (proposalID?: string) => {
    if (proposalID && !signals.epicProposals()[proposalID]) void dependencies.refreshConversation();
  };

  function openWorkspaceTab(tab: WorkspaceTab, publish = true) {
    windowState.captureWorkspaceOpener();
    workspaces.open(tab);
    windowState.openStageTab(tab.view);
    windowState.setWorkspaceFocusTarget(tab.id);
    ensureProposalLoaded(tab.proposalID);
    if (publish) dependencies.publishWorkspaceLocation(tab);
  }

  function upsertBackgroundTab(tab: WorkspaceTab) {
    const previous = selectedWorkspaceTab(workspaces.current());
    workspaces.open(tab);
    if (previous && previous.id !== tab.id) workspaces.activate(previous);
  }

  function openBoard() {
    windowState.closeMenus();
    windowState.openStageBoard();
    const projectID = signals.selectedProjectID();
    dependencies.publishLocation(projectID ? { view: "project", projectID } : { view: "home" });
  }

  function openSettings(selection?: {
    scope: "personal" | "project" | "system";
    category: "people" | "security" | "monitoring" | "environment" | "limits";
  }) {
    windowState.closeMenus();
    const setupProject = projectSetup?.draft();
    const project = setupVisible()
      ? setupProject?.projectID
        ? { id: setupProject.projectID, name: setupProject.name }
        : undefined
      : board.selectedProject();
    const tab = workspaces
      .tabs()
      .find((c) => c.view === "settings" && c.settingsProject?.id === project?.id);
    openWorkspaceTab(
      tab
        ? { ...tab, ...(selection ? { settingsSelection: selection } : {}) }
        : {
            id: `settings:${project?.id ?? "kabiro"}`,
            view: "settings",
            label: t("common.settings"),
            ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
            ...(selection ? { settingsSelection: selection } : {}),
          },
    );
  }

  function loadTicketContext(ticketID: string, read = true) {
    const projectID = signals.selectedProjectID();
    const sameTicket = signals.selectedTicketID() === ticketID;
    signals.setSelectedTicketID(ticketID);
    if (!sameTicket) dependencies.agentState.resetAgentView();
    if (!read) return;
    onSettled(() => {
      if (signals.selectedProjectID() !== projectID || signals.selectedTicketID() !== ticketID)
        return;
      if (sameTicket) {
        void dependencies
          .refreshTicketDetail(ticketID)
          .catch(setSyncFailure(() => t("desktop.errTicketCouldNotLoad")));
      }
      if (signals.assistantTicketID() === ticketID) {
        void dependencies
          .refreshConversation(projectID, ticketID)
          .catch(setSyncFailure(() => t("desktop.errConversationCouldNotLoad")));
      }
    });
  }

  function activateWorkspaceTab(tab: WorkspaceTab, publish = true) {
    const reopening = !windowState.workspaceVisible();
    if (reopening) windowState.captureReopenOpener();
    dependencies.clearInboxNavigation(true);
    workspaces.activate(tab);
    windowState.openStageTab(tab.view);
    if (reopening) windowState.setWorkspaceFocusTarget(tab.id);
    if (tab.ticketID && tab.ticketID !== signals.selectedTicketID())
      loadTicketContext(tab.ticketID);
    ensureProposalLoaded(tab.proposalID);
    if (publish) dependencies.publishWorkspaceLocation(tab);
  }

  function discardUnavailableTicket(ticketID: string) {
    const projectID = signals.selectedProjectID();
    if (projectID) deleteLiveQueryCache(`ticket-detail:${projectID}:${ticketID}`);
    const wasActive = Boolean(
      windowState.workspaceVisible() &&
        windowState.activeWorkspaceTab()?.id === `ticket:${ticketID}`,
    );
    const result = workspaces.close(`ticket:${ticketID}`);
    clearSelectedTicket(ticketID);
    if (result?.closed && (wasActive || !result.state.tabs.length)) windowState.openStageBoard();
  }

  function closeWorkspaceTab(tabID: string) {
    const closingTab = workspaces.tabs().find((tab) => tab.id === tabID);
    const wasActive = Boolean(
      windowState.workspaceVisible() && windowState.activeWorkspaceTab()?.id === tabID,
    );
    const result = workspaces.close(tabID);
    if (!result?.closed) return;
    if (closingTab?.view === "ticket" && closingTab.ticketID)
      clearSelectedTicket(closingTab.ticketID);
    if (wasActive) openBoard();
  }

  function selectTicket(ticketID: string, fromInbox = false, read = true, publish = true) {
    dependencies.clearInboxNavigation(!fromInbox);
    dependencies.setInboxFeedbackID(undefined);
    const ticket = board.ticketList().find((c) => c.id === ticketID);
    const retained = workspaces
      .tabs()
      .find((tab) => tab.view === "ticket" && tab.ticketID === ticketID);
    if (retained && retained.id !== `ticket:${ticketID}`) workspaces.close(retained.id);
    loadTicketContext(ticketID, read);
    openWorkspaceTab(
      {
        id: `ticket:${ticketID}`,
        view: "ticket",
        label: ticket?.title ?? ticketReference(ticketID),
        ticketID,
      },
      publish,
    );
  }

  function selectProject(projectID: string, fromInbox = false, publish = true) {
    dependencies.clearInboxNavigation(!fromInbox);
    if (!fromInbox) signals.setCrossProjectReturn(undefined);
    if (publish || fromInbox) projectSetup?.show(false);
    dependencies.agentState.resetAgentView();
    signals.setChatTarget({ kind: "orchestrator" });
    signals.setChatHistory([]);
    signals.setSelectedProjectID(projectID);
    signals.setSelectedTicketID(undefined);
    windowState.openStageBoard();
    dependencies.resetKnowledge();
    conversationState.replace(undefined);
    onSettled(() => {
      if (signals.selectedProjectID() !== projectID || !windowState.agentOpen()) return;
      void dependencies
        .refreshConversation(projectID, undefined)
        .catch(setSyncFailure(() => t("desktop.errConversationCouldNotLoad")));
    });
    windowState.closeMenus();
    if (publish) dependencies.publishLocation({ view: "project", projectID });
  }

  return {
    openWorkspaceTab,
    upsertBackgroundTab,
    openBoard,
    openSettings,
    loadTicketContext,
    activateWorkspaceTab,
    discardUnavailableTicket,
    closeWorkspaceTab,
    selectTicket,
    selectProject,
  };
}

const desktopStateSchema = z
  .object({ chatOpen: z.boolean(), activeThreadTicketId: z.uuid().nullable() })
  .strict();
export type DesktopState = z.infer<typeof desktopStateSchema>;
const defaultDesktopState: DesktopState = { chatOpen: false, activeThreadTicketId: null };

export const desktopStateStorageKey = (userID: string, projectID: string): string =>
  `kabiro:desktop-state:${userID}:${projectID}`;

export function readStoredDesktopState(userID: string, projectID: string): DesktopState {
  try {
    const raw = globalThis.localStorage?.getItem(desktopStateStorageKey(userID, projectID));
    const parsed = raw ? desktopStateSchema.safeParse(JSON.parse(raw)) : undefined;
    return parsed?.success ? parsed.data : defaultDesktopState;
  } catch {
    return defaultDesktopState;
  }
}

export function writeStoredDesktopState(
  userID: string,
  projectID: string,
  state: DesktopState,
): void {
  try {
    globalThis.localStorage?.setItem(
      desktopStateStorageKey(userID, projectID),
      JSON.stringify({
        chatOpen: state.chatOpen,
        activeThreadTicketId: state.activeThreadTicketId,
      }),
    );
  } catch {
    /* Ignore storage quota, private-mode, or SSR errors. */
  }
}
