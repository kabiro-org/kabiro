import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createSignal } from "solid-js";
import type { KabiroZeroContext, KabiroZeroSchema } from "#zero-schema";
import type { useZero } from "#zero-solid";
import type { Change, PersonalTicketDraft, TicketDraft } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import type { createKnowledgeState } from "../../planning/knowledge/state";
import type { createConversationSelection } from "../../agents/project-agent/selection";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import type { createWorkspaceState } from "../../coding/workspace/state";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import { createCodingCommands } from "./coding-commands";
import type { DesktopMutation, TicketDetail } from "./contracts";
import { createConversationCommands, type OrchestratorOpenViewHint } from "./conversation-commands";
import type { createConversationState } from "./conversation-state";
import { createDesktopSpaceActions } from "./desktop-space-actions";
import type { SplitPaneSlot } from "./desktop-space-state";
import type { createKabiroAgentState, ImplementationPreparation } from "./kabiro-agent-state";
import type { createKabiroStudioState } from "./kabiro-desktop-persistence";
import { commitZeroMutation, type createKabiroWindowState } from "./kabiro-window-state";
import type { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import { createProjectCommands } from "./project-commands";
import type { createDesktopReads } from "./reads";
import { createRuntimeNavigation } from "./runtime-navigation";
import { createTicketCommands } from "./ticket-commands";
import type { createDesktopLifecycleGuard } from "./window-state-machine";

export interface ComposerRequest {
  readonly text?: string | undefined;
  readonly replace?: boolean | undefined;
  readonly focus: boolean;
  readonly nonce: number;
}

interface ComposerRequestInput {
  readonly text?: string | undefined;
  readonly replace?: boolean | undefined;
  readonly focus?: boolean | undefined;
}

export interface ComposerRequestController {
  readonly composerRequest: Accessor<ComposerRequest | undefined>;
  readonly requestComposer: (input: ComposerRequestInput) => void;
  readonly consumeComposerRequest: (nonce: number) => void;
}

function createComposerRequestController(): ComposerRequestController {
  let nextNonce = 0;
  const [composerRequest, setComposerRequest] = createSignal<ComposerRequest | undefined>(
    undefined,
  );

  function requestComposer(input: ComposerRequestInput) {
    nextNonce += 1;
    setComposerRequest({
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.replace ? { replace: true } : {}),
      focus: input.focus ?? true,
      nonce: nextNonce,
    });
  }

  function consumeComposerRequest(nonce: number) {
    setComposerRequest((current) => (current?.nonce === nonce ? undefined : current));
  }

  return { composerRequest, requestComposer, consumeComposerRequest };
}

export function resolveBesideCompanion(
  windowState: ReturnType<typeof createKabiroWindowState>,
): SplitPaneSlot {
  const currentSpace = windowState.desktopSpace();
  if (currentSpace === "chat" || windowState.secondaryPane() === "chat") return "chat";
  if (currentSpace === "my-ide" || windowState.secondaryPane() === "ide") return "ide";
  if (currentSpace === "live-app" || windowState.secondaryPane() === "preview") return "preview";
  return "board";
}

export interface PendingInterviewAnswerState {
  key: string;
  questionID: string;
  text: string;
}

interface KabiroWorkspaceCommandSignals {
  selectedProjectID: SourceAccessor<string | undefined>;
  selectedTicketID: SourceAccessor<string | undefined>;
  setSelectedTicketID: Setter<string | undefined>;
  assistantTicketID: () => string | undefined;
  setChatThreadTicketID: Setter<string | undefined>;
  detail: Accessor<TicketDetail | undefined>;
  setDetail: Setter<TicketDetail | undefined>;
  delivery: Accessor<DeliveryView | undefined>;
  setDelivery: Setter<DeliveryView | undefined>;
  changes: Accessor<Change[]>;
  attempts: Accessor<RuntimeAttempt[]>;
  implementationPreparation: SourceAccessor<ImplementationPreparation | undefined>;
  setImplementationPreparation: Setter<ImplementationPreparation | undefined>;
  correctionTarget: SourceAccessor<string | undefined>;
  setCorrectionTarget: Setter<string | undefined>;
  pendingInterviewAnswer: SourceAccessor<PendingInterviewAnswerState | undefined>;
  setPendingInterviewAnswer: Setter<PendingInterviewAnswerState | undefined>;
  setIDENavigation: Setter<ActivityNavigationRequest | undefined>;
}

