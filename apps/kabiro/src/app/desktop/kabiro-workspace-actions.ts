import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, onSettled } from "solid-js";
import type { EpicProposal } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { Ticket } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { createWorkspaceState } from "../../coding/workspace/state";
import { ticketReference } from "../../planning/projects/contracts";
import type { createProjectSetupInteraction } from "../../platform/setup/panel";
import { plainErrorMessage } from "../../shared/command-error";
import { selectedWorkspaceTab, type WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import type { KabiroLocation } from "../navigation/location";
import type { DesktopProject, ReadTicketDetail, TicketDetail } from "./contracts";
import type { ChatTarget, RuntimeSplitMode, TicketArtifactMode } from "./desktop-space-state";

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
  workspaces: ReturnType<typeof createWorkspaceState>;
  workspaceTabs: () => WorkspaceTab[];
  activeWorkspaceTab: () => WorkspaceTab | undefined;
  workspaceVisible: SourceAccessor<boolean>;
  setWorkspaceVisible: (value: boolean) => void;
  setWorkspaceFocusTarget: Setter<string | undefined>;
  setRuntimeSplit: Setter<RuntimeSplitMode>;
  setTicketArtifactMode: Setter<TicketArtifactMode>;
  dockChatIfExpanded: () => void;
  setNarrowSplitPane: Setter<"primary" | "secondary">;
  captureWorkspaceOpener: () => void;
  captureReopenOpener: () => void;
  closeMenus: () => void;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  setupVisible: () => boolean;
  selectedProject: Accessor<DesktopProject | undefined>;
  selectedProjectID: SourceAccessor<string | undefined>;
  setSelectedProjectID: Setter<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  setSelectedTicketID: Setter<string | undefined>;
  assistantTicketID: () => string | undefined;
  setChatTarget: Setter<ChatTarget>;
  setChatHistory: Setter<ChatTarget[]>;
  setDetail: Setter<TicketDetail | undefined>;
  setDelivery: Setter<DeliveryView | undefined>;
  setConversation: (value: ConversationView | undefined) => void;
  setAgent?: Setter<AgentView>;
  resetAgentView: () => void;
  resetKnowledge: () => void;
  epicProposals: SourceAccessor<Record<string, EpicProposal>>;
  ticketList: Accessor<Ticket[]>;
  setSyncError: Setter<string>;
  bumpTicketReadGeneration: () => void;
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
  createEffect(
    () => dependencies.activeWorkspaceTab()?.proposalID,
    (proposalID) => {
      if (proposalID && !dependencies.epicProposals()[proposalID])
        void dependencies.refreshConversation();
    },
  );

  function openWorkspaceTab(tab: WorkspaceTab, publish = true) {
    dependencies.captureWorkspaceOpener();
    dependencies.dockChatIfExpanded();
    dependencies.workspaces.open(tab);
    dependencies.setWorkspaceVisible(true);
    dependencies.setWorkspaceFocusTarget(tab.id);
    if (tab.view !== "ide" && tab.view !== "preview") {
      dependencies.setRuntimeSplit("none");
    }
    if (publish) dependencies.publishWorkspaceLocation(tab);
  }

  function upsertBackgroundTab(tab: WorkspaceTab) {
    const previous = selectedWorkspaceTab(dependencies.workspaces.current());
    dependencies.workspaces.open(tab);
    if (previous && previous.id !== tab.id) {
      dependencies.workspaces.activate(previous);
    }
  }

  function openBoard() {
    dependencies.closeMenus();
    dependencies.dockChatIfExpanded();
    dependencies.setRuntimeSplit("none");
    dependencies.setWorkspaceVisible(false);
    const projectID = dependencies.selectedProjectID();
    dependencies.publishLocation(projectID ? { view: "project", projectID } : { view: "home" });
  }

  function openSettings(selection?: {
    scope: "personal" | "project" | "system";
    category: "people" | "security" | "monitoring" | "deployTargets" | "environment";
  }) {
    dependencies.closeMenus();
    const setupProject = dependencies.projectSetup?.draft();
    const project = dependencies.setupVisible()
      ? setupProject?.projectID
        ? { id: setupProject.projectID, name: setupProject.name }
        : undefined
      : dependencies.selectedProject();
    const tab = dependencies
      .workspaceTabs()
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
    const projectID = dependencies.selectedProjectID();
    const matchesActiveChatThread = dependencies.assistantTicketID() === ticketID;
    const cached = projectID ? getCachedTicketContext(projectID, ticketID) : undefined;
    dependencies.bumpTicketReadGeneration();
    dependencies.setSelectedTicketID(ticketID);
    if (cached?.detail) {
      dependencies.setDetail(cached.detail);
    } else {
      dependencies.setDetail(undefined);
    }
    if (cached?.agent && dependencies.setAgent) {
      dependencies.setAgent(cached.agent.view);
    } else if (!cached?.agent) {
      dependencies.resetAgentView();
    }
    if (cached?.delivery !== undefined) {
      dependencies.setDelivery(cached.delivery);
    } else {
      dependencies.setDelivery(undefined);
    }
    if (matchesActiveChatThread) {
      if (cached?.conversation !== undefined) {
        dependencies.setConversation(cached.conversation);
      } else {
        dependencies.setConversation(undefined);
      }
    }
    if (!read) return;
    onSettled(() => {
      if (
        dependencies.selectedProjectID() !== projectID ||
        dependencies.selectedTicketID() !== ticketID
      )
        return;
      void dependencies
        .refreshTicketDetail(ticketID)
        .then((fresh) => {
          if (fresh && projectID) {
            updateCachedTicketContext(projectID, ticketID, { detail: fresh });
          }
        })
        .catch((cause) =>
          dependencies.setSyncError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errTicketCouldNotLoad"),
          ),
        );
      if (dependencies.assistantTicketID() === ticketID) {
        void dependencies
          .refreshConversation(projectID, ticketID)
          .catch((cause) =>
            dependencies.setSyncError(
              cause instanceof Error
                ? plainErrorMessage(cause.message)
                : t("desktop.errConversationCouldNotLoad"),
            ),
          );
      }
    });
  }

  function activateWorkspaceTab(tab: WorkspaceTab, publish = true) {
    const reopening = !dependencies.workspaceVisible();
    if (reopening) dependencies.captureReopenOpener();
    dependencies.clearInboxNavigation(true);
    dependencies.dockChatIfExpanded();
    dependencies.workspaces.activate(tab);
    dependencies.setWorkspaceVisible(true);
    if (reopening) dependencies.setWorkspaceFocusTarget(tab.id);
    if (tab.ticketID && tab.ticketID !== dependencies.selectedTicketID()) {
      loadTicketContext(tab.ticketID);
    }
    if (publish) dependencies.publishWorkspaceLocation(tab);
  }

  // An unavailable link keeps its URL and notice, but leaves no blank Ticket window or stray tab.
  function discardUnavailableTicket(ticketID: string) {
    const projectID = dependencies.selectedProjectID();
    if (projectID) evictCachedTicketContext(projectID, ticketID);
    const wasActive = Boolean(
      dependencies.workspaceVisible() &&
        dependencies.activeWorkspaceTab()?.id === `ticket:${ticketID}`,
    );
    const result = dependencies.workspaces.close(`ticket:${ticketID}`);
    if (dependencies.selectedTicketID() === ticketID) {
      dependencies.setSelectedTicketID(undefined);
      dependencies.setDetail(undefined);
      dependencies.setDelivery(undefined);
      dependencies.resetAgentView();
    }
    if (!result?.closed) return;
    if (wasActive || !result.state.tabs.length) {
      dependencies.setRuntimeSplit("none");
      dependencies.setWorkspaceVisible(false);
    }
  }

  function closeWorkspaceTab(tabID: string) {
    const wasVisible = dependencies.workspaceVisible();
    const activeBefore = dependencies.activeWorkspaceTab();
    const closingTab = dependencies.workspaceTabs().find((tab) => tab.id === tabID);
    const wasActive = Boolean(wasVisible && activeBefore?.id === tabID);
    const result = dependencies.workspaces.close(tabID);
    if (!result?.closed) return;
    if (
      closingTab?.view === "ticket" &&
      closingTab.ticketID &&
      dependencies.selectedTicketID() === closingTab.ticketID
    ) {
      dependencies.setSelectedTicketID(undefined);
      dependencies.setDetail(undefined);
      dependencies.setDelivery(undefined);
      dependencies.resetAgentView();
      dependencies.setTicketArtifactMode("document");
    }
    if (!wasActive) return;
    openBoard();
  }

  function selectTicket(ticketID: string, fromInbox = false, read = true, publish = true) {
    dependencies.clearInboxNavigation(!fromInbox);
    dependencies.setInboxFeedbackID(undefined);
    dependencies.setTicketArtifactMode("document");
    dependencies.setNarrowSplitPane("primary");
    const ticket = dependencies.ticketList().find((candidate) => candidate.id === ticketID);
    const retained = dependencies
      .workspaceTabs()
      .find((tab) => tab.view === "ticket" && tab.ticketID === ticketID);
    if (retained && retained.id !== `ticket:${ticketID}`)
      dependencies.workspaces.close(retained.id);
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
    if (publish || fromInbox) dependencies.projectSetup?.show(false);
    dependencies.resetAgentView();
    dependencies.dockChatIfExpanded();
    dependencies.setRuntimeSplit("none");
    dependencies.setTicketArtifactMode("document");
    dependencies.setChatTarget({ kind: "orchestrator" });
    dependencies.setChatHistory([]);
    dependencies.setNarrowSplitPane("primary");
    dependencies.setSelectedProjectID(projectID);
    dependencies.setSelectedTicketID(undefined);
    dependencies.setDetail(undefined);
    dependencies.setWorkspaceVisible(false);
    dependencies.resetKnowledge();
    dependencies.setConversation(undefined);
    onSettled(() => {
      if (dependencies.selectedProjectID() !== projectID) return;
      void dependencies
        .refreshConversation(projectID, undefined)
        .catch((cause) =>
          dependencies.setSyncError(
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errConversationCouldNotLoad"),
          ),
        );
    });
    dependencies.closeMenus();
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
