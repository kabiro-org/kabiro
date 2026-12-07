import type { NonTicketConversationSpace, StudioFocus } from "#domain/conversation/conversation";
import type { InboxItem } from "../inbox/contracts";
import type { KabiroViewModelsDependencies, SharedDesktopViewContext } from "./view-model-types";

export function buildAssistantPanelModel(
  dependencies: KabiroViewModelsDependencies,
  shared: SharedDesktopViewContext,
) {
  const {
    bootstrap,
    planning,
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
    codingCommands,
    conversationCommands,
    runtimeNavigation,
    conversationSelection,
    conversationState,
    spaceActions,
    composerRequests,
  } = dependencies;

  return {
    agentOpen: windowState.agentOpen,
    composerRequest: composerRequests.composerRequest,
    requestComposer: composerRequests.requestComposer,
    consumeComposerRequest: composerRequests.consumeComposerRequest,
    nextInboxItem: inboxState.nextInboxItem,
    preparingImplementation: presentation.preparingImplementation,
    detail: dependencies.runtimeState.detail,
    collapseTicketChat: () => {
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
      else {
        windowState.setTicketChatOpen(false);
        if (windowState.secondaryPane() === "chat") windowState.setSecondaryPane(null);
      }
    },
    openTicketThread: (ticketID: string) => void spaceActions.openTicketThread(ticketID),
    returnToOrchestrator: () => void spaceActions.returnToOrchestrator(),
    needsYouItems: shared.needsYouItems,
    changes: dependencies.runtimeState.changes,
    threadChange: presentation.threadChange,
    completedReceipts: dependencies.completedReceipts,
    recordCompletedReceipt: dependencies.recordCompletedReceipt,
    openInboxItem: shared.openInboxFromHome,
    archiveInboxItem: async (item: InboxItem) => {
      await inboxState.inbox.mark(item, "archive");
    },
    openSettings: workspaceActions.openSettings,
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
    pending: dependencies.pending,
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
    setAgentOpen: windowState.setAgentOpen,
    answerInterview: conversationCommands.answerInterview,
    submitInterviewAnswer: conversationCommands.submitInterviewAnswer,
    epicProposals: dependencies.runtimeState.epicProposals,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    selectTicket: workspaceActions.selectTicket,
    setError: dependencies.setError,
    openTicketDraft: projectCommands.openTicketDraft,
    setSelectedEpicID: planning.setSelectedEpicID,
    browserRepository: dependencies.browserRepository,
    selectKnowledgePage: urlSync.selectKnowledgePage,
    openKnowledge: knowledge.open,
    streamedAnswer: conversationState.provisional,
    liveProgress: conversationState.liveProgress,
    provisionalUserMessages: conversationState.provisionalUserMessages,
    stopProjectTurn: conversationCommands.stopProjectTurn,
    setCodingWriter: dependencies.setCodingWriter,
    historicalCoding: presentation.historicalCoding,
    retainedCodingDraft: presentation.retainedCodingDraft,
    assistantKey: conversationSelection.key,
    selectedProjectID: dependencies.selectedProjectID,
    stopAgent: codingCommands.stopAgent,
    restoredMessageScope: agentState.restoredMessageScope,
    agentCommandScope: agentState.agentCommandScope,
    canPromptBuild: presentation.canPromptBuild,
    startAgent: codingCommands.startAgent,
    promptAgent: codingCommands.promptAgent,
    restoreMessageDraft: agentState.restoreMessageDraft,
    modelRelayConfigured: dependencies.runtimeState.modelRelayConfigured,
    blockersFor: board.blockersFor,
    selectedTicketID: dependencies.selectedTicketID,
    sendConversationMessage: conversationCommands.sendConversationMessage,
    sendProjectMessage: (text: string, studioFocus?: StudioFocus) =>
      conversationCommands.sendProjectMessage(text, undefined, undefined, studioFocus),
    assistantSpace: () => dependencies.studio?.assistantSpace?.() ?? "project",
    switchAssistantSpace: (nextSpace: NonTicketConversationSpace) => {
      dependencies.setChatThreadTicketID(undefined);
      dependencies.studio?.setAssistantSpace?.(nextSpace);
      if (nextSpace === "project") dependencies.studio?.setActiveStudioFocus?.(undefined);
      const projectID = dependencies.selectedProjectID();
      if (projectID) void reads.refreshConversation(projectID, undefined).catch(() => undefined);
    },
    activeStudioFocus: () => dependencies.studio?.activeStudioFocus?.(),
    clearStudioFocus: () => dependencies.studio?.setActiveStudioFocus?.(undefined),
    studioWorkspaceID: () => dependencies.studio?.studioWorkspaceID?.(),
    studioQueuedPrompt: () => dependencies.studio?.studioQueuedPrompt?.(),
    consumeStudioQueuedPrompt: () => dependencies.studio?.setStudioQueuedPrompt?.(undefined),
    openBoard: workspaceActions.openBoard,
    conversationPlaceholder: presentation.conversationPlaceholder,
  };
}
