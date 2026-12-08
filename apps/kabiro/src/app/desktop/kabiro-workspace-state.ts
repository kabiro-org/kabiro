import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createSignal } from "solid-js";
import type { EpicProposal } from "#domain/conversation/epic-proposal";
import type { WriterView } from "../../agents/agent/contracts";
import type { Change, PersonalTicketDraft, TicketDraft } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import { createKnowledgeState } from "../../planning/knowledge/state";
import type { KabiroNavigation } from "../navigation/router";
import type { PersistedReceipt } from "../preferences/contracts";
import type { createConversationSelection } from "../../agents/project-agent/selection";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { AppPreview, RuntimeAttempt } from "../../coding/runtime/contracts";
import type { createProjectSetupInteraction } from "../../platform/setup/panel";
import type { createWorkspaceState } from "../../coding/workspace/state";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { DesktopMutation, TicketDetail } from "./contracts";
import type { createConversationState } from "./conversation-state";
import type { createKabiroAgentState, ImplementationPreparation } from "./kabiro-agent-state";
import type { createKabiroStudioState } from "./kabiro-desktop-persistence";
import { createKabiroInboxState } from "./kabiro-inbox-state";
import { createKabiroUrlSync } from "./kabiro-url-sync";
import type { createKabiroWindowState } from "./kabiro-window-state";
import { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type { PendingInterviewAnswerState } from "./kabiro-workspace-commands";
import { createDesktopReads } from "./reads";
import type { createDesktopLifecycleGuard } from "./window-state-machine";

export function createKabiroWorkspaceSignals() {
  const [selectedProjectID, setSelectedProjectID] = createSignal<string>();
  const [selectedTicketID, setSelectedTicketID] = createSignal<string>();
  const [chatThreadTicketID, setChatThreadTicketID] = createSignal<string>();
  const [completedReceipts, setCompletedReceipts] = createSignal<PersistedReceipt[]>([]);
  const [epicProposals, setEpicProposals] = createSignal<Record<string, EpicProposal>>({});
  const clarificationOrigins = new Set<string>();
  const assistantTicketID = () => chatThreadTicketID();
  const [ideNavigation, setIDENavigation] = createSignal<ActivityNavigationRequest>();
  const [codingWriter, setCodingWriter] = createSignal<{
    changeID: string;
    view: WriterView | undefined;
  }>();
  const [pendingInterviewAnswer, setPendingInterviewAnswer] =
    createSignal<PendingInterviewAnswerState>();
  const [detail, setDetail] = createSignal<TicketDetail>();
  const [changes, setChanges] = createSignal<Change[]>([]);
  const [attempts, setAttempts] = createSignal<RuntimeAttempt[]>([]);
  const [appPreviews, setAppPreviews] = createSignal<AppPreview[]>([]);
  const [lifecycleProjectID, setLifecycleProjectID] = createSignal<string>();
  const [delivery, setDelivery] = createSignal<DeliveryView>();
  const [syncError, setSyncError] = createSignal("");
  const ticketDrafts = new Map<string, TicketDraft>();
  const personalDrafts = new Map<string, PersonalTicketDraft>();
  const [projectSearchQuery, setProjectSearchQuery] = createSignal("");
  const [boardHistoryOpen, setBoardHistoryOpen] = createSignal(false);
  const [correctionTarget, setCorrectionTarget] = createSignal<string>();
  const [implementationPreparation, setImplementationPreparation] =
    createSignal<ImplementationPreparation>();

  return {
    selectedProjectID,
    setSelectedProjectID,
    selectedTicketID,
    setSelectedTicketID,
    chatThreadTicketID,
    setChatThreadTicketID,
    completedReceipts,
    setCompletedReceipts,
    epicProposals,
    setEpicProposals,
    clarificationOrigins,
    assistantTicketID,
    ideNavigation,
    setIDENavigation,
    codingWriter,
    setCodingWriter,
    pendingInterviewAnswer,
    setPendingInterviewAnswer,
    detail,
    setDetail,
    changes,
    setChanges,
    attempts,
    setAttempts,
    appPreviews,
    setAppPreviews,
    lifecycleProjectID,
    setLifecycleProjectID,
    delivery,
    setDelivery,
    syncError,
    setSyncError,
    ticketDrafts,
    personalDrafts,
    projectSearchQuery,
    setProjectSearchQuery,
    boardHistoryOpen,
    setBoardHistoryOpen,
    correctionTarget,
    setCorrectionTarget,
    implementationPreparation,
    setImplementationPreparation,
  };
}

export function createKabiroProjectPermissions(
  systemManager: () => boolean,
  memberships: ReturnType<typeof createProjectPlanning>["memberships"],
  selectedProjectID: SourceAccessor<string | undefined>,
) {
  const hasProjectPermission = (
    projectID: string | undefined,
    predicate: (member: { projectId: string; role: string; manageProject: boolean }) => boolean,
  ) =>
    systemManager() ||
    Boolean(
      projectID &&
        memberships.data()?.some((member) => member.projectId === projectID && predicate(member)),
    );
  return {
    canManageProject: () =>
      hasProjectPermission(selectedProjectID(), (member) => member.manageProject),
    canDevelopProject: () =>
      hasProjectPermission(selectedProjectID(), (member) => member.role === "developer"),
    canManageSettingsProject: (projectID: string | undefined) =>
      hasProjectPermission(projectID, (member) => member.manageProject),
  };
}

interface KabiroWorkspaceControllerSignals {
  selectedProjectID: SourceAccessor<string | undefined>;
  setSelectedProjectID: Setter<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  setSelectedTicketID: Setter<string | undefined>;
  assistantTicketID: () => string | undefined;
  setChatThreadTicketID: Setter<string | undefined>;
  detail: Accessor<TicketDetail | undefined>;
  setDetail: Setter<TicketDetail | undefined>;
  setDelivery: Setter<DeliveryView | undefined>;
  setChanges: Setter<Change[]>;
  setAttempts: Setter<RuntimeAttempt[]>;
  setAppPreviews: Setter<AppPreview[]>;
  setLifecycleProjectID: Setter<string | undefined>;
  epicProposals: SourceAccessor<Record<string, EpicProposal>>;
  setSyncError: Setter<string>;
  setError: Setter<string>;
}

export interface KabiroWorkspaceControllersDependencies {
  userID: string;
  systemManager: boolean;
  navigation: KabiroNavigation | undefined;
  planning: ReturnType<typeof createProjectPlanning>;
  workspaces: ReturnType<typeof createWorkspaceState>;
  board: ReturnType<typeof createBoardProjection>;
  windowState: ReturnType<typeof createKabiroWindowState>;
  studio: ReturnType<typeof createKabiroStudioState>;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  conversationSelection: ReturnType<typeof createConversationSelection>;
  conversationState: ReturnType<typeof createConversationState>;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  setupVisible: () => boolean;
  canDevelopProject: () => boolean;
  mutate: DesktopMutation;
  lifecycle: ReturnType<typeof createDesktopLifecycleGuard>;
  signals: KabiroWorkspaceControllerSignals;
}

export function createKabiroWorkspaceControllers(
  dependencies: KabiroWorkspaceControllersDependencies,
) {
  const {
    userID,
    systemManager,
    navigation,
    planning,
    workspaces,
    board,
    windowState,
    studio,
    agentState,
    presentation,
    conversationSelection,
    conversationState,
    projectSetup,
    setupVisible,
    canDevelopProject,
    mutate,
    lifecycle,
    signals,
  } = dependencies;

  // Late-bound hook registry avoids temporal-dead-zone forward closures between
  // workspaceActions and the downstream knowledge/reads/inbox/urlSync controllers.
  const hooks: {
    knowledge?: ReturnType<typeof createKnowledgeState>;
    reads?: ReturnType<typeof createDesktopReads>;
    inboxState?: ReturnType<typeof createKabiroInboxState>;
    urlSync?: ReturnType<typeof createKabiroUrlSync>;
  } = {};
  const requireHook = <K extends keyof typeof hooks>(name: K): NonNullable<(typeof hooks)[K]> => {
    const bound = hooks[name];
    if (!bound) throw new Error(`Desktop controller hook "${name}" accessed before wiring`);
    return bound;
  };

  const workspaceActions = createKabiroWorkspaceActions({
    workspaces,
    workspaceTabs: workspaces.tabs,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    workspaceVisible: windowState.workspaceVisible,
    setWorkspaceVisible: windowState.setWorkspaceVisible,
    setWorkspaceFocusTarget: windowState.setWorkspaceFocusTarget,
    setRuntimeSplit: windowState.setRuntimeSplit,
    setTicketArtifactMode: windowState.setTicketArtifactMode,
    setTicketChatOpen: windowState.setTicketChatOpen,
    setNarrowSplitPane: windowState.setNarrowSplitPane,
    captureWorkspaceOpener: windowState.captureWorkspaceOpener,
    captureReopenOpener: windowState.captureReopenOpener,
    closeMenus: windowState.closeMenus,
    projectSetup,
    setupVisible,
    selectedProject: board.selectedProject,
    selectedProjectID: signals.selectedProjectID,
    setSelectedProjectID: signals.setSelectedProjectID,
    selectedTicketID: signals.selectedTicketID,
    setSelectedTicketID: signals.setSelectedTicketID,
    assistantTicketID: signals.assistantTicketID,
    setChatThreadTicketID: signals.setChatThreadTicketID,
    setDetail: signals.setDetail,
    setDelivery: signals.setDelivery,
    setConversation: conversationState.replace,
    resetAgentView: agentState.resetAgentView,
    resetKnowledge: () => requireHook("knowledge").reset(),
    epicProposals: signals.epicProposals,
    ticketList: board.ticketList,
    setSyncError: signals.setSyncError,
    bumpTicketReadGeneration: () => lifecycle.bumpTicketReadGeneration(),
    clearInboxNavigation: (resetQueue) => requireHook("inboxState").clearNavigation(resetQueue),
    setInboxFeedbackID: (value) => requireHook("inboxState").setInboxFeedbackID(value),
    refreshTicketDetail: (ticketID) => requireHook("reads").refreshTicketDetail(ticketID),
    refreshConversation: (projectID, ticketID) =>
      requireHook("reads").refreshConversation(projectID, ticketID),
    publishWorkspaceLocation: (tab) => requireHook("urlSync").publishWorkspaceLocation(tab),
    publishLocation: (destination, replace) =>
      requireHook("urlSync").publishLocation(destination, replace),
  });

  const knowledge = createKnowledgeState({
    projectID: signals.selectedProjectID,
    canDevelop: canDevelopProject,
    tabs: workspaces.tabs,
    openTab: workspaceActions.openWorkspaceTab,
    mutate,
    onError: signals.setError,
  });
  hooks.knowledge = knowledge;

  const reads = createDesktopReads({
    selectedProjectID: signals.selectedProjectID,
    conversation: conversationState.current,
    setChanges: signals.setChanges,
    setAttempts: signals.setAttempts,
    setAppPreviews: signals.setAppPreviews,
    workspaces,
    setLifecycleProjectID: signals.setLifecycleProjectID,
    detail: signals.detail,
    selectedTicketID: signals.selectedTicketID,
    selectedChange: presentation.selectedChange,
    threadChange: presentation.threadChange,
    agentOpen: windowState.agentOpen,
    agentReadFence: agentState.agentReadFence,
    publishAgentView: agentState.publishAgentView,
    setDelivery: signals.setDelivery,
    resetAgentView: agentState.resetAgentView,
    setSyncError: signals.setSyncError,
    assistantTicketID: signals.assistantTicketID,
    assistantSpace: studio.assistantSpace,
    workspaceTabs: workspaces.tabs,
    refreshKnowledge: knowledge.refresh,
    agentActivityRevision: agentState.agentActivityRevision,
    setAgent: agentState.setAgent,
    get ticketReadGeneration() {
      return lifecycle.ticketReadGeneration;
    },
    set ticketReadGeneration(value) {
      lifecycle.ticketReadGeneration = value;
    },
    get workspaceDisposed() {
      return lifecycle.disposed;
    },
    set workspaceDisposed(value) {
      lifecycle.disposed = value;
    },
    setDetail: signals.setDetail,
    conversationReadFence: conversationState,
    assistantKey: conversationSelection.key,
    selectedConversation: conversationSelection.selected,
    setConversation: conversationState.replace,
    acknowledgeConversation: agentState.acknowledgeConversation,
    setError: signals.setError,
    publishConversation: conversationState.publish,
  });
  hooks.reads = reads;

  const inboxState = createKabiroInboxState({
    selectedProjectID: signals.selectedProjectID,
    narrowViewport: windowState.narrowViewport,
    setAgentOpen: windowState.setAgentOpen,
    setSecondaryPane: windowState.setSecondaryPane,
    setChatThreadTicketID: signals.setChatThreadTicketID,
    setConversationSelections: conversationSelection.setSelections,
    setWorkspaceFocusTarget: windowState.setWorkspaceFocusTarget,
    setError: signals.setError,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    selectProject: workspaceActions.selectProject,
    selectTicket: workspaceActions.selectTicket,
    refreshConversation: reads.refreshConversation,
    refreshTicketDetail: reads.refreshTicketDetail,
  });
  hooks.inboxState = inboxState;

  const urlSync = createKabiroUrlSync({
    userID,
    systemManager,
    navigation,
    projects: planning.projects,
    projectWorkspaces: workspaces.states,
    selectedProjectID: signals.selectedProjectID,
    setSelectedProjectID: signals.setSelectedProjectID,
    selectedTicketID: signals.selectedTicketID,
    setSelectedTicketID: signals.setSelectedTicketID,
    detail: signals.detail,
    setDetail: signals.setDetail,
    setConversation: conversationState.replace,
    setChanges: signals.setChanges,
    setAttempts: signals.setAttempts,
    setAppPreviews: signals.setAppPreviews,
    setDelivery: signals.setDelivery,
    resetAgentView: agentState.resetAgentView,
    invalidateConversation: () => conversationState.invalidate(),
    bumpTicketReadGeneration: () => lifecycle.bumpTicketReadGeneration(),
    setWorkspaceVisible: windowState.setWorkspaceVisible,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    workspaceView: windowState.workspaceView,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    updateWorkspaceTab: workspaces.update,
    discardUnavailableTicket: workspaceActions.discardUnavailableTicket,
    selectProject: workspaceActions.selectProject,
    selectTicket: workspaceActions.selectTicket,
    returnToInbox: inboxState.returnToInbox,
    refreshTicketDetail: reads.refreshTicketDetail,
    refreshConversation: reads.refreshConversation,
    projectSetup,
    knowledge,
  });
  hooks.urlSync = urlSync;

  return {
    workspaceActions,
    knowledge,
    reads,
    inboxState,
    urlSync,
  };
}
