import { createEffect, onSettled } from "solid-js";
import type { AgentView } from "../../agents/agent/contracts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import { ticketReference } from "../../planning/projects/contracts";
import { plainErrorMessage } from "../../shared/command-error";
import { selectedWorkspaceTab, type WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import type { KabiroLocation } from "../navigation/location";
import type { ReadTicketDetail, TicketDetail } from "./contracts";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopCore } from "./kabiro-workspace-state";

interface CachedTicketContext {
  detail?: TicketDetail | undefined;
  conversation?: ConversationView | undefined;
  delivery?: DeliveryView | undefined;
  agent?: { changeID: string; view: AgentView } | undefined;
}

const TICKET_CONTEXT_CACHE_MAX = 24;
const ticketContextCache = new Map<string, CachedTicketContext>();

function ticketContextCacheKey(projectID: string, ticketID: string): string {
  return `${projectID}:${ticketID}`;
}

export function getCachedTicketContext(
  projectID: string,
  ticketID: string,
): CachedTicketContext | undefined {
  const key = ticketContextCacheKey(projectID, ticketID);
  const entry = ticketContextCache.get(key);
  if (!entry) return undefined;
  ticketContextCache.delete(key);
  ticketContextCache.set(key, entry);
  return entry;
}

export function updateCachedTicketContext(
  projectID: string,
  ticketID: string,
  patch: Partial<CachedTicketContext>,
): void {
  const key = ticketContextCacheKey(projectID, ticketID);
  const existing = ticketContextCache.get(key);
  if (existing) ticketContextCache.delete(key);
  else if (ticketContextCache.size >= TICKET_CONTEXT_CACHE_MAX) {
    const oldest = ticketContextCache.keys().next().value;
    if (oldest !== undefined) ticketContextCache.delete(oldest);
  }
  ticketContextCache.set(key, { ...existing, ...patch });
}

