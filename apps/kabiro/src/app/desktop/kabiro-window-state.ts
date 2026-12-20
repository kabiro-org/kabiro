import type { Accessor, Setter } from "solid-js";
import { createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
import {
  type DesktopBackgroundKey,
  defaultDesktopBackgroundKey,
  isDesktopBackgroundKey,
} from "#domain/interface";
import { ticketReference } from "../../planning/projects/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import {
  type ProjectWorkspaceState,
  selectedWorkspaceTab,
  type WorkspaceTab,
  type WorkspaceView,
} from "../../shared/workspace-tabs";
import { type TranslationKey, t } from "../i18n/client";
import {
  isUuid,
  parseProjectIDFromPath,
  type SettingsRouteCategory,
  type SettingsRouteScope,
} from "../navigation/params";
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

export const desktopBackgrounds = (
  [
    ["seaport-at-sunrise", "A Seaport at Sunrise", "Claude Lorrain", "1674"],
    ["the-harvesters", "The Harvesters", "Pieter Bruegel the Elder", "1565"],
    ["vesuvius-from-portici", "Eruption of Vesuvius", "Joseph Wright of Derby", "c. 1774–1776"],
    ["gulf-of-marseille", "The Gulf of Marseille", "Paul Cézanne", "c. 1885"],
    ["grand-canal-venice", "The Grand Canal, Venice", "Canaletto", "1730s"],
    ["keelmen-by-moonlight", "Keelmen Heaving in Coals by Moonlight", "J. M. W. Turner", "1835"],
  ] as const
).map(([key, title, artist, date]: readonly [DesktopBackgroundKey, string, string, string]) => ({
  key,
  title,
  artist,
  date,
}));

export function readCachedDesktopBackground(projectID?: string): DesktopBackgroundKey | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    for (const key of [
      projectID ? `kabiro:bg:project:${projectID}` : undefined,
      "kabiro:bg:last",
    ]) {
      const value = key ? localStorage.getItem(key) : null;
      if (value && isDesktopBackgroundKey(value)) return value;
    }
  } catch {}
  return undefined;
}

const writeCachedDesktopBackground = (key: DesktopBackgroundKey, projectID?: string) => {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem("kabiro:bg:last", key);
    if (projectID) localStorage.setItem(`kabiro:bg:project:${projectID}`, key);
  } catch {}
};

type DesktopMenuOverlay = "none" | "project-menu" | "profile-menu";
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

export const resolveBesideCompanion = (l: DesktopLayoutState): SplitPaneSlot =>
  l.primary === "chat"
    ? "chat"
    : l.primary === "ide" || l.secondary === "ide"
      ? "ide"
      : l.primary === "preview" || l.secondary === "preview"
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

const applyBackgroundToDOM = (key: DesktopBackgroundKey) => {
  if (typeof document !== "undefined") document.documentElement.dataset["background"] = key;
};

type OpenDocumentPaneOptions = {
  beside?: boolean | undefined;
  space?: DesktopSpaceKind | undefined;
  companion?: SplitPaneSlot | null | undefined;
  leftSlot?: SplitPaneSlot | undefined;
};

