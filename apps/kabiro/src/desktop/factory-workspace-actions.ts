import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, onSettled } from "solid-js";
import type { EpicProposal } from "#conversation-domain/epic-proposal";
import type { Ticket } from "../change/contracts";
import { plainErrorMessage } from "../command-error";
import type { DeliveryView } from "../delivery/contracts";
import { t } from "../i18n/client";
import type { FactoryLocation } from "../navigation/location";
import type { ConversationView } from "../project-agent/contracts";
import { ticketReference } from "../projects/ticket-content";
import type { createProjectSetupInteraction } from "../setup/panel";
import type { createWorkspaceState } from "../workspace/state";
import { selectedWorkspaceTab, type WorkspaceTab } from "../workspace-tabs";
import type { DesktopProject, ReadTicketDetail, TicketDetail } from "./contracts";
import type { RuntimeSplitMode, TicketArtifactMode } from "./desktop-space-state";

export interface FactoryWorkspaceActionsDependencies {
  workspaces: ReturnType<typeof createWorkspaceState>;
  workspaceTabs: () => WorkspaceTab[];
  activeWorkspaceTab: () => WorkspaceTab | undefined;
  workspaceVisible: SourceAccessor<boolean>;
  setWorkspaceVisible: (value: boolean) => void;
  setWorkspaceFocusTarget: Setter<string | undefined>;
  setRuntimeSplit: Setter<RuntimeSplitMode>;
  setTicketArtifactMode: Setter<TicketArtifactMode>;
  setTicketChatOpen: Setter<boolean>;
  setNarrowSplitPane: Setter<"primary" | "secondary">;
  captureWorkspaceOpener: () => void;
  captureSettingsOpener: () => void;
  captureReopenOpener: () => void;
  closeMenus: () => void;
  narrowViewport: Accessor<boolean>;
  setAgentOpen: (value: boolean | ((previous: boolean) => boolean)) => boolean;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  setupVisible: () => boolean;
  selectedProject: Accessor<DesktopProject | undefined>;
  selectedProjectID: SourceAccessor<string | undefined>;
  setSelectedProjectID: Setter<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  setSelectedTicketID: Setter<string | undefined>;
  assistantTicketID: () => string | undefined;
  setChatThreadTicketID: Setter<string | undefined>;
  setDetail: Setter<TicketDetail | undefined>;
  setDelivery: Setter<DeliveryView | undefined>;
  setConversation: (value: ConversationView | undefined) => void;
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
    location: Exclude<FactoryLocation, { view: "unavailable" }>,
    replace?: boolean,
  ) => void;
}

export function createFactoryWorkspaceActions(dependencies: FactoryWorkspaceActionsDependencies) {
  createEffect(
    () => dependencies.activeWorkspaceTab()?.proposalID,
    (proposalID) => {
      if (proposalID && !dependencies.epicProposals()[proposalID])
        void dependencies.refreshConversation();
    },
  );

  function openWorkspaceTab(tab: WorkspaceTab, publish = true) {
    dependencies.captureWorkspaceOpener();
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
    dependencies.setRuntimeSplit("none");
    dependencies.setWorkspaceVisible(false);
    const projectID = dependencies.selectedProjectID();
    dependencies.publishLocation(projectID ? { view: "project", projectID } : { view: "home" });
  }

  function openChat(projectID = dependencies.selectedProjectID()) {
    if (!projectID) return;
    dependencies.closeMenus();
    dependencies.setSelectedTicketID(undefined);
    dependencies.setDetail(undefined);
    dependencies.resetAgentView();
    openWorkspaceTab(
      {
        id: `chat:${projectID}`,
        view: "chat",
        label: t("desktop.chat"),
      },
      true,
    );
  }

  function openSettings(selection?: {
    scope: "personal" | "project" | "system";
    category: "people" | "security" | "monitoring";
  }) {
    dependencies.captureSettingsOpener();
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
          id: `settings:${project?.id ?? "factory"}`,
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
    dependencies.bumpTicketReadGeneration();
    dependencies.setSelectedTicketID(ticketID);
    dependencies.setDetail(undefined);
    dependencies.resetAgentView();
    dependencies.setDelivery(undefined);
    if (matchesActiveChatThread) {
      dependencies.setConversation(undefined);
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
      dependencies.setTicketChatOpen(false);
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
      dependencies.setTicketChatOpen(false);
      dependencies.setTicketArtifactMode("document");
    }
    if (!wasActive) return;
    openBoard();
  }

  function selectTicket(
    ticketID: string,
    fromInbox = false,
    read = true,
    publish = true,
    initialArtifactMode: "none" | "document" = "document",
  ) {
    dependencies.clearInboxNavigation(!fromInbox);
    dependencies.setInboxFeedbackID(undefined);
    dependencies.setTicketArtifactMode(initialArtifactMode);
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
    dependencies.setRuntimeSplit("none");
    dependencies.setTicketArtifactMode("document");
    dependencies.setTicketChatOpen(false);
    dependencies.setChatThreadTicketID(undefined);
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
    openChat,
    openSettings,
    loadTicketContext,
    activateWorkspaceTab,
    discardUnavailableTicket,
    closeWorkspaceTab,
    selectTicket,
    selectProject,
  };
}
