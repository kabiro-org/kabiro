import type { Accessor, Setter } from "solid-js";
import { createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import { type DesktopBackgroundKey, defaultDesktopBackgroundKey } from "#domain/interface";
import { ticketReference } from "../../planning/projects/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import {
  type ProjectWorkspaceState,
  selectedWorkspaceTab,
  type WorkspaceTab,
  type WorkspaceView,
} from "../../shared/workspace-tabs";
import { type TranslationKey, t } from "../i18n/client";
import { isUuid, type SettingsRouteCategory, type SettingsRouteScope } from "../navigation/params";
import { queryKeys } from "../realtime/query-keys";
import { useLiveQueryCache } from "../realtime/reads";
import {
  projectIDFromPathname,
  readCachedDesktopBackground,
  writeCachedDesktopBackground,
} from "./artworks";
import {
  type ChatTarget,
  closePane as closeLayoutPane,
  createInitialDesktopLayout,
  type DesktopLayoutState,
  type DesktopSpaceKind,
  defaultStageSlot,
  dockChat as dockLayoutChat,
  type LayoutOptions,
  type OpenSlotMode,
  openLayout,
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

export type DesktopRouteTarget =
  | { view: "home" }
  | { view: "project"; projectID: string }
  | { view: "ticket"; projectID: string; ticketID: string }
  | { view: "system"; projectID: string; tab?: "topology" | "releases" | "signals" | undefined }
  | { view: "knowledge"; projectID: string; pageID?: string | undefined }
  | {
      view: "settings";
      projectID?: string | undefined;
      scope?: SettingsRouteScope | undefined;
      category?: SettingsRouteCategory | undefined;
    };

const isFocusable = (el: HTMLElement | undefined): boolean =>
  Boolean(el?.isConnected && !el.closest("[inert]") && el.getClientRects().length > 0);

const scheduleRestoreOpenerFocus = (
  opener: HTMLElement | undefined,
  workspaceVisible: () => boolean,
) =>
  requestAnimationFrame(() => {
    if (workspaceVisible()) return;
    const label = opener?.getAttribute("aria-label");
    const replacement = label
      ? Array.from(
          document.querySelectorAll<HTMLElement>(`button[aria-label="${CSS.escape(label)}"]`),
        ).find(isFocusable)
      : undefined;
    (isFocusable(opener) ? opener : replacement)?.focus({ preventScroll: true });
  });

export interface DesktopLifecycleGuard {
  disposed: boolean;
  beginModelAvailabilityRead(): number;
  isCurrentModelAvailabilityRead(generation: number): boolean;
  dispose(): void;
}

export function createDesktopLifecycleGuard(): DesktopLifecycleGuard {
  let gen = 0;
  const guard: DesktopLifecycleGuard = {
    disposed: false,
    beginModelAvailabilityRead: () => ++gen,
    isCurrentModelAvailabilityRead: (g) => !guard.disposed && g === gen,
    dispose: () => {
      guard.disposed = true;
    },
  };
  return guard;
}

export const resolveBesideCompanion = (layout: DesktopLayoutState): SplitPaneSlot =>
  layout.primary === "chat"
    ? "chat"
    : layout.primary === "ide" || layout.secondary === "ide"
      ? "ide"
      : layout.primary === "preview" || layout.secondary === "preview"
        ? "preview"
        : "board";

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
      if (isCurrent())
        setError(
          cause instanceof Error
            ? plainErrorMessage(cause.message)
            : t("desktop.errKabiroCommandFailed"),
        );
      return { ok: false };
    } finally {
      setPendingContexts((c) => {
        const remaining = (c[key] ?? 1) - 1;
        if (remaining > 0) return { ...c, [key]: remaining };
        const { [key]: _, ...rest } = c;
        return rest;
      });
    }
  };
  return { error, setError, pendingContexts, mutate };
}

const FOCUS_SELECTORS: Partial<Record<WorkspaceView, string>> = {
  "ticket-draft": ".ticket-inline-title, .ticket-draft-title",
  ticket: "article.ticket-document:not([hidden])",
};

type OpenDocumentPaneOptions = {
  beside?: boolean | undefined;
  space?: DesktopSpaceKind | undefined;
  companion?: SplitPaneSlot | null | undefined;
  leftSlot?: SplitPaneSlot | undefined;
};

