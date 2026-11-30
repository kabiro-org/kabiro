import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createMemo, onSettled } from "solid-js";
import type { EpicProposal } from "#conversation-domain/epic-proposal";
import type { FactoryZeroContext, FactoryZeroSchema } from "#zero-schema";
import type { useZero } from "#zero-solid";
import type { UserProfileSnapshot } from "../access/profile-settings";
import type { WriterView } from "../agent/contracts";
import type { Change, PersonalTicketDraft, TicketDraft } from "../change/contracts";
import type { DeliveryView } from "../delivery/contracts";
import type { ActivityNavigationRequest } from "../ide-messages";
import type { InboxItem } from "../inbox/contracts";
import type { createKnowledgeState } from "../knowledge/state";
import type { FactoryNavigation } from "../navigation/router";
import type { PersistedReceipt } from "../preferences/contracts";
import type { createConversationSelection } from "../project-agent/selection";
import type { createProjectPlanning } from "../projects/planning";
import { ticketReference } from "../projects/ticket-content";
import type { AppPreview, RuntimeAttempt } from "../runtime/contracts";
import type { createProjectSetupInteraction } from "../setup/panel";
import type { createWorkspaceState } from "../workspace/state";
import type { AssistantPanelModel } from "./assistant-panel";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { createCodingCommands } from "./coding-commands";
import type { DesktopMutation, FactoryDesktopProps, TicketDetail } from "./contracts";
import type { createConversationCommands } from "./conversation-commands";
import type { createConversationState } from "./conversation-state";
import { createDesktopSpaceActions } from "./desktop-space-actions";
import { resolveSplitLayout, type SplitPaneSlot } from "./desktop-space-state";
import type { DocumentWindowModel } from "./document-window-model";
import type { createFactoryAgentState, ImplementationPreparation } from "./factory-agent-state";
import type { createFactoryInboxState } from "./factory-inbox-state";
import type { createFactoryUrlSync } from "./factory-url-sync";
import { commitZeroMutation, type createFactoryWindowState } from "./factory-window-state";
import type { createFactoryWorkspaceActions } from "./factory-workspace-actions";
import type { ProjectBoardModel } from "./project-board";
import type { createProjectCommands } from "./project-commands";
import type { createDesktopReads } from "./reads";
import type { createRuntimeNavigation } from "./runtime-navigation";
import type { createTicketCommands } from "./ticket-commands";
import type { OpenTicketPill, TopDockModel } from "./top-dock";

export interface FactoryViewModelsDependencies {
  bootstrap: FactoryDesktopProps;
  userProfile?: Accessor<UserProfileSnapshot>;
  onProfileSaved?: (profile: UserProfileSnapshot) => void;
  completedReceipts?: Accessor<readonly PersistedReceipt[]>;
  recordCompletedReceipt?: (receipt: {
    id: string;
    ticketId?: string | null | undefined;
    ref?: string | null | undefined;
    label: string;
  }) => void;
  navigation: FactoryNavigation | undefined;
  zero: ReturnType<typeof useZero<FactoryZeroSchema, undefined, FactoryZeroContext>>;
  planning: ReturnType<typeof createProjectPlanning>;
  workspaces: ReturnType<typeof createWorkspaceState>;
  board: ReturnType<typeof createBoardProjection>;
  windowState: ReturnType<typeof createFactoryWindowState>;
  agentState: ReturnType<typeof createFactoryAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  workspaceActions: ReturnType<typeof createFactoryWorkspaceActions>;
  knowledge: ReturnType<typeof createKnowledgeState>;
  reads: ReturnType<typeof createDesktopReads>;
  inboxState: ReturnType<typeof createFactoryInboxState>;
  urlSync: ReturnType<typeof createFactoryUrlSync>;
  projectCommands: ReturnType<typeof createProjectCommands>;
  ticketCommands: ReturnType<typeof createTicketCommands>;
  codingCommands: ReturnType<typeof createCodingCommands>;
  conversationCommands: ReturnType<typeof createConversationCommands>;
  runtimeNavigation: ReturnType<typeof createRuntimeNavigation>;
  conversationSelection: ReturnType<typeof createConversationSelection>;
  conversationState: ReturnType<typeof createConversationState>;
  projectSetup: ReturnType<typeof createProjectSetupInteraction> | undefined;
  setupVisible: () => boolean;
  selectedProjectID: SourceAccessor<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  assistantTicketID: () => string | undefined;
  setChatThreadTicketID: Setter<string | undefined>;
  assistantContextLoading: () => boolean;
  assistantPending: () => boolean;
  epicProposals: SourceAccessor<Record<string, EpicProposal>>;
  detail: Accessor<TicketDetail | undefined>;
  delivery: Accessor<DeliveryView | undefined>;
  changes: Accessor<Change[]>;
  attempts: Accessor<RuntimeAttempt[]>;
  appPreviews: Accessor<AppPreview[]>;
  modelRelayConfigured: SourceAccessor<boolean>;
  refreshModelAvailability: () => Promise<void>;
  browserRepository: () => string | undefined;
  canDevelopProject: () => boolean;
  canManageProject: () => boolean;
  canManageSettingsProject: (projectID: string | undefined) => boolean;
  pending: () => boolean;
  mutate: DesktopMutation;
  setError: Setter<string>;
  personalDraftKey?: () => string;
  personalDrafts: Map<string, PersonalTicketDraft>;
  ticketDrafts: Map<string, TicketDraft>;
  trashTickets: DocumentWindowModel["trashTickets"];
  projectSearchQuery: SourceAccessor<string>;
  setProjectSearchQuery: Setter<string>;
  boardHistoryOpen: SourceAccessor<boolean>;
  setBoardHistoryOpen: Setter<boolean>;
  ideNavigation: SourceAccessor<ActivityNavigationRequest | undefined>;
  setIDENavigation: Setter<ActivityNavigationRequest | undefined>;
  setCodingWriter: Setter<{ changeID: string; view: WriterView | undefined } | undefined>;
  setImplementationPreparation: Setter<ImplementationPreparation | undefined>;
}

