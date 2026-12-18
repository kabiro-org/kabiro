import type { Accessor, Setter } from "solid-js";
import { createMemo, createSignal, onCleanup, onSettled, untrack } from "solid-js";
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
import { deleteLiveQueryCache } from "../realtime/reads";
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

const isFocusable = (el: HTMLElement | undefined): boolean =>
  Boolean(el?.isConnected && !el.closest("[inert]") && el.getClientRects().length > 0);

function restoreOpenerFocus(opener: HTMLElement | undefined, workspaceVisible: () => boolean) {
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
}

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
const FOCUS_SELECTORS: Partial<Record<WorkspaceView, string>> = {
  "ticket-draft": '.ticket-inline-title, [aria-label="Ticket title"]',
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

export function createKabiroWindowState(dependencies: KabiroWindowStateDependencies) {
  const [layoutState, setLayoutState] = createSignal<DesktopLayoutState>(
    createInitialDesktopLayout(),
  );
  const [activeMenu, setActiveMenu] = createSignal<DesktopMenuOverlay>("none");
  const [narrowViewport, setNarrowViewport] = createSignal(false);
  const [backgroundSaves, setBackgroundSaves] = createSignal<Record<string, boolean>>({});
  const refs: {
    workspaceElement: HTMLElement | undefined;
    desktopElement: HTMLElement | undefined;
  } = {
    workspaceElement: undefined,
    desktopElement: undefined,
  };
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
    let [restore, closed] = [false, false];
    let committed = untrack(layoutState);
    setLayoutState((prev) => {
      const next = updater(prev);
      committed = next;
      if (next === prev) return prev;
      closed = !next.workspaceVisible;
      restore =
        !next.workspaceVisible &&
        prev.workspaceVisible &&
        typeof document !== "undefined" &&
        (Boolean(refs.workspaceElement?.contains(document.activeElement)) ||
          document.activeElement === document.body);
      return next;
    });
    if (closed) setWorkspaceFocusTarget(undefined);
    if (restore) restoreOpenerFocus(workspaceOpener, workspaceVisible);
    return committed;
  }

  const openSolo = (slot: SplitPaneSlot, options?: LayoutOptions) =>
    void updateLayout((cur) => openLayoutSolo(cur, slot, options));
  const openBeside = (left: SplitPaneSlot, right: SplitPaneSlot | null, options?: LayoutOptions) =>
    void updateLayout((cur) => openLayoutBeside(cur, left, right, options));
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
  const applySplitCompanion = (
    companion: SplitPaneSlot | null,
    ownSlot: StagePaneSlot,
    leftSlot?: SplitPaneSlot,
  ) => {
    if (companion === "chat") openBeside("chat", ownSlot);
    else if (!companion || companion === ownSlot) openSolo(ownSlot);
    else
      openBeside(
        leftSlot === companion ? companion : ownSlot,
        leftSlot === companion ? ownSlot : companion,
      );
  };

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
      const target = dependencies.chatTarget?.();
      return [
        titleKey ? t(titleKey) : (tab?.label ?? ""),
        project?.name ?? "",
        project?.id ?? "",
        project?.desktopBackgroundKey ?? "",
        desktopBackgroundKey(),
        dependencies.selectedProjectID() ?? "",
        agentOpen(),
        target?.kind === "ticket" ? target.ticketID : null,
      ] as const;
    },
    ([tab, projectName, projectID, savedKey, activeKey, selectedID, chatOpen, threadTicketID]) => {
      if (typeof document !== "undefined") {
        document.title = [tab, projectName, "Kabiro"].filter(Boolean).join(" · ");
        if (activeKey) document.documentElement.dataset["background"] = activeKey;
      }
      if (savedKey)
        writeCachedDesktopBackground(savedKey as DesktopBackgroundKey, projectID || undefined);
      if (selectedID) dependencies.onPersistDesktopState?.(selectedID, chatOpen, threadTicketID);
    },
  );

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
      void updateLayout((cur) =>
        openLayoutStageSpace(
          cur,
          value
            ? defaultStageSlot(
                resolveDesktopSpace(
                  true,
                  selectedWorkspaceTab(dependencies.currentWorkspaceState()),
                ),
              )
            : "board",
          value,
        ),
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
        setBackgroundSaves(({ [project.id]: _cleared, ...rest }) => rest);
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
}) {
  const { workspaces, windowState, signals, board, conversationState, projectSetup, setupVisible } =
    dependencies.core;
  const setSyncFailure = (key: TranslationKey) => (cause: unknown) =>
    signals.setSyncError(cause instanceof Error ? plainErrorMessage(cause.message) : t(key));
  const clearSelectedTicket = (ticketID: string) => {
    if (signals.selectedTicketID() !== ticketID) return;
    signals.setSelectedTicketID(undefined);
    signals.setDetail(undefined);
    signals.setDelivery(undefined);
    dependencies.agentState.resetAgentView();
  };
  const ensureProposalLoaded = (proposalID?: string) => {
    if (proposalID && !signals.epicProposals()[proposalID]) void dependencies.refreshConversation();
  };
  const openWorkspaceTab = (tab: WorkspaceTab, publish = true) => {
    windowState.captureWorkspaceOpener();
    workspaces.open(tab);
    windowState.openStageTab(tab.view);
    windowState.setWorkspaceFocusTarget(tab.id);
    ensureProposalLoaded(tab.proposalID);
    if (publish) dependencies.publishWorkspaceLocation(tab);
  };
  const openBoard = () => {
    windowState.closeMenus();
    windowState.openStageBoard();
    const projectID = signals.selectedProjectID();
    dependencies.publishLocation(projectID ? { view: "project", projectID } : { view: "home" });
  };
  const loadTicketContext = (ticketID: string, read = true) => {
    const projectID = signals.selectedProjectID();
    const sameTicket = signals.selectedTicketID() === ticketID;
    signals.setSelectedTicketID(ticketID);
    if (!sameTicket) dependencies.agentState.resetAgentView();
    if (!read) return;
    queueMicrotask(() => {
      if (signals.selectedProjectID() !== projectID || signals.selectedTicketID() !== ticketID)
        return;
      if (sameTicket)
        void dependencies
          .refreshTicketDetail(ticketID)
          .catch(setSyncFailure("desktop.errTicketCouldNotLoad"));
      if (signals.assistantTicketID() === ticketID)
        void dependencies
          .refreshConversation(projectID, ticketID)
          .catch(setSyncFailure("desktop.errConversationCouldNotLoad"));
    });
  };

  return {
    openWorkspaceTab,
    upsertBackgroundTab(tab: WorkspaceTab) {
      const prev = selectedWorkspaceTab(workspaces.current());
      workspaces.open(tab);
      if (prev && prev.id !== tab.id) workspaces.activate(prev);
    },
    openBoard,
    openSettings(selection?: {
      scope: "personal" | "project" | "system";
      category: "people" | "security" | "monitoring" | "environment" | "limits";
    }) {
      windowState.closeMenus();
      const created = projectSetup?.created();
      const project = setupVisible()
        ? created
          ? { id: created.projectID, name: created.name }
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
    },
    loadTicketContext,
    activateWorkspaceTab(tab: WorkspaceTab, publish = true) {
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
    },
    discardUnavailableTicket(ticketID: string) {
      const projectID = signals.selectedProjectID();
      if (projectID) deleteLiveQueryCache(`ticket-detail:${projectID}:${ticketID}`);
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
    selectTicket(ticketID: string, fromInbox = false, read = true, publish = true) {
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
    },
    selectProject(projectID: string, fromInbox = false, publish = true) {
      dependencies.clearInboxNavigation(!fromInbox);
      if (!fromInbox) signals.setCrossProjectReturn(undefined);
      if (publish || fromInbox) projectSetup?.show(false);
      dependencies.agentState.resetAgentView();
      const switching = signals.selectedProjectID() !== projectID;
      signals.setChatHistory([]);
      if (switching) signals.setSelectedProjectID(projectID);
      else signals.setChatTarget({ kind: "orchestrator" });
      signals.setSelectedTicketID(undefined);
      windowState.openStageBoard();
      dependencies.resetKnowledge();
      conversationState.replace(undefined);
      queueMicrotask(() => {
        if (signals.selectedProjectID() !== projectID || !windowState.agentOpen()) return;
        void dependencies
          .refreshConversation(projectID, signals.assistantTicketID())
          .catch(setSyncFailure("desktop.errConversationCouldNotLoad"));
      });
      windowState.closeMenus();
      if (publish) dependencies.publishLocation({ view: "project", projectID });
    },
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