export interface KabiroWorkspaceCommandsDependencies {
  userID: string;
  zero: ReturnType<typeof useZero<KabiroZeroSchema, undefined, KabiroZeroContext>>;
  planning: ReturnType<typeof createProjectPlanning>;
  workspaces: ReturnType<typeof createWorkspaceState>;
  board: ReturnType<typeof createBoardProjection>;
  windowState: ReturnType<typeof createKabiroWindowState>;
  studio: ReturnType<typeof createKabiroStudioState>;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  workspaceActions: ReturnType<typeof createKabiroWorkspaceActions>;
  knowledge: ReturnType<typeof createKnowledgeState>;
  reads: ReturnType<typeof createDesktopReads>;
  conversationSelection: ReturnType<typeof createConversationSelection>;
  conversationState: ReturnType<typeof createConversationState>;
  lifecycle: ReturnType<typeof createDesktopLifecycleGuard>;
  signals: KabiroWorkspaceCommandSignals;
  error: SourceAccessor<string>;
  setError: Setter<string>;
  mutate: DesktopMutation;
  canDevelopProject: () => boolean;
  assistantContextLoading: () => boolean;
  assistantPending: () => boolean;
  clarificationOrigins: Set<string>;
  personalDrafts: Map<string, PersonalTicketDraft>;
  personalDraftKey: () => string;
  ticketDrafts: Map<string, TicketDraft>;
}