export interface KabiroWindowStateDependencies {
  currentWorkspaceState: Accessor<ProjectWorkspaceState | undefined>;
  selectedProjectID: Accessor<string | undefined>;
  selectedProject: Accessor<DesktopProject | undefined>;
  chatTarget?: Accessor<ChatTarget> | undefined;
  canManageProject: () => boolean;
  saveDesktopBackground: (projectId: string, key: DesktopBackgroundKey) => Promise<unknown>;
  setError: Setter<string>;
  onPersistDesktopState?:
    | ((pid: string, chatOpen: boolean, activeThreadTicketId: string | null) => void)
    | undefined;
}

const applyBackgroundToDOM = (key: DesktopBackgroundKey) => {
  if (typeof document !== "undefined") document.documentElement.dataset["background"] = key;
};

export function createKabiroWindowState(dependencies: KabiroWindowStateDependencies) {
  const [layoutState, setLayoutState] = createSignal<DesktopLayoutState>(
    createInitialDesktopLayout(),
  );
  const [activeMenu, setActiveMenu] = createSignal<DesktopMenuOverlay>("none");
  const [narrowViewport, setNarrowViewport] = createSignal(false);
  const [backgroundSaves, setBackgroundSaves] = createSignal<Record<string, boolean>>({});
  const refs: { workspaceElement: HTMLElement | undefined } = { workspaceElement: undefined };
  let workspaceOpener: HTMLElement | undefined;
  let focusFrame = 0;
  const cancelFocus = () => {
    if (focusFrame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(focusFrame);
    focusFrame = 0;
  };
  onCleanup(cancelFocus);

  const workspaceVisible = () => layoutState().workspaceVisible;
  const agentOpen = () => layoutState().primary === "chat";
  const activeWorkspaceTab = () =>
    workspaceVisible() ? selectedWorkspaceTab(dependencies.currentWorkspaceState()) : undefined;
  const desktopSpace = createMemo(() =>
    resolveDesktopSpace(workspaceVisible(), activeWorkspaceTab()),
  );
  const layout = createMemo(() => resolvePaneLayout(layoutState(), desktopSpace()));
  const currentStageSlot = (): StagePaneSlot => defaultStageSlot(untrack(desktopSpace));

  const persistCurrentDesktopState = (
    nextChatOpen = untrack(agentOpen),
    targetOverride?: ChatTarget,
  ) => {
    const pid = untrack(dependencies.selectedProjectID);
    if (!pid) return;
    const target = targetOverride ?? untrack(() => dependencies.chatTarget?.());
    dependencies.onPersistDesktopState?.(
      pid,
      nextChatOpen,
      target?.kind === "ticket" ? target.ticketID : null,
    );
  };

  function setWorkspaceFocusTarget(id: string | undefined) {
    cancelFocus();
    if (!id || typeof document === "undefined" || typeof requestAnimationFrame !== "function")
      return;
    focusFrame = requestAnimationFrame(() => {
      focusFrame = 0;
      const tab = untrack(activeWorkspaceTab);
      const panel =
        untrack(workspaceVisible) && tab?.id === id
          ? document.getElementById("workspace-view-panel")
          : null;
      if (!panel || !tab) return;
      const active = document.activeElement;
      const external =
        active instanceof HTMLElement && active !== document.body && active !== workspaceOpener;
      if (panel.contains(active) || untrack(activeMenu) !== "none" || external) return;
      const sel = FOCUS_SELECTORS[tab.view];
      const target = sel ? panel.querySelector<HTMLElement>(sel) : panel;
      if (target && !target.closest("[inert]")) target.focus({ preventScroll: true });
    });
  }

  function updateLayout(updater: (cur: DesktopLayoutState) => DesktopLayoutState) {
    let [restore, closed, chatChanged] = [false, false, false];
    let committed = untrack(layoutState);
    setLayoutState((prev) => {
      const next = updater(prev);
      committed = next;
      if (next === prev) return prev;
      chatChanged = (next.primary === "chat") !== (prev.primary === "chat");
      closed = !next.workspaceVisible;
      restore =
        !next.workspaceVisible &&
        prev.workspaceVisible &&
        typeof document !== "undefined" &&
        (Boolean(refs.workspaceElement?.contains(document.activeElement)) ||
          document.activeElement === document.body);
      return next;
    });
    if (chatChanged) persistCurrentDesktopState(committed.primary === "chat");
    if (closed) setWorkspaceFocusTarget(undefined);
    if (restore) focusFrame = scheduleRestoreOpenerFocus(workspaceOpener, workspaceVisible);
    return committed;
  }

  const open = (slot: SplitPaneSlot, mode: OpenSlotMode = "solo", options?: LayoutOptions) =>
    void updateLayout((cur) => openLayout(cur, slot, mode, options));
  const dockChat = (options?: { openOnlyIfClosed?: boolean | undefined }) =>
    void updateLayout((cur) =>
      dockLayoutChat(cur, currentStageSlot(), {
        narrow: untrack(narrowViewport),
        openOnlyIfClosed: options?.openOnlyIfClosed,
      }),
    );
  const closeChat = () =>
    void updateLayout((cur) => closeLayoutPane(cur, "chat", currentStageSlot()));
  const clearStageSplit = () => open(currentStageSlot(), "stage");
  const applySplitCompanion = (
    companion: SplitPaneSlot | null,
    ownSlot: StagePaneSlot,
    leftSlot?: SplitPaneSlot,
  ) => open(ownSlot, { beside: companion, left: leftSlot });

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
    if (result && typeof result.then === "function")
      return result.then(() => applySplitCompanion(nextCompanion, "document", options?.leftSlot));
    applySplitCompanion(nextCompanion, "document", options?.leftSlot);
  }

  const desktopBackgroundKey = () =>
    dependencies.selectedProject()?.desktopBackgroundKey ??
    readCachedDesktopBackground(
      dependencies.selectedProjectID() ??
        (typeof window !== "undefined"
          ? projectIDFromPathname(window.location.pathname)
          : undefined),
    ) ??
    defaultDesktopBackgroundKey;

  const syncBackground = (project?: DesktopProject) => {
    applyBackgroundToDOM(project?.desktopBackgroundKey ?? untrack(desktopBackgroundKey));
    if (project?.desktopBackgroundKey)
      writeCachedDesktopBackground(project.desktopBackgroundKey, project.id);
  };

  onSettled(() => {
    syncBackground(untrack(dependencies.selectedProject));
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

  const closeMenus = () => {
    if (untrack(activeMenu) !== "none") setActiveMenu("none");
  };
  const projectMenuOpen = () => activeMenu() === "project-menu";

  return {
    layoutState,
    layout,
    hasPane: (slot: SplitPaneSlot) => layout().primary === slot || layout().secondary === slot,
    workspaceVisible,
    setWorkspaceVisible: (value: boolean) =>
      open(
        value
          ? defaultStageSlot(
              resolveDesktopSpace(true, selectedWorkspaceTab(dependencies.currentWorkspaceState())),
            )
          : "board",
        "stage",
        { workspaceVisible: value },
      ),
    setWorkspaceFocusTarget,
    activeWorkspaceTab,
    workspaceView: () => activeWorkspaceTab()?.view,
    desktopSpace,
    agentOpen,
    chatExpanded: () => layoutState().primary === "chat" && layoutState().secondary === null,
    setAgentOpen(value: boolean | ((prev: boolean) => boolean)) {
      const next = typeof value === "function" ? value(untrack(agentOpen)) : value;
      if (next) dockChat({ openOnlyIfClosed: true });
      else closeChat();
      return next;
    },
    openStageTab: (view: WorkspaceView) =>
      open(view === "ide" ? "ide" : view === "preview" ? "preview" : "document", "stage", {
        workspaceVisible: true,
      }),
    openStageBoard: () => open("board", "stage", { workspaceVisible: false }),
    open,
    openSolo: (slot: SplitPaneSlot, options?: LayoutOptions) => open(slot, "solo", options),
    openBeside: (left: SplitPaneSlot, right: SplitPaneSlot | null, options?: LayoutOptions) =>
      open(left, { beside: right }, options),
    swapPanes: () => void updateLayout(swapLayoutPanes),
    dockChat,
    closeChat,
    toggleChat: () => (untrack(agentOpen) ? closeChat() : dockChat()),
    clearStageSplit,
    applySplitCompanion,
    openDocumentPane,
    persistDesktopState: (targetOverride?: ChatTarget) =>
      persistCurrentDesktopState(undefined, targetOverride),
    syncBackground,
    narrowSplitPane: () => layoutState().narrowPane,
    setNarrowSplitPane: (pane: "primary" | "secondary") =>
      setLayoutState((cur) => (cur.narrowPane === pane ? cur : { ...cur, narrowPane: pane })),
    narrowViewport,
    activeMenu,
    setActiveMenu,
    toggleMenu: (menu: Exclude<DesktopMenuOverlay, "none">) =>
      setActiveMenu(untrack(activeMenu) === menu ? "none" : menu),
    closeMenus,
    projectMenuOpen,
    setProjectMenuOpen(value: boolean | ((prev: boolean) => boolean)) {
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
      applyBackgroundToDOM(key);
      writeCachedDesktopBackground(key, project.id);
      setBackgroundSaves((c) => ({ ...c, [project.id]: true }));
      try {
        await dependencies.saveDesktopBackground(project.id, key);
      } catch (cause) {
        dependencies.setError(
          t("desktop.backgroundSaveFailed", {
            project: project.name,
            reason:
              cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.tryAgain"),
          }),
        );
      } finally {
        setBackgroundSaves(({ [project.id]: _, ...rest }) => rest);
      }
    },
    refs,
  };
}

export function createKabiroWorkspaceActions(dependencies: {
  core: Pick<
    DesktopCore,
    | "workspaces"
    | "windowState"
    | "store"
    | "setStore"
    | "setSelectedProjectID"
    | "assistantTicketID"
    | "setDetail"
    | "setDelivery"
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
  navigateTo: (target: DesktopRouteTarget, replace?: boolean) => void;
  navigateForTab: (tab?: WorkspaceTab) => void;
}) {
  const {
    workspaces,
    windowState,
    store,
    setStore,
    setSelectedProjectID,
    assistantTicketID,
    setDetail,
    setDelivery,
    board,
    conversationState,
    projectSetup,
    setupVisible,
  } = dependencies.core;
  const readCache = useLiveQueryCache();
  const setSyncFailure = (key: TranslationKey) => (cause: unknown) =>
    setStore((s) => {
      s.syncError = cause instanceof Error ? plainErrorMessage(cause.message) : t(key);
    });
  const clearSelectedTicket = (ticketID: string) => {
    if (store.selectedTicketID !== ticketID) return;
    setStore((s) => {
      s.selectedTicketID = undefined;
    });
    setDetail(undefined);
    setDelivery(undefined);
    dependencies.agentState.resetAgentView();
  };
  const ensureProposalLoaded = (proposalID?: string) => {
    if (proposalID && !store.epicProposals[proposalID]) void dependencies.refreshConversation();
  };
  const openWorkspaceTab = (tab: WorkspaceTab, navigate = true) => {
    windowState.captureWorkspaceOpener();
    workspaces.open(tab);
    windowState.openStageTab(tab.view);
    windowState.setWorkspaceFocusTarget(tab.id);
    ensureProposalLoaded(tab.proposalID);
    if (navigate) dependencies.navigateForTab(tab);
  };
  const openBoard = (navigate = true) => {
    windowState.closeMenus();
    windowState.openStageBoard();
    if (navigate)
      dependencies.navigateTo(
        store.selectedProjectID
          ? { view: "project", projectID: store.selectedProjectID }
          : { view: "home" },
      );
  };
  const loadTicketContext = (ticketID: string, read = true) => {
    const sameTicket = store.selectedTicketID === ticketID;
    setStore((s) => {
      s.selectedTicketID = ticketID;
    });
    if (!sameTicket) dependencies.agentState.resetAgentView();
    if (!read) return;
    if (sameTicket)
      void dependencies
        .refreshTicketDetail(ticketID)
        .catch(setSyncFailure("desktop.errTicketCouldNotLoad"));
    if (assistantTicketID() === ticketID)
      void dependencies
        .refreshConversation(store.selectedProjectID, ticketID)
        .catch(setSyncFailure("desktop.errConversationCouldNotLoad"));
  };

  return {
    openWorkspaceTab,
    upsertBackgroundTab(tab: WorkspaceTab) {
      const prev = selectedWorkspaceTab(workspaces.current());
      workspaces.open(tab);
      if (prev && prev.id !== tab.id) workspaces.activate(prev);
    },
    openBoard,
    openSettings(selection?: { scope: SettingsRouteScope; category: SettingsRouteCategory }) {
      windowState.closeMenus();
      const created = projectSetup?.created();
      const project = setupVisible()
        ? created
          ? { id: created.projectID, name: created.name }
          : undefined
        : board.selectedProject();
      openWorkspaceTab(
        {
          id: `settings:${project?.id ?? "kabiro"}`,
          view: "settings",
          label: t("common.settings"),
          ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
          ...(selection ? { settingsSelection: selection } : {}),
        },
        false,
      );
      dependencies.navigateTo({
        view: "settings",
        ...(project ? { projectID: project.id } : {}),
        ...(selection ? { scope: selection.scope, category: selection.category } : {}),
      });
    },
    loadTicketContext,
    activateWorkspaceTab(tab: WorkspaceTab, navigate = true) {
      const reopening = !windowState.workspaceVisible();
      if (reopening) windowState.captureReopenOpener();
      dependencies.clearInboxNavigation(true);
      workspaces.activate(tab);
      windowState.openStageTab(tab.view);
      if (reopening) windowState.setWorkspaceFocusTarget(tab.id);
      if (tab.ticketID && tab.ticketID !== store.selectedTicketID) loadTicketContext(tab.ticketID);
      ensureProposalLoaded(tab.proposalID);
      if (navigate) dependencies.navigateForTab(tab);
    },
    discardUnavailableTicket(ticketID: string) {
      if (store.selectedProjectID)
        readCache?.delete(queryKeys.ticketDetail(store.selectedProjectID, ticketID));
      const wasActive = Boolean(
        windowState.workspaceVisible() &&
          windowState.activeWorkspaceTab()?.id === `ticket:${ticketID}`,
      );
      const result = workspaces.close(`ticket:${ticketID}`);
      clearSelectedTicket(ticketID);
      if (result?.closed && (wasActive || !result.state.tabs.length)) windowState.openStageBoard();
    },
    closeWorkspaceTab(tabID: string) {
      const closingTab = workspaces.tabs().find((tab) => tab.id === tabID);
      const wasActive = Boolean(
        windowState.workspaceVisible() && windowState.activeWorkspaceTab()?.id === tabID,
      );
      if (!workspaces.close(tabID)?.closed) return;
      if (closingTab?.view === "ticket" && closingTab.ticketID)
        clearSelectedTicket(closingTab.ticketID);
      if (wasActive) openBoard();
    },
    selectTicket(ticketID: string, fromInbox = false, read = true, navigate = true) {
      dependencies.clearInboxNavigation(!fromInbox);
      dependencies.setInboxFeedbackID(undefined);
      const retained = workspaces
        .tabs()
        .find((tab) => tab.view === "ticket" && tab.ticketID === ticketID);
      if (retained && retained.id !== `ticket:${ticketID}`) workspaces.close(retained.id);
      loadTicketContext(ticketID, read);
      openWorkspaceTab(
        {
          id: `ticket:${ticketID}`,
          view: "ticket",
          label: board.ticketIndex().byID.get(ticketID)?.title ?? ticketReference(ticketID),
          ticketID,
        },
        navigate,
      );
    },
    selectProject(projectID: string, fromInbox = false, navigate = true) {
      dependencies.clearInboxNavigation(!fromInbox);
      if (!fromInbox)
        setStore((s) => {
          s.crossProjectReturn = undefined;
        });
      if (navigate || fromInbox) projectSetup?.show(false);
      dependencies.agentState.resetAgentView();
      const switching = store.selectedProjectID !== projectID;
      setStore((s) => {
        s.chatHistory = [];
        s.selectedTicketID = undefined;
        if (!switching) s.chatTarget = { kind: "orchestrator" };
      });
      if (switching) setSelectedProjectID(projectID);
      windowState.openStageBoard();
      dependencies.resetKnowledge();
      conversationState.replace(undefined);
      if (!switching && windowState.agentOpen())
        void dependencies
          .refreshConversation(projectID, assistantTicketID())
          .catch(setSyncFailure("desktop.errConversationCouldNotLoad"));
      windowState.closeMenus();
      if (navigate) dependencies.navigateTo({ view: "project", projectID });
    },
  };
}

export type DesktopState = { chatOpen: boolean; activeThreadTicketId: string | null };
const defaultDesktopState: DesktopState = { chatOpen: false, activeThreadTicketId: null };
export const desktopStateStorageKey = (userID: string, projectID: string) =>
  `kabiro:desktop-state:${userID}:${projectID}`;

export function readStoredDesktopState(userID: string, projectID: string): DesktopState {
  try {
    const parsed = JSON.parse(
      globalThis.localStorage?.getItem(desktopStateStorageKey(userID, projectID)) ?? "null",
    ) as Record<string, unknown> | null;
    if (
      parsed &&
      typeof parsed === "object" &&
      Object.keys(parsed).every((k) => k === "chatOpen" || k === "activeThreadTicketId") &&
      typeof parsed["chatOpen"] === "boolean" &&
      (parsed["activeThreadTicketId"] === null || isUuid(parsed["activeThreadTicketId"]))
    )
      return {
        chatOpen: parsed["chatOpen"],
        activeThreadTicketId: parsed["activeThreadTicketId"] as string | null,
      };
  } catch {
    /* Fall back to default state. */
  }
  return defaultDesktopState;
}

export function writeStoredDesktopState(userID: string, projectID: string, state: DesktopState) {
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