function evictCachedTicketContext(projectID: string, ticketID: string): void {
  ticketContextCache.delete(ticketContextCacheKey(projectID, ticketID));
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
    | "lifecycle"
  >;
  agentState: Pick<ReturnType<typeof createKabiroAgentState>, "resetAgentView"> & {
    setAgent?: ReturnType<typeof createKabiroAgentState>["setAgent"];
  };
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
  const {
    workspaces,
    windowState,
    signals,
    board,
    conversationState,
    projectSetup,
    setupVisible,
    lifecycle,
  } = dependencies.core;

  createEffect(
    () => windowState.activeWorkspaceTab()?.proposalID,
    (proposalID) => {
      if (proposalID && !signals.epicProposals()[proposalID])
        void dependencies.refreshConversation();
    },
  );

  function openWorkspaceTab(tab: WorkspaceTab, publish = true) {
    windowState.captureWorkspaceOpener();
    workspaces.open(tab);
    windowState.openStageTab(tab.view);
    windowState.setWorkspaceFocusTarget(tab.id);
    if (publish) dependencies.publishWorkspaceLocation(tab);
  }

  function upsertBackgroundTab(tab: WorkspaceTab) {
    const previous = selectedWorkspaceTab(workspaces.current());
    workspaces.open(tab);
    if (previous && previous.id !== tab.id) {
      workspaces.activate(previous);
    }
  }

  function openBoard() {
    windowState.closeMenus();
    windowState.openStageBoard();
    const projectID = signals.selectedProjectID();
    dependencies.publishLocation(projectID ? { view: "project", projectID } : { view: "home" });
  }

  function openSettings(selection?: {
    scope: "personal" | "project" | "system";
    category: "people" | "security" | "monitoring" | "environment";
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
      .find(
        (candidate) =>
          candidate.view === "settings" && candidate.settingsProject?.id === project?.id,
      );
    const target: WorkspaceTab = tab
      ? {
          ...tab,
          ...(selection ? { settingsSelection: selection } : {}),
        }
      : {
          id: `settings:${project?.id ?? "kabiro"}`,
          view: "settings",
          label: t("common.settings"),
          ...(project ? { settingsProject: { id: project.id, name: project.name } } : {}),
          ...(selection ? { settingsSelection: selection } : {}),
        };
    openWorkspaceTab(target);
  }

  function loadTicketContext(ticketID: string, read = true) {
    const projectID = signals.selectedProjectID();
    const matchesActiveChatThread = signals.assistantTicketID() === ticketID;
    const cached = projectID ? getCachedTicketContext(projectID, ticketID) : undefined;
    lifecycle.bumpTicketReadGeneration();
    signals.setSelectedTicketID(ticketID);
    signals.setDetail(cached?.detail);
    if (cached?.agent && dependencies.agentState.setAgent) {
      dependencies.agentState.setAgent(cached.agent.view);
    } else if (!cached?.agent) {
      dependencies.agentState.resetAgentView();
    }
    signals.setDelivery(cached?.delivery);
    if (matchesActiveChatThread) {
      conversationState.replace(cached?.conversation);
    }
    if (!read) return;
    onSettled(() => {
      if (signals.selectedProjectID() !== projectID || signals.selectedTicketID() !== ticketID)
        return;
      void dependencies
        .refreshTicketDetail(ticketID)
        .then((fresh) => {
          if (fresh && projectID) {
            updateCachedTicketContext(projectID, ticketID, { detail: fresh });
          }
        })
        .catch((cause) =>
          signals.setSyncError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errTicketCouldNotLoad"),
          ),
        );
      if (signals.assistantTicketID() === ticketID) {
        void dependencies
          .refreshConversation(projectID, ticketID)
          .catch((cause) =>
            signals.setSyncError(
              cause instanceof Error
                ? plainErrorMessage(cause.message)
                : t("desktop.errConversationCouldNotLoad"),
            ),
          );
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
    if (tab.ticketID && tab.ticketID !== signals.selectedTicketID()) {
      loadTicketContext(tab.ticketID);
    }
    if (publish) dependencies.publishWorkspaceLocation(tab);
  }

  // An unavailable link keeps its URL and notice, but leaves no blank Ticket window or stray tab.
  function discardUnavailableTicket(ticketID: string) {
    const projectID = signals.selectedProjectID();
    if (projectID) evictCachedTicketContext(projectID, ticketID);
    const wasActive = Boolean(
      windowState.workspaceVisible() &&
        windowState.activeWorkspaceTab()?.id === `ticket:${ticketID}`,
    );
    const result = workspaces.close(`ticket:${ticketID}`);
    if (signals.selectedTicketID() === ticketID) {
      signals.setSelectedTicketID(undefined);
      signals.setDetail(undefined);
      signals.setDelivery(undefined);
      dependencies.agentState.resetAgentView();
    }
    if (!result?.closed) return;
    if (wasActive || !result.state.tabs.length) {
      windowState.openStageBoard();
    }
  }

  function closeWorkspaceTab(tabID: string) {
    const wasVisible = windowState.workspaceVisible();
    const activeBefore = windowState.activeWorkspaceTab();
    const closingTab = workspaces.tabs().find((tab) => tab.id === tabID);
    const wasActive = Boolean(wasVisible && activeBefore?.id === tabID);
    const result = workspaces.close(tabID);
    if (!result?.closed) return;
    if (
      closingTab?.view === "ticket" &&
      closingTab.ticketID &&
      signals.selectedTicketID() === closingTab.ticketID
    ) {
      signals.setSelectedTicketID(undefined);
      signals.setDetail(undefined);
      signals.setDelivery(undefined);
      dependencies.agentState.resetAgentView();
    }
    if (!wasActive) return;
    openBoard();
  }

  function selectTicket(ticketID: string, fromInbox = false, read = true, publish = true) {
    dependencies.clearInboxNavigation(!fromInbox);
    dependencies.setInboxFeedbackID(undefined);
    const ticket = board.ticketList().find((candidate) => candidate.id === ticketID);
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
    signals.setDetail(undefined);
    windowState.openStageBoard();
    dependencies.resetKnowledge();
    conversationState.replace(undefined);
    onSettled(() => {
      if (signals.selectedProjectID() !== projectID || !windowState.agentOpen()) return;
      void dependencies
        .refreshConversation(projectID, undefined)
        .catch((cause) =>
          signals.setSyncError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errConversationCouldNotLoad"),
          ),
        );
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