export function createKabiroWorkspaceCommands(dependencies: KabiroWorkspaceCommandsDependencies) {
  const {
    userID,
    zero,
    planning,
    workspaces,
    board,
    windowState,
    studio,
    agentState,
    presentation,
    workspaceActions,
    knowledge,
    reads,
    conversationSelection,
    conversationState,
    lifecycle,
    signals,
    error,
    setError,
    mutate,
    canDevelopProject,
    assistantContextLoading,
    assistantPending,
    clarificationOrigins,
    personalDrafts,
    personalDraftKey,
    ticketDrafts,
  } = dependencies;

  const composerRequests = createComposerRequestController();

  const runtimeNavigation = createRuntimeNavigation({
    canDevelopProject,
    selectedProjectID: signals.selectedProjectID,
    changes: signals.changes,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    upsertBackgroundTab: workspaceActions.upsertBackgroundTab,
    onShowTicketIDE: () => {
      windowState.setTicketArtifactMode("ide");
      if (windowState.narrowViewport()) windowState.setNarrowSplitPane("primary");
    },
    mutate,
    updateWorkspaceTab: workspaces.update,
    refreshServerState: reads.refreshServerState,
    selectedChange: presentation.selectedChange,
    ideTargets: agentState.ideTargets,
    activeWorkspaceTab: windowState.activeWorkspaceTab,
    setIDENavigation: signals.setIDENavigation,
    workspaceTabs: workspaces.tabs,
    activateWorkspaceTab: workspaceActions.activateWorkspaceTab,
    attempts: signals.attempts,
    previewTargets: agentState.previewTargets,
  });

  const spaceActions = createDesktopSpaceActions({
    selectedProjectID: signals.selectedProjectID,
    assistantTicketID: signals.assistantTicketID,
    setChatThreadTicketID: signals.setChatThreadTicketID,
    canDevelopProject,
    windowState,
    agentState,
    presentation,
    workspaceActions,
    runtimeNavigation,
    conversationSelection,
    conversationState,
    reads,
    requestComposerFocus: () => composerRequests.requestComposer({ focus: true }),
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
      const nextCompanion = resolveBesideCompanion(windowState);
      await knowledge.open();
      windowState.setSecondaryPane(nextCompanion);
      return;
    }
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setPanesSwapped(false);
    await knowledge.open();
  }

  function handleOpenViewHint(hint: OrchestratorOpenViewHint) {
    switch (hint.target) {
      case "board":
        spaceActions.openHome();
        break;
      case "ticket":
        if (hint.id) {
          signals.setSelectedTicketID(hint.id);
          if (hint.split) windowState.setSecondaryPane("chat");
        }
        break;
      case "epic":
        if (hint.id) {
          spaceActions.openHome();
          planning.setSelectedEpicID(hint.id);
        }
        break;
      case "wiki":
        void openWikiSpace(Boolean(hint.split));
        break;
      case "ide":
        if (canDevelopProject()) void spaceActions.openPersonalIDE(Boolean(hint.split));
        break;
      case "preview":
        void spaceActions.openLiveApp(Boolean(hint.split));
        break;
      case "settings":
        workspaceActions.openSettings();
        break;
    }
  }

  const projectCommands = createProjectCommands({
    mutate,
    zero,
    selectedProjectID: signals.selectedProjectID,
    commitZeroMutation,
    setSelectedEpicID: planning.setSelectedEpicID,
    error,
    detail: signals.detail,
    refreshTicketDetail: reads.refreshTicketDetail,
    personalDrafts,
    personalDraftKey,
    ticketDrafts,
    setSelectedTicketID: signals.setSelectedTicketID,
    setDetail: signals.setDetail,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    userID,
    workspaces,
    workspaceVisible: windowState.workspaceVisible,
    selectTicket: workspaceActions.selectTicket,
  });

  const ticketCommands = createTicketCommands({
    detail: signals.detail,
    latestRevision: presentation.latestRevision,
    mutate,
    agentCommandIds: agentState.agentCommandIds,
    acknowledgeCommand: agentState.acknowledgeCommand,
    refreshTicketDetail: reads.refreshTicketDetail,
    setAgentOpen: windowState.setAgentOpen,
    refreshConversation: reads.refreshConversation,
    canDevelopProject,
    selectedProjectID: signals.selectedProjectID,
    setSelectedEpicID: planning.setSelectedEpicID,
    closeWorkspaceTab: workspaceActions.closeWorkspaceTab,
    selectTicket: workspaceActions.selectTicket,
    refreshServerState: reads.refreshServerState,
    selectedTicketID: signals.selectedTicketID,
    setSelectedTicketID: signals.setSelectedTicketID,
    setDetail: signals.setDetail,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    ticketList: board.ticketList,
    selectedChange: presentation.selectedChange,
    implementationPreparation: signals.implementationPreparation,
    setError,
    setImplementationPreparation: signals.setImplementationPreparation,
    preparingImplementation: presentation.preparingImplementation,
    assistantTicketID: signals.assistantTicketID,
    changeFor: board.changeFor,
    setCorrectionTarget: signals.setCorrectionTarget,
    setDelivery: signals.setDelivery,
    refreshLifecycleState: reads.refreshLifecycleState,
    delivery: signals.delivery,
    agentCommandScope: agentState.agentCommandScope,
  });

  const codingCommands = createCodingCommands({
    assistantContextLoading,
    selectedChange: presentation.threadChange,
    assistantKey: conversationSelection.key,
    agentCommandScope: agentState.agentCommandScope,
    mutate,
    agentCommandIds: agentState.agentCommandIds,
    conversation: conversationState.current,
    acknowledgeCommand: agentState.acknowledgeCommand,
    codingWriterBlocked: presentation.codingWriterBlocked,
    setError,
    agent: agentState.agent,
    chosenCodingReasoning: agentState.chosenCodingReasoning,
    publishAgentView: agentState.publishAgentView,
    refreshLifecycleState: reads.refreshLifecycleState,
    conversationMode: presentation.conversationMode,
    agentReadFence: agentState.agentReadFence,
    historicalCoding: presentation.historicalCoding,
    correctionTarget: signals.correctionTarget,
  });

  const conversationCommands = createConversationCommands({
    assistantContextLoading,
    assistantPending,
    canPromptBuild: presentation.canPromptBuild,
    promptAgent: codingCommands.promptAgent,
    selectedProjectID: signals.selectedProjectID,
    assistantTicketID: signals.assistantTicketID,
    assistantSpace: studio.assistantSpace,
    activeStudioFocus: studio.activeStudioFocus,
    setChatThreadTicketID: signals.setChatThreadTicketID,
    setSecondaryPane: windowState.setSecondaryPane,
    detail: signals.detail,
    setAgentOpen: windowState.setAgentOpen,
    pendingInterview: presentation.pendingInterview,
    clarificationOrigins,
    assistantKey: conversationSelection.key,
    selectedChange: presentation.threadChange,
    moveTicket: projectCommands.moveTicket,
    conversation: conversationState.current,
    agentCommandScope: agentState.agentCommandScope,
    publishProvisionalAnswer: conversationState.publishProvisional,
    publishProvisionalProgress: conversationState.publishProgress,
    clearProvisionalAnswer: conversationState.clearProvisional,
    activeStreamTurnId: conversationState.activeStreamTurnId,
    get workspaceDisposed() {
      return lifecycle.disposed;
    },
    set workspaceDisposed(value) {
      lifecycle.disposed = value;
    },
    acknowledgeCommand: agentState.acknowledgeCommand,
    mutate,
    publishConversation: conversationState.publish,
    agentCommandIds: agentState.agentCommandIds,
    trackConversationStream: conversationState.trackStream,
    refreshConversation: reads.refreshConversation,
    selectedTicketID: signals.selectedTicketID,
    setSelectedTicketID: signals.setSelectedTicketID,
    refreshTicketDetail: reads.refreshTicketDetail,
    setError,
    setPendingInterviewAnswer: signals.setPendingInterviewAnswer,
    pendingInterviewAnswer: signals.pendingInterviewAnswer,
    onOpenView: handleOpenViewHint,
  });

  return {
    composerRequests,
    runtimeNavigation,
    spaceActions,
    openWikiSpace,
    projectCommands,
    ticketCommands,
    codingCommands,
    conversationCommands,
  };
}