export function createFactoryViewModels(dependencies: FactoryViewModelsDependencies) {
  const {
    bootstrap,
    navigation,
    zero,
    planning,
    workspaces,
    board,
    windowState,
    agentState,
    presentation,
    workspaceActions,
    knowledge,
    reads,
    inboxState,
    urlSync,
    projectCommands,
    ticketCommands,
    codingCommands,
    conversationCommands,
    runtimeNavigation,
    conversationSelection,
    conversationState,
    projectSetup,
    setupVisible,
  } = dependencies;

  const knowledgePageList = () => knowledge.pages.data() ?? [];
  const selectedKnowledgePage = () => knowledge.page.data();
  const {
    mainPreviewTarget,
    openHome,
    openPersonalIDE,
    openLiveApp,
    toggleRuntimeSplit,
    openTicketDocument,
    closeTicketArtifact,
    openTicketPreview,
    openTicketIDE,
    openTicketSplit,
    openOrchestrator,
    openTicketThread,
    returnToOrchestrator,
  } = createDesktopSpaceActions({
    selectedProjectID: dependencies.selectedProjectID,
    assistantTicketID: dependencies.assistantTicketID,
    setChatThreadTicketID: dependencies.setChatThreadTicketID,
    canDevelopProject: dependencies.canDevelopProject,
    windowState,
    agentState,
    presentation,
    workspaceActions,
    runtimeNavigation,
    conversationSelection,
    conversationState,
    reads,
    selectedProject: board.selectedProject,
  });

  const needsYouItems = createMemo<InboxItem[]>(() => {
    const projectID = dependencies.selectedProjectID();
    const items = inboxState.inbox.view()?.items ?? [];
    return items.filter(
      (item) =>
        item.needsAction &&
        item.target !== "inputs" &&
        (!projectID || item.projectId === projectID),
    );
  });

  const runningBuildCount = createMemo(() => {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return 0;
    return dependencies
      .changes()
      .filter(
        (change) =>
          change.projectId === projectID &&
          (change.buildTurnState === "running" ||
            change.buildTurnState === "queued" ||
            change.state === "working" ||
            change.state === "verifying" ||
            change.state === "delivering"),
      ).length;
  });

  const chatOpen = createMemo(
    () =>
      windowState.desktopSpace() === "chat" ||
      windowState.secondaryPane() === "chat" ||
      (windowState.desktopSpace() === "ticket" && windowState.ticketChatOpen()),
  );

  const settingsAlertCount = createMemo(() => {
    const items = inboxState.inbox.view()?.items ?? [];
    return items.filter(
      (item) => item.target === "inputs" && (item.needsAction || (item.unread && !item.archived)),
    ).length;
  });

  const activeSlots = createMemo<SplitPaneSlot[]>(() => {
    const layout = resolveSplitLayout({
      space: windowState.desktopSpace(),
      runtimeSplit: windowState.runtimeSplit(),
      ticketArtifactMode: windowState.ticketArtifactMode(),
      ticketChatOpen: windowState.ticketChatOpen(),
      secondaryPane: windowState.secondaryPane(),
      panesSwapped: windowState.panesSwapped(),
    });
    return [layout.primary, layout.secondary].filter((slot): slot is SplitPaneSlot =>
      Boolean(slot),
    );
  });

  const openTicketPills = createMemo<OpenTicketPill[]>(() => {
    const activeTicketID =
      windowState.desktopSpace() === "ticket"
        ? (windowState.activeWorkspaceTab()?.ticketID ?? dependencies.selectedTicketID())
        : undefined;
    return workspaces
      .tabs()
      .filter((tab): tab is typeof tab & { ticketID: string } =>
        Boolean(tab.view === "ticket" && tab.ticketID),
      )
      .slice(-3)
      .map((tab) => ({
        id: tab.id,
        ticketID: tab.ticketID,
        ref: ticketReference(tab.ticketID),
        title: tab.label,
        active: tab.ticketID === activeTicketID,
      }));
  });

  async function openWikiSpace(beside = false, companion?: SplitPaneSlot | null) {
    if (beside && companion !== undefined) {
      await knowledge.open();
      windowState.setRuntimeSplit("none");
      windowState.setTicketChatOpen(false);
      windowState.setSecondaryPane(companion === "document" ? null : companion);
      return;
    }
    if (beside && windowState.desktopSpace() !== "wiki") {
      const currentSpace = windowState.desktopSpace();
      const keepChat = currentSpace === "chat" || windowState.secondaryPane() === "chat";
      const keepIDE = currentSpace === "my-ide" || windowState.secondaryPane() === "ide";
      const keepPreview = currentSpace === "live-app" || windowState.secondaryPane() === "preview";
      await knowledge.open();
      if (keepChat) windowState.setSecondaryPane("chat");
      else if (keepIDE) windowState.setSecondaryPane("ide");
      else if (keepPreview) windowState.setSecondaryPane("preview");
      else windowState.setSecondaryPane("board");
      return;
    }
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    await knowledge.open();
  }

  function openTicketBeside(ticketID: string, companion?: SplitPaneSlot | null) {
    const currentSpace = windowState.desktopSpace();
    if (companion !== undefined) {
      workspaceActions.selectTicket(ticketID, false, true, true, "document");
      windowState.setRuntimeSplit("none");
      if (companion === "chat") {
        windowState.setTicketChatOpen(true);
        windowState.setSecondaryPane("chat");
      } else {
        windowState.setTicketChatOpen(false);
        windowState.setSecondaryPane(companion === "document" ? null : companion);
      }
      return;
    }
    const keepChat = currentSpace === "chat" || windowState.secondaryPane() === "chat";
    const keepIDE = currentSpace === "my-ide" || windowState.secondaryPane() === "ide";
    const keepPreview = currentSpace === "live-app" || windowState.secondaryPane() === "preview";
    workspaceActions.selectTicket(ticketID, false, true, true, "document");
    if (keepChat) windowState.setTicketChatOpen(true);
    else if (keepIDE) windowState.setSecondaryPane("ide");
    else if (keepPreview) windowState.setSecondaryPane("preview");
    else windowState.setSecondaryPane("board");
  }

  async function askFromHome(message: string) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID || !message.trim()) return;
    dependencies.setChatThreadTicketID(undefined);
    await openOrchestrator(true);
    await new Promise<void>((resolve) => onSettled(resolve));
    await conversationCommands.sendProjectMessage(message.trim());
  }

  async function saveDirectTicket(title: string, description: string): Promise<boolean> {
    const projectID = dependencies.selectedProjectID();
    if (!projectID || !title.trim()) return false;
    return projectCommands.createDirectTicket(title.trim(), description, projectID);
  }

  async function openInboxFromHome(item: InboxItem, beside = false) {
    await inboxState.startInboxItem(
      item,
      needsYouItems().map((entry) => entry.id),
    );
    if (beside && item.ticketId) {
      windowState.setTicketArtifactMode("document");
      windowState.setTicketChatOpen(true);
    }
  }

  const documentWindowModel: DocumentWindowModel = {
    get workspaceElement() {
      return windowState.refs.workspaceElement;
    },
    set workspaceElement(value) {
      windowState.refs.workspaceElement = value;
    },
    workspaceView: windowState.workspaceView,
    desktopSpace: windowState.desktopSpace,
    narrowViewport: windowState.narrowViewport,
    railCollapsed: windowState.railCollapsed,
    selectedProject: board.selectedProject,
    runtimeSplit: windowState.runtimeSplit,
    setRuntimeSplit: windowState.setRuntimeSplit,
    ticketArtifactMode: windowState.ticketArtifactMode,
    setTicketArtifactMode: windowState.setTicketArtifactMode,
    ticketChatOpen: windowState.ticketChatOpen,
    setTicketChatOpen: windowState.setTicketChatOpen,
    secondaryPane: windowState.secondaryPane,
    setSecondaryPane: windowState.setSecondaryPane,
    panesSwapped: windowState.panesSwapped,
    setPanesSwapped: windowState.setPanesSwapped,
    swapPanes: windowState.swapPanes,
    narrowSplitPane: windowState.narrowSplitPane,
    setNarrowSplitPane: windowState.setNarrowSplitPane,
    openBoard: openHome,
    openOrchestrator: (beside = true, options) => openOrchestrator(beside, options),
    openWikiSpace: (beside = false, companion) => openWikiSpace(beside, companion),
    openIDESpace: (beside = false, companion) => openPersonalIDE(beside, companion),
    openPreviewSpace: (beside = false, companion) => openLiveApp(beside, companion),
    openTicketBeside,
    closeTicketArtifact,
    openTicketPreview,
    openTicketIDE,
    openTicketSplit,
    toggleRuntimeSplit,
    previewTargets: agentState.previewTargets,
    workspaceWindow: windowState.workspaceWindow,
    workspaceVisible: windowState.workspaceVisible,
    workspaceTabs: workspaces.tabs,
    agentOverlay: windowState.agentOverlay,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    shareableURL: urlSync.shareableURL,
    activateWorkspaceTab: workspaceActions.activateWorkspaceTab,
    closeWorkspaceTab: workspaceActions.closeWorkspaceTab,
    setWorkspaceVisible: windowState.setWorkspaceVisible,
    inboxSourceActive: inboxState.inboxSourceActive,
    nextInboxItem: inboxState.nextInboxItem,
    inboxSourceOpening: inboxState.inboxSourceOpening,
    inbox: inboxState.inbox,
    returnToInbox: inboxState.returnToInbox,
    startInboxItem: inboxState.startInboxItem,
    activeWorkspaceLabelID: windowState.activeWorkspaceLabelID,
    epicProposals: dependencies.epicProposals,
    bootstrap,
    userProfile: dependencies.userProfile,
    onProfileSaved: dependencies.onProfileSaved,
    pending: dependencies.pending,
    confirmEpicWork: ticketCommands.confirmEpicWork,
    personalDrafts: dependencies.personalDrafts,
    openTicketDraft: projectCommands.openTicketDraft,
    scopedTickets: board.scopedTickets,
    selectedProjectID: dependencies.selectedProjectID,
    publishTicketDraft: projectCommands.publishTicketDraft,
    updateWorkspaceTab: workspaces.update,
    detail: dependencies.detail,
    inboxFeedbackID: inboxState.inboxFeedbackID,
    ticketDrafts: dependencies.ticketDrafts,
    confirmRequirements: ticketCommands.confirmRequirements,
    ticketClarificationAction: presentation.ticketClarificationAction,
    selectedChange: presentation.selectedChange,
    delivery: dependencies.delivery,
    latestRevision: presentation.latestRevision,
    latestRequirement: presentation.latestRequirement,
    agentTurnBusy: presentation.agentTurnBusy,
    epicList: board.epicList,
    prerequisitesFor: board.prerequisitesFor,
    dependencyCandidates: board.dependencyCandidates,
    selectTicket: workspaceActions.selectTicket,
    editDependency: projectCommands.editDependency,
    assignTicketEpic: projectCommands.assignTicketEpic,
    beginRequirementsInterview: conversationCommands.beginRequirementsInterview,
    saveTechnicalDesign: ticketCommands.saveTechnicalDesign,
    assistantPending: dependencies.assistantPending,
    assistantTicketID: dependencies.assistantTicketID,
    saveTicketDocument: ticketCommands.saveTicketDocument,
    createFollowUp: ticketCommands.createFollowUp,
    setSelectedEpicID: planning.setSelectedEpicID,
    ticketTrashCommand: ticketCommands.ticketTrashCommand,
    implementTicket: ticketCommands.implementTicket,
    preparingImplementation: presentation.preparingImplementation,
    openCodingOptions: ticketCommands.openCodingOptions,
    agentOpen: windowState.agentOpen,
    modelRelayConfigured: dependencies.modelRelayConfigured,
    agent: agentState.agent,
    resumeCoding: codingCommands.resumeCoding,
    stopAgent: codingCommands.stopAgent,
    ideTargets: agentState.ideTargets,
    openIDETarget: runtimeNavigation.openIDETarget,
    startPersonalIDE: runtimeNavigation.startPersonalIDE,
    ticketPreviewTarget: runtimeNavigation.ticketPreviewTarget,
    openPreviewTarget: runtimeNavigation.openPreviewTarget,
    retryMainPreview: runtimeNavigation.retryMainPreview,
    approveDelivery: ticketCommands.approveDelivery,
    retryReview: ticketCommands.retryReview,
    retryPromotion: ticketCommands.retryPromotion,
    resumeChecks: ticketCommands.resumeChecks,
    canDevelopProject: dependencies.canDevelopProject,
    browserRepository: dependencies.browserRepository,
    knowledgeDrafts: knowledge.drafts,
    knowledgeLoading: knowledge.loading,
    knowledgePageList,
    selectedKnowledgePage,
    repositoryDocuments: knowledge.documents,
    loadRepositoryDocuments: knowledge.loadDocuments,
    openRepositoryDocument: knowledge.document,
    knowledgeGeneration: knowledge.generation,
    knowledgeHistory: knowledge.history,
    knowledgeSearch: knowledge.results,
    knowledgeSearchQuery: knowledge.query,
    selectKnowledgePage: urlSync.selectKnowledgePage,
    openDocument: urlSync.openDocument,
    mutate: dependencies.mutate,
    generateKnowledge: knowledge.generate,
    searchProjectKnowledge: knowledge.search,
    editKnowledgePage: knowledge.save,
    loadKnowledgeHistory: knowledge.loadHistory,
    archiveKnowledgePage: urlSync.archiveKnowledgePage,
    zero,
    commitZeroMutation,
    inboxPosition: inboxState.inboxPosition,
    inboxRestoreKey: inboxState.inboxRestoreKey,
    setInboxPosition: inboxState.setInboxPosition,
    trashTickets: dependencies.trashTickets,
    trashLimit: planning.trashLimit,
    setTrashLimit: planning.setTrashLimit,
    canManageSettingsProject: dependencies.canManageSettingsProject,
    refreshModelAvailability: dependencies.refreshModelAvailability,
    selectProject: workspaceActions.selectProject,
    memberships: planning.memberships,
    attempts: dependencies.attempts,
    appPreviews: dependencies.appPreviews,
    changes: dependencies.changes,
    deliveryBlockFor: agentState.deliveryBlockFor,
    projectMenuOpen: windowState.projectMenuOpen,
    ideNavigation: dependencies.ideNavigation,
    setIDENavigation: dependencies.setIDENavigation,
    setError: dependencies.setError,
    refreshServerState: reads.refreshServerState,
    openDevelopmentPreview: runtimeNavigation.openDevelopmentPreview,
  };

  const assistantPanelModel: AssistantPanelModel = {
    agentPresence: windowState.agentPresence,
    agentOpen: windowState.agentOpen,
    agentOverlay: windowState.agentOverlay,
    get agentPanelElement() {
      return windowState.refs.agentPanelElement;
    },
    set agentPanelElement(value) {
      windowState.refs.agentPanelElement = value;
    },
    inboxSourceActive: inboxState.inboxSourceActive,
    nextInboxItem: inboxState.nextInboxItem,
    inboxSourceOpening: inboxState.inboxSourceOpening,
    inboxBusy: inboxState.inbox.busy,
    returnToInbox: inboxState.returnToInbox,
    startInboxItem: inboxState.startInboxItem,
    setupVisible,
    preparingImplementation: presentation.preparingImplementation,
    detail: dependencies.detail,
    delivery: dependencies.delivery,
    dismissAgent: windowState.dismissAgent,
    collapseTicketChat: () => {
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
      else {
        windowState.setTicketChatOpen(false);
        if (windowState.secondaryPane() === "chat") windowState.setSecondaryPane(null);
      }
    },
    openTicketThread: (ticketID: string) => void openTicketThread(ticketID),
    returnToOrchestrator: () => void returnToOrchestrator(),
    needsYouItems,
    runningBuildCount,
    changes: dependencies.changes,
    threadChange: presentation.threadChange,
    completedReceipts: dependencies.completedReceipts,
    recordCompletedReceipt: dependencies.recordCompletedReceipt,
    openInboxItem: openInboxFromHome,
    archiveInboxItem: async (item) => {
      await inboxState.inbox.mark(item, "archive");
    },
    ticketArtifactMode: windowState.ticketArtifactMode,
    latestRequirement: presentation.latestRequirement,
    openTicketDocument,
    openTicketPreview,
    openTicketIDE,
    hasTicketPreview: () =>
      Boolean(
        presentation.selectedChange() &&
          runtimeNavigation.ticketPreviewTarget(presentation.selectedChange()?.id),
      ),
    hasTicketIDE: () => {
      const change = presentation.selectedChange();
      return Boolean(
        change &&
          dependencies.canDevelopProject() &&
          !["cancelled", "cancelling", "delivering", "delivered"].includes(change.state),
      );
    },
    approveDelivery: ticketCommands.approveDelivery,
    retryReview: ticketCommands.retryReview,
    projectSetup,
    openSettings: workspaceActions.openSettings,
    selectProject: workspaceActions.selectProject,
    conversationScope: conversationSelection.scope,
    assistantTicketID: dependencies.assistantTicketID,
    ticketList: board.ticketList,
    selectedProject: board.selectedProject,
    conversation: conversationState.current,
    canDevelopProject: dependencies.canDevelopProject,
    conversationMode: presentation.conversationMode,
    assistantPending: dependencies.assistantPending,
    assistantContextLoading: dependencies.assistantContextLoading,
    codingWriterBlocked: presentation.codingWriterBlocked,
    agentViewLoaded: presentation.agentViewLoaded,
    agentCanRun: presentation.agentCanRun,
    agentTurnBusy: presentation.agentTurnBusy,
    agent: agentState.agent,
    agentNeedsResolution: presentation.agentNeedsResolution,
    setConversationSelections: conversationSelection.setSelections,
    newConversation: codingCommands.newConversation,
    setImplementationPreparation: dependencies.setImplementationPreparation,
    selectedChange: presentation.selectedChange,
    ticketWorkspaceReady: presentation.ticketWorkspaceReady,
    ticketWorkspaceStatus: presentation.ticketWorkspaceStatus,
    pending: dependencies.pending,
    recheckStopConfirmation: codingCommands.recheckStopConfirmation,
    checkStopStatus: codingCommands.checkStopStatus,
    get conversationScroll() {
      return agentState.conversationScroll;
    },
    set conversationScroll(value) {
      agentState.conversationScroll = value;
    },
    visibleConversation: presentation.visibleConversation,
    openChatActivity: runtimeNavigation.openChatActivity,
    answeredQuestionIDs: presentation.answeredQuestionIDs,
    answerSummary: presentation.answerSummary,
    latestRevision: presentation.latestRevision,
    workspaceView: windowState.workspaceView,
    restoredInterviewAnswer: agentState.restoredInterviewAnswer,
    bootstrap,
    pendingInterview: presentation.pendingInterview,
    currentInterviewQuestion: presentation.currentInterviewQuestion,
    pauseClarification: conversationSelection.pause,
    setAgentOpen: windowState.setAgentOpen,
    answerInterview: conversationCommands.answerInterview,
    submitInterviewAnswer: conversationCommands.submitInterviewAnswer,
    epicProposals: dependencies.epicProposals,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    selectTicket: workspaceActions.selectTicket,
    setError: dependencies.setError,
    openTicketDraft: projectCommands.openTicketDraft,
    setSelectedEpicID: planning.setSelectedEpicID,
    browserRepository: dependencies.browserRepository,
    selectKnowledgePage: urlSync.selectKnowledgePage,
    openKnowledge: knowledge.open,
    streamedAnswer: conversationState.provisional,
    setCodingWriter: dependencies.setCodingWriter,
    historicalCoding: presentation.historicalCoding,
    retainedCodingDraft: presentation.retainedCodingDraft,
    assistantKey: conversationSelection.key,
    selectedProjectID: dependencies.selectedProjectID,
    stopAgent: codingCommands.stopAgent,
    restoredMessageScope: agentState.restoredMessageScope,
    agentCommandScope: agentState.agentCommandScope,
    implementTicket: ticketCommands.implementTicket,
    canPromptBuild: presentation.canPromptBuild,
    startAgent: codingCommands.startAgent,
    promptAgent: codingCommands.promptAgent,
    restoreMessageDraft: agentState.restoreMessageDraft,
    chosenCodingReasoning: agentState.chosenCodingReasoning,
    setCodingReasoningChoices: agentState.setCodingReasoningChoices,
    modelRelayConfigured: dependencies.modelRelayConfigured,
    blockersFor: board.blockersFor,
    selectedTicketID: dependencies.selectedTicketID,
    interviewOwnsComposer: presentation.interviewOwnsComposer,
    sendConversationMessage: conversationCommands.sendConversationMessage,
    sendProjectMessage: (text: string) => conversationCommands.sendProjectMessage(text),
    openBoard: workspaceActions.openBoard,
    conversationPlaceholder: presentation.conversationPlaceholder,
  };

  const projectBoardModel: ProjectBoardModel = {
    workspaceVisible: windowState.workspaceVisible,
    agentOverlay: windowState.agentOverlay,
    setupVisible,
    selectedProject: board.selectedProject,
    selectedProjectID: dependencies.selectedProjectID,
    projectsLoading: () => {
      const destination = navigation?.location();
      return (
        planning.projects.completeness() !== "complete" ||
        urlSync.desktopNavigation.pending() ||
        Boolean(destination && "projectID" in destination && destination.projectID)
      );
    },
    setProjectMenuOpen: windowState.setProjectMenuOpen,
    narrowViewport: windowState.narrowViewport,
    railCollapsed: windowState.railCollapsed,
    historyTickets: board.historyTickets,
    boardHasMore: board.boardHasMore,
    ticketLimit: planning.ticketLimit,
    boardHistoryOpen: dependencies.boardHistoryOpen,
    setBoardHistoryOpen: dependencies.setBoardHistoryOpen,
    history: planning.history,
    historyLimit: planning.historyLimit,
    boardPageLoading: board.boardPageLoading,
    setHistoryLimit: planning.setHistoryLimit,
    setTicketLimit: planning.setTicketLimit,
    boardPageLabel: board.boardPageLabel,
    foundTickets: planning.foundTickets,
    setFind: planning.setFind,
    boardStatus: board.boardStatus,
    selectTicket: workspaceActions.selectTicket,
    openTicketBeside,
    openTicketThread: (ticketID: string) => void openTicketThread(ticketID),
    changes: dependencies.changes,
    trashTicket: async (ticket) => {
      await ticketCommands.ticketTrashCommand(ticket.id, "trash");
    },
    needsYouItems,
    openInboxItem: openInboxFromHome,
    archiveInboxItem: async (item) => {
      await inboxState.inbox.mark(item, "archive");
    },
    askFromHome,
    chatOpen,
    openOrchestrator: () => void openOrchestrator(true),
    saveDirectTicket,
    pending: dependencies.pending,
    openTicketDraft: projectCommands.openTicketDraft,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    activeMenu: windowState.activeMenu,
    setActiveMenu: windowState.setActiveMenu,
    toggleMenu: windowState.toggleMenu,
    closeMenus: windowState.closeMenus,
    get wallpaperControlElement() {
      return windowState.refs.wallpaperControlElement;
    },
    set wallpaperControlElement(value) {
      windowState.refs.wallpaperControlElement = value;
    },
    get boardMenuPopover() {
      return windowState.refs.boardMenuPopover;
    },
    set boardMenuPopover(value) {
      windowState.refs.boardMenuPopover = value;
    },
    get wallpaperPopover() {
      return windowState.refs.wallpaperPopover;
    },
    set wallpaperPopover(value) {
      windowState.refs.wallpaperPopover = value;
    },
    canManageProject: dependencies.canManageProject,
    backgroundSaves: windowState.backgroundSaves,
    backgroundChoices: windowState.backgroundChoices,
    backgroundPickerExpanded: windowState.backgroundPickerExpanded,
    desktopBackgroundKey: windowState.desktopBackgroundKey,
    chooseDesktopBackground: windowState.chooseDesktopBackground,
    setBackgroundPickerExpanded: windowState.setBackgroundPickerExpanded,
    scopedTickets: board.scopedTickets,
    epicList: board.epicList,
    lane: board.lane,
    selectedTicketID: dependencies.selectedTicketID,
    blockersFor: board.blockersFor,
    selectedEpicID: planning.selectedEpicID,
    setSelectedEpicID: planning.setSelectedEpicID,
    saveEpic: projectCommands.saveEpic,
    tickets: planning.tickets,
  };

  const topDockModel: TopDockModel = {
    bootstrap,
    userProfile: dependencies.userProfile,
    space: windowState.desktopSpace,
    activeSlots,
    orchestratorActive: chatOpen,
    needsYouCount: () => needsYouItems().length,
    runningBuildCount,
    needsYouItems,
    openNeedsYouItem: (item, beside) => void openInboxFromHome(item, beside),
    archiveNeedsYouItem: (item) => void inboxState.inbox.mark(item, "archive"),
    settingsAlertCount,
    selectedProject: board.selectedProject,
    selectedProjectID: dependencies.selectedProjectID,
    projects: () => planning.projects.data() ?? [],
    filteredProjects: board.filteredProjects,
    projectSearchQuery: dependencies.projectSearchQuery,
    setProjectSearchQuery: dependencies.setProjectSearchQuery,
    setPreloadProjectID: planning.setPreloadProjectID,
    selectProject: workspaceActions.selectProject,
    openCreateProject: () => {
      dependencies.setError("");
      void projectSetup?.open();
    },
    canCreateProject: () => Boolean(bootstrap.session.systemManager && projectSetup),
    canDevelopProject: dependencies.canDevelopProject,
    hasLiveApp: () => Boolean(mainPreviewTarget()),
    activeMenu: windowState.activeMenu,
    toggleMenu: windowState.toggleMenu,
    closeMenus: windowState.closeMenus,
    get projectControlElement() {
      return windowState.refs.projectControlElement;
    },
    set projectControlElement(value) {
      windowState.refs.projectControlElement = value;
    },
    get projectPopover() {
      return windowState.refs.projectPopover;
    },
    set projectPopover(value) {
      windowState.refs.projectPopover = value;
    },
    get profileControlElement() {
      return windowState.refs.profileControlElement;
    },
    set profileControlElement(value) {
      windowState.refs.profileControlElement = value;
    },
    get profilePopover() {
      return windowState.refs.profilePopover;
    },
    set profilePopover(value) {
      windowState.refs.profilePopover = value;
    },
    openTicketPills,
    openHome,
    openOrchestrator: (beside = true) => void openOrchestrator(beside, { toggle: true }),
    openWiki: (beside = false) => void openWikiSpace(beside),
    openIDE: (beside = false) => void openPersonalIDE(beside),
    openPreview: (beside = false) => void openLiveApp(beside),
    openTicketPill: (ticketID, beside = false) => {
      if (beside) openTicketBeside(ticketID);
      else workspaceActions.selectTicket(ticketID, false, true, true, "document");
    },
    closeTicketPill: (ticketID) => {
      const tab = workspaces.tabs().find((t) => t.view === "ticket" && t.ticketID === ticketID);
      if (tab) workspaceActions.closeWorkspaceTab(tab.id);
    },
    openSettings: workspaceActions.openSettings,
    canManageProject: dependencies.canManageProject,
    backgroundSaves: windowState.backgroundSaves,
    desktopBackgroundKey: windowState.desktopBackgroundKey,
    chooseDesktopBackground: windowState.chooseDesktopBackground,
    setError: dependencies.setError,
  };

  return {
    documentWindowModel,
    assistantPanelModel,
    projectBoardModel,
    topDockModel,
  };
}