export function createKabiroWindowState(deps: {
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
}) {
  const [layoutState, setLayoutState] = createSignal<DesktopLayoutState>(
    createInitialDesktopLayout(),
  );
  const [activeMenu, setActiveMenu] = createSignal<DesktopMenuOverlay>("none");
  const [narrowViewport, setNarrowViewport] = createSignal(false);
  const [savingBg, setSavingBg] = createSignal(false);

  const workspaceVisible = () => layoutState().workspaceVisible;
  const agentOpen = () => layoutState().primary === "chat";
  const activeWorkspaceTab = () =>
    workspaceVisible() ? selectedWorkspaceTab(deps.currentWorkspaceState()) : undefined;
  const desktopSpace = createMemo(() =>
    resolveDesktopSpace(workspaceVisible(), activeWorkspaceTab()),
  );
  const layout = createMemo(() => resolvePaneLayout(layoutState(), desktopSpace()));
  const currentStageSlot = (): StagePaneSlot => defaultStageSlot(untrack(desktopSpace));

  const persistState = (nextChatOpen = untrack(agentOpen), targetOverride?: ChatTarget) => {
    const pid = untrack(deps.selectedProjectID);
    if (!pid) return;
    const target = targetOverride ?? untrack(() => deps.chatTarget?.());
    deps.onPersistDesktopState?.(
      pid,
      nextChatOpen,
      target?.kind === "ticket" ? target.ticketID : null,
    );
  };

  function updateLayout(updater: (cur: DesktopLayoutState) => DesktopLayoutState) {
    let chatChanged = false;
    let committed = untrack(layoutState);
    setLayoutState((prev) => {
      const next = updater(prev);
      committed = next;
      if (next === prev) return prev;
      chatChanged = (next.primary === "chat") !== (prev.primary === "chat");
      return next;
    });
    if (chatChanged) persistState(committed.primary === "chat");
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

  function openDocumentPane(openTab: () => void, options?: OpenDocumentPaneOptions): void;
  function openDocumentPane(
    openTab: () => Promise<void>,
    options?: OpenDocumentPaneOptions,
  ): Promise<void>;
  function openDocumentPane(
    openTab: () => void | Promise<void>,
    options?: OpenDocumentPaneOptions,
  ): void | Promise<void> {
    const companion = !options?.beside
      ? undefined
      : options.companion !== undefined
        ? options.companion
        : !options.space || desktopSpace() !== options.space
          ? resolveBesideCompanion(layoutState())
          : undefined;
    if (companion === undefined) {
      clearStageSplit();
      return openTab();
    }
    const apply = () => open("document", { beside: companion, left: options?.leftSlot });
    const result = openTab();
    return result && typeof result.then === "function" ? result.then(apply) : apply();
  }

  const desktopBackgroundKey = () =>
    deps.selectedProject()?.desktopBackgroundKey ??
    readCachedDesktopBackground(
      deps.selectedProjectID() ??
        (typeof window !== "undefined"
          ? parseProjectIDFromPath(window.location.pathname)
          : undefined),
    ) ??
    defaultDesktopBackgroundKey;

  const syncBackground = (project?: DesktopProject) => {
    applyBackgroundToDOM(project?.desktopBackgroundKey ?? untrack(desktopBackgroundKey));
    if (project?.desktopBackgroundKey)
      writeCachedDesktopBackground(project.desktopBackgroundKey, project.id);
  };

  onSettled(() => {
    syncBackground(untrack(deps.selectedProject));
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

  return {
    layoutState,
    layout,
    hasPane: (slot: SplitPaneSlot) => layout().primary === slot || layout().secondary === slot,
    workspaceVisible,
    activeWorkspaceTab,
    workspaceView: () => activeWorkspaceTab()?.view,
    desktopSpace,
    agentOpen,
    chatExpanded: () => layoutState().primary === "chat" && layoutState().secondary === null,
    setAgentOpen: (value: boolean) => (value ? dockChat({ openOnlyIfClosed: true }) : closeChat()),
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
    clearStageSplit,
    openDocumentPane,
    persistDesktopState: (targetOverride?: ChatTarget) => persistState(undefined, targetOverride),
    syncBackground,
    narrowSplitPane: () => layoutState().narrowPane,
    setNarrowSplitPane: (pane: "primary" | "secondary") =>
      setLayoutState((cur) => (cur.narrowPane === pane ? cur : { ...cur, narrowPane: pane })),
    narrowViewport,
    activeMenu,
    setActiveMenu,
    toggleMenu: (menu: Exclude<DesktopMenuOverlay, "none">) =>
      setActiveMenu(untrack(activeMenu) === menu ? "none" : menu),
    closeMenus: () => {
      if (untrack(activeMenu) !== "none") setActiveMenu("none");
    },
    projectMenuOpen: () => activeMenu() === "project-menu",
    desktopBackgroundKey,
    savingBackground: savingBg,
    async chooseDesktopBackground(key: DesktopBackgroundKey) {
      const project = deps.selectedProject();
      if (
        !project ||
        !deps.canManageProject() ||
        savingBg() ||
        key === project.desktopBackgroundKey
      )
        return;
      applyBackgroundToDOM(key);
      writeCachedDesktopBackground(key, project.id);
      setSavingBg(true);
      try {
        await deps.saveDesktopBackground(project.id, key);
      } catch (cause) {
        deps.setError(
          t("desktop.backgroundSaveFailed", {
            project: project.name,
            reason:
              cause instanceof Error ? plainErrorMessage(cause.message) : t("desktop.tryAgain"),
          }),
        );
      } finally {
        setSavingBg(false);
      }
    },
  };
}

export function createKabiroWorkspaceActions(deps: {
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
  } = deps.core;
  const setSyncFailure = (key: TranslationKey) => (cause: unknown) => {
    setStore((s) => {
      s.syncError = cause instanceof Error ? plainErrorMessage(cause.message) : t(key);
    });
  };
  const ensureProposalLoaded = (id?: string) => {
    if (id && !store.epicProposals[id]) void deps.refreshConversation();
  };
  const openWorkspaceTab = (tab: WorkspaceTab, navigate = true) => {
    workspaces.open(tab);
    windowState.openStageTab(tab.view);
    ensureProposalLoaded(tab.proposalID);
    if (navigate) deps.navigateForTab(tab);
  };
  const openBoard = (navigate = true) => {
    windowState.closeMenus();
    windowState.openStageBoard();
    if (navigate)
      deps.navigateTo(
        store.selectedProjectID
          ? { view: "project", projectID: store.selectedProjectID }
          : { view: "home" },
      );
  };
  const loadTicketContext = (ticketID: string, read = true) => {
    const same = store.selectedTicketID === ticketID;
    setStore((s) => {
      s.selectedTicketID = ticketID;
    });
    if (!same) deps.agentState.resetAgentView();
    if (!read) return;
    if (same)
      void deps
        .refreshTicketDetail(ticketID)
        .catch(setSyncFailure("desktop.errTicketCouldNotLoad"));
    if (assistantTicketID() === ticketID)
      void deps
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
      deps.navigateTo({
        view: "settings",
        ...(project ? { projectID: project.id } : {}),
        ...(selection ?? {}),
      });
    },
    loadTicketContext,
    activateWorkspaceTab(tab: WorkspaceTab, navigate = true) {
      deps.clearInboxNavigation(true);
      workspaces.activate(tab);
      windowState.openStageTab(tab.view);
      if (tab.ticketID && tab.ticketID !== store.selectedTicketID) loadTicketContext(tab.ticketID);
      ensureProposalLoaded(tab.proposalID);
      if (navigate) deps.navigateForTab(tab);
    },
    closeWorkspaceTab(tabID: string) {
      const closing = workspaces.tabs().find((tab) => tab.id === tabID);
      const wasActive =
        windowState.workspaceVisible() && windowState.activeWorkspaceTab()?.id === tabID;
      if (!workspaces.close(tabID)?.closed) return;
      if (
        closing?.view === "ticket" &&
        closing.ticketID &&
        store.selectedTicketID === closing.ticketID
      ) {
        setStore((s) => {
          s.selectedTicketID = undefined;
        });
        setDetail(undefined);
        setDelivery(undefined);
        deps.agentState.resetAgentView();
      }
      if (wasActive) openBoard();
    },
    selectTicket(ticketID: string, fromInbox = false, read = true, navigate = true) {
      deps.clearInboxNavigation(!fromInbox);
      deps.setInboxFeedbackID(undefined);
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
      deps.clearInboxNavigation(!fromInbox);
      if (!fromInbox)
        setStore((s) => {
          s.crossProjectReturn = undefined;
        });
      if (navigate || fromInbox) projectSetup?.show(false);
      deps.agentState.resetAgentView();
      const switching = store.selectedProjectID !== projectID;
      setStore((s) => {
        s.chatHistory = [];
        s.selectedTicketID = undefined;
        if (!switching) s.chatTarget = { kind: "orchestrator" };
      });
      if (switching) setSelectedProjectID(projectID);
      windowState.openStageBoard();
      deps.resetKnowledge();
      conversationState.replace(undefined);
      if (!switching && windowState.agentOpen())
        void deps
          .refreshConversation(projectID, assistantTicketID())
          .catch(setSyncFailure("desktop.errConversationCouldNotLoad"));
      windowState.closeMenus();
      if (navigate) deps.navigateTo({ view: "project", projectID });
    },
  };
}

export const desktopStateStorageKey = (userID: string, projectID: string) =>
  `kabiro:desktop-state:${userID}:${projectID}`;

export function readStoredDesktopState(userID: string, projectID: string) {
  try {
    const p = JSON.parse(
      globalThis.localStorage?.getItem(desktopStateStorageKey(userID, projectID)) ?? "null",
    ) as Record<string, unknown> | null;
    if (
      p &&
      typeof p === "object" &&
      Object.keys(p).every((k) => k === "chatOpen" || k === "activeThreadTicketId") &&
      typeof p["chatOpen"] === "boolean" &&
      (p["activeThreadTicketId"] === null || isUuid(p["activeThreadTicketId"]))
    )
      return {
        chatOpen: p["chatOpen"],
        activeThreadTicketId: p["activeThreadTicketId"] as string | null,
      };
  } catch {}
  return { chatOpen: false, activeThreadTicketId: null as string | null };
}

export function writeStoredDesktopState(
  userID: string,
  projectID: string,
  state: { chatOpen: boolean; activeThreadTicketId: string | null },
) {
  try {
    globalThis.localStorage?.setItem(
      desktopStateStorageKey(userID, projectID),
      JSON.stringify({
        chatOpen: state.chatOpen,
        activeThreadTicketId: state.activeThreadTicketId,
      }),
    );
  } catch {}
}
