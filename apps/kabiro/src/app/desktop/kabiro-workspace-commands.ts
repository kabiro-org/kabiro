import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createSignal } from "solid-js";
import type { ConversationMode, NonTicketConversationSpace } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
import type { ConversationView } from "../../agents/orchestrator/contracts";
import type { createConversationSelection } from "../../agents/orchestrator/selection";
import {
  type Change,
  type PersonalTicketDraft,
  readPersonalTicketDraft,
  type Ticket,
  type TicketDraft,
} from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { RuntimeAttempt } from "../../coding/runtime/contracts";
import type { ActivityNavigationRequest } from "../../coding/workspace/ide-messages";
import type { createWorkspaceState } from "../../coding/workspace/state";
import { readAttachmentContent } from "../../planning/attachments/composer";
import type { createKnowledgeState } from "../../planning/knowledge/state";
import type { Epic } from "../../planning/projects/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
import type { EpicEdit } from "../../planning/tickets/epic-controls";
import {
  getAgentView,
  requestCodingChanges,
  sendCodingPrompt,
  startCoding,
  stopCoding,
} from "../../platform/server-functions/agent";
import { serverCall } from "../../platform/server-functions/result";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import type { PlanningClient, PlanningMutationHandle } from "../realtime/planning-state";
import { createChangeEffect } from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { DesktopMutation, ReadTicketDetail, TicketDetail } from "./contracts";
import { createConversationCommands, type OrchestratorOpenViewHint } from "./conversation-commands";
import {
  clearProvisionalUserMessage as clearActiveProvisionalUserMessage,
  type createConversationState,
  markProvisionalUserMessageFailed as markActiveProvisionalUserMessageFailed,
  type ProvisionalUserMessage,
  publishProvisionalUserMessage as publishActiveProvisionalUserMessage,
} from "./conversation-state";
import { createDesktopSpaceActions } from "./desktop-space-actions";
import {
  type ChatTarget,
  resolvePersonalDraftOpen,
  type SplitPaneSlot,
} from "./desktop-space-state";
import type {
  createAgentCommandIds,
  createKabiroAgentState,
  ImplementationPreparation,
} from "./kabiro-agent-state";
import {
  type createKabiroStudioState,
  startPersonalWorkspaceWithRetry,
} from "./kabiro-desktop-persistence";
import {
  type createDesktopLifecycleGuard,
  type createKabiroWindowState,
  resolveBesideCompanion,
} from "./kabiro-window-state";
import type { createKabiroWorkspaceActions } from "./kabiro-workspace-actions";
import type { createDesktopReads } from "./reads";
import { createRuntimeNavigation } from "./runtime-navigation";
import { createTicketCommands } from "./ticket-commands";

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
  assistantSpace: () => NonTicketConversationSpace;
  chatTarget: Accessor<ChatTarget>;
  setChatTarget: Setter<ChatTarget>;
  chatHistory: Accessor<ChatTarget[]>;
  setChatHistory: Setter<ChatTarget[]>;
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
  planningStore: PlanningClient;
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
    planningStore,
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

  // Pre-warm or wake the Developer's Personal Workspace when switching to a personal coding chat target.
  createChangeEffect(
    () =>
      [
        signals.selectedProjectID(),
        canDevelopProject(),
        signals.chatTarget().kind,
        windowState.chatDock() !== "closed",
      ] as const,
    ([projectID, canDev, targetKind, chatOpen]) => {
      if (!projectID || !canDev || targetKind !== "coding" || !chatOpen) return;
      const controller = new AbortController();
      void startPersonalWorkspaceWithRetry(projectID, { signal: controller.signal });
      return () => controller.abort();
    },
  );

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
    chatTarget: signals.chatTarget,
    setChatTarget: signals.setChatTarget,
    chatHistory: signals.chatHistory,
    setChatHistory: signals.setChatHistory,
    setActiveStudioFocus: studio.setActiveStudioFocus,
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
      windowState.applySplitCompanion(companion, "document");
      return;
    }
    if (beside && windowState.desktopSpace() !== "wiki") {
      const nextCompanion = resolveBesideCompanion(windowState);
      await knowledge.open();
      windowState.applySplitCompanion(nextCompanion, "document");
      return;
    }
    windowState.clearStageSplit();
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
          if (hint.split) windowState.setChatDock("docked");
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
    planningStore,
    selectedProjectID: signals.selectedProjectID,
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
    assistantSpace: signals.assistantSpace,
    activeStudioFocus: studio.activeStudioFocus,
    setChatTarget: signals.setChatTarget,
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

interface CodingCommandsDependencies {
  assistantContextLoading: () => boolean;
  selectedChange: Accessor<Change | undefined>;
  assistantKey: () => string;
  agentCommandScope: (
    kind: string,
    identity?: string | null | undefined,
    projectID?: string | undefined,
  ) => string;
  mutate: DesktopMutation;
  agentCommandIds: ReturnType<typeof createAgentCommandIds>;
  conversation: Accessor<ConversationView | undefined>;
  acknowledgeCommand: (scope: string, ...commandIds: string[]) => void;
  codingWriterBlocked: () => boolean;
  setError: Setter<string>;
  agent: Accessor<AgentView>;
  chosenCodingReasoning: () => "max" | "medium" | "high" | "xhigh" | undefined;
  publishAgentView: (
    changeID: string,
    view: AgentView,
    read?: ReturnType<() => { revision: number; read: number }>,
    historyRequested?: boolean,
  ) => void;
  refreshLifecycleState: () => Promise<void>;
  conversationMode: () => ConversationMode;
  agentReadFence: {
    beginRead: () => { revision: number; read: number };
    current: (token: { revision: number; read: number }) => boolean;
    commandPublished: () => void;
  };
  historicalCoding: () => boolean;
  correctionTarget: SourceAccessor<string | undefined>;
  publishProvisionalUserMessage?: (scope: string, message: ProvisionalUserMessage) => void;
  markProvisionalUserMessageFailed?: (scope: string, commandId: string) => void;
  clearProvisionalUserMessage?: (scope: string, commandId: string) => void;
}

export function createCodingCommands(dependencies: CodingCommandsDependencies) {
  function buildTargetCurrent(changeID: string, contextKey: string) {
    return (
      dependencies.selectedChange()?.id === changeID &&
      dependencies.assistantKey() === contextKey &&
      dependencies.conversationMode() === "build" &&
      !dependencies.historicalCoding()
    );
  }

  async function startAgent() {
    if (dependencies.assistantContextLoading()) return;
    const change = dependencies.selectedChange();
    if (!change) return;
    if (dependencies.codingWriterBlocked()) {
      dependencies.setError(t("desktop.errWriterBlockedStart"));
      return;
    }
    const scope = dependencies.agentCommandScope("change-start", change.id);
    const targetKey = dependencies.assistantKey();
    await dependencies.mutate(async () => {
      if (!buildTargetCurrent(change.id, targetKey)) return;
      const codingReasoning = dependencies.agent().turn
        ? undefined
        : dependencies.chosenCodingReasoning();
      const contextId = dependencies.conversation()?.contextId;
      const input = {
        ...(codingReasoning ? { codingReasoning } : {}),
        ...(contextId ? { contextId } : {}),
      };
      const commandId = dependencies.agentCommandIds.forInput(
        scope,
        codingReasoning ? JSON.stringify({ changeID: change.id, ...input }) : change.id,
      );
      const value = await serverCall(startCoding({ data: [change.id, { commandId, ...input }] }));
      dependencies.acknowledgeCommand(scope, commandId);
      if (dependencies.selectedChange()?.id === change.id)
        dependencies.publishAgentView(change.id, value);
      await dependencies.refreshLifecycleState();
    });
  }

  async function stopAgent() {
    const change = dependencies.selectedChange();
    if (!change) return;
    await dependencies.mutate(async () => {
      const value = await serverCall(stopCoding({ data: [change.id] }));
      if (dependencies.selectedChange()?.id === change.id)
        dependencies.publishAgentView(change.id, value);
    });
  }

  async function checkStopStatus() {
    const change = dependencies.selectedChange();
    if (!change) return;
    const read = dependencies.agentReadFence.beginRead();
    await dependencies.mutate(async () => {
      const value = await serverCall(getAgentView({ data: [change.id] }));
      if (dependencies.selectedChange()?.id === change.id)
        dependencies.publishAgentView(change.id, value, read);
    });
  }

  function promptTargetStillActive(changeID: string, targetKey: string) {
    return (
      dependencies.selectedChange()?.id === changeID && dependencies.assistantKey() === targetKey
    );
  }

  function resetSubmittedMessage(form: HTMLFormElement, text: string) {
    // Pending disables the composer, so FormData omits its submitted value.
    const input = form.elements.namedItem("message") as HTMLTextAreaElement | null;
    if (input && readAttachmentContent(input).trim() === text) form.reset();
  }

  async function executePromptMutation(
    change: Change,
    form: HTMLFormElement,
    text: string,
    scope: string,
    contextId: string | undefined,
    targetKey: string,
  ) {
    if (!buildTargetCurrent(change.id, targetKey)) return;
    const publishProvisionalUser =
      dependencies.publishProvisionalUserMessage ?? publishActiveProvisionalUserMessage;
    const markProvisionalUserFailed =
      dependencies.markProvisionalUserMessageFailed ?? markActiveProvisionalUserMessageFailed;
    const clearProvisionalUser =
      dependencies.clearProvisionalUserMessage ?? clearActiveProvisionalUserMessage;
    const commandId = dependencies.agentCommandIds.forInput(
      scope,
      JSON.stringify({ changeID: change.id, text }),
      text,
    );
    publishProvisionalUser(targetKey, {
      commandId,
      text,
      createdAt: new Date().toISOString(),
      state: "sending",
    });
    const send =
      dependencies.correctionTarget() === change.id ? requestCodingChanges : sendCodingPrompt;
    let value: AgentView;
    try {
      value = await serverCall(
        send({
          data: [change.id, { commandId, text, ...(contextId ? { contextId } : {}) }],
        }),
      );
    } catch (cause) {
      if (promptTargetStillActive(change.id, targetKey)) {
        markProvisionalUserFailed(targetKey, commandId);
      } else {
        clearProvisionalUser(targetKey, commandId);
      }
      throw cause;
    }
    dependencies.acknowledgeCommand(scope, commandId);
    clearProvisionalUser(targetKey, commandId);
    if (promptTargetStillActive(change.id, targetKey)) {
      dependencies.publishAgentView(change.id, value);
      resetSubmittedMessage(form, text);
    }
  }

  async function promptAgent(event: SubmitEvent) {
    event.preventDefault();
    if (dependencies.assistantContextLoading()) return;
    const change = dependencies.selectedChange();
    if (!change) return;
    if (dependencies.codingWriterBlocked()) {
      dependencies.setError(t("desktop.errWriterBlockedSend"));
      return;
    }
    const form = event.currentTarget as HTMLFormElement;
    const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    const text = input ? readAttachmentContent(input).trim() : "";
    if (!text) return;
    const scope = dependencies.agentCommandScope("change-prompt", change.id);
    const contextId = dependencies.conversation()?.contextId ?? undefined;
    const targetKey = dependencies.assistantKey();
    await dependencies.mutate(() =>
      executePromptMutation(change, form, text, scope, contextId, targetKey),
    );
  }

  return {
    startAgent,
    stopAgent,
    checkStopStatus,
    promptAgent,
  };
}

interface ProjectCommandsDependencies {
  mutate: DesktopMutation;
  planningStore: PlanningClient;
  selectedProjectID: SourceAccessor<string | undefined>;
  setSelectedEpicID: Setter<string>;
  error: SourceAccessor<string>;
  detail: Accessor<TicketDetail | undefined>;
  refreshTicketDetail: ReadTicketDetail;
  personalDrafts: Map<
    string,
    {
      id: string;
      title: string;
      description: string;
      stage?: "inbox" | "ready" | undefined;
      attachmentSequence?: number | undefined;
    }
  >;
  personalDraftKey: () => string;
  ticketDrafts: Map<string, TicketDraft>;
  setSelectedTicketID: Setter<string | undefined>;
  setDetail: Setter<TicketDetail | undefined>;
  openWorkspaceTab: (tab: WorkspaceTab, publish?: boolean) => void;
  userID: string;
  workspaces: Pick<ReturnType<typeof createWorkspaceState>, "current" | "update" | "close">;
  workspaceVisible: SourceAccessor<boolean>;
  selectTicket: (ticketID: string, fromInbox?: boolean, read?: boolean, publish?: boolean) => void;
}

export function createProjectCommands(dependencies: ProjectCommandsDependencies) {
  async function runOptimisticPlanningMutation(
    projectId: string,
    key: string,
    mutation: PlanningMutationHandle,
    onClientApplied?: () => void,
    onServerConfirmed?: () => Promise<unknown>,
  ) {
    const clientResult = await dependencies.mutate(
      async () => {
        await mutation.client;
        onClientApplied?.();
      },
      () => dependencies.selectedProjectID() === projectId,
      `planning-client:${key}`,
    );
    if (!clientResult.ok) return false;
    void dependencies.mutate(
      async () => {
        await mutation.server;
        await onServerConfirmed?.();
      },
      () => dependencies.selectedProjectID() === projectId,
      `planning-server:${key}`,
    );
    return true;
  }

  async function saveEpic(input: EpicEdit, current?: Epic) {
    const projectId = dependencies.selectedProjectID();
    if (!projectId) return false;
    const id = current?.id ?? crypto.randomUUID();
    const mutation = current
      ? dependencies.planningStore.mutate.epics.update({
          projectId,
          epicId: id,
          expectedVersion: current.version,
          ...input,
        })
      : dependencies.planningStore.mutate.epics.create({ projectId, id, ...input });
    const ok = await runOptimisticPlanningMutation(projectId, `epic:${id}`, mutation, () => {
      if (dependencies.selectedProjectID() === projectId) dependencies.setSelectedEpicID(id);
    });
    if (!ok) throw new Error(dependencies.error() || t("desktop.errEpicSaveFailed"));
    return true;
  }

  async function assignTicketEpic(epicId: string | null) {
    const current = dependencies.detail()?.ticket;
    if (!current) return;
    const mutation = dependencies.planningStore.mutate.tickets.assignEpic({
      projectId: current.projectId,
      ticketId: current.id,
      expectedVersion: current.version,
      epicId,
    });
    await runOptimisticPlanningMutation(
      current.projectId,
      `assign-epic:${current.id}`,
      mutation,
      undefined,
      () => dependencies.refreshTicketDetail(current.id),
    );
  }

  async function editDependency(kind: "add" | "remove", prerequisiteId: string) {
    const current = dependencies.detail()?.ticket;
    if (!current) return false;
    const mutation = dependencies.planningStore.mutate.dependencies[kind]({
      projectId: current.projectId,
      ticketId: current.id,
      prerequisiteId,
      expectedVersion: current.version,
    });
    return runOptimisticPlanningMutation(
      current.projectId,
      `dependency:${current.id}:${prerequisiteId}`,
      mutation,
      undefined,
      () => dependencies.refreshTicketDetail(current.id),
    );
  }

  function storageKeyForDraftTab(tabID: string): string {
    return tabID.replace(/^ticket-draft:/, `ticket-draft:${dependencies.userID}:`);
  }

  function readDraftForTab(projectID: string, tabID: string): PersonalTicketDraft | undefined {
    const primaryTabID = `ticket-draft:${projectID}`;
    return (
      dependencies.personalDrafts.get(tabID) ??
      (tabID === primaryTabID ? dependencies.personalDrafts.get(projectID) : undefined)
    );
  }

  function preservePostPublishEdits(draft: PersonalTicketDraft, retained: PersonalTicketDraft) {
    if (
      (retained.title.trim() === draft.title && retained.description === draft.description) ||
      dependencies.ticketDrafts.has(draft.id)
    )
      return;
    const editing: TicketDraft = {
      title: retained.title,
      description: retained.description,
      requirement: {
        summary: retained.description,
        acceptanceCriteria: [],
        nonGoals: [],
      },
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
    };
    dependencies.ticketDrafts.set(draft.id, editing);
    try {
      localStorage.setItem(
        `ticket-edit:${dependencies.userID}:${draft.id}`,
        JSON.stringify(editing),
      );
    } catch {
      /* Memory retains later edits for the created Ticket. */
    }
  }

  function openTicketDraft(proposed?: PersonalTicketDraft, stage?: "inbox" | "ready") {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return;
    const primaryTabID = `ticket-draft:${projectID}`;
    const retained =
      readDraftForTab(projectID, primaryTabID) ??
      readPersonalTicketDraft(dependencies.personalDraftKey());
    const resolved = resolvePersonalDraftOpen({
      projectID,
      userID: dependencies.userID,
      primaryStorageKey: dependencies.personalDraftKey(),
      retained,
      proposed,
      stage,
    });
    if (resolved.keepPrimaryIntact) {
      dependencies.personalDrafts.set(primaryTabID, retained);
    }
    dependencies.personalDrafts.set(resolved.tabID, resolved.draft);
    if (resolved.tabID === primaryTabID) {
      dependencies.personalDrafts.set(projectID, resolved.draft);
    }
    if (proposed || stage) {
      try {
        localStorage.setItem(resolved.storageKey, JSON.stringify(resolved.draft));
      } catch {
        /* Memory retains the proposed draft. */
      }
    }
    dependencies.setSelectedTicketID(undefined);
    dependencies.setDetail(undefined);
    dependencies.openWorkspaceTab({
      id: resolved.tabID,
      view: "ticket-draft",
      label: resolved.draft.title || t("desktop.newTicket"),
    });
  }

  async function publishTicketDraft(
    draft: PersonalTicketDraft,
    state: "inbox" | "ready",
    projectID: string,
    draftTabID = `ticket-draft:${projectID}`,
  ) {
    if (!projectID) return false;
    const primaryTabID = `ticket-draft:${projectID}`;
    const ownedDraft = readDraftForTab(projectID, draftTabID);
    if (!ownedDraft || ownedDraft.id !== draft.id) return false;
    const result = await dependencies.mutate(async () => {
      await dependencies.planningStore.mutate.tickets.create({
        id: draft.id,
        projectId: projectID,
        title: draft.title,
        description: draft.description,
        state,
      }).server;
      // Completion belongs to the submitting Project, even after navigation.
      // A replacement stays personal. Later edits to this same Ticket become
      // an ordinary saved-Ticket draft, never a second create with its ID.
      const retained = readDraftForTab(projectID, draftTabID);
      if (!retained || retained.id !== draft.id) return;
      preservePostPublishEdits(draft, retained);
      const activate =
        dependencies.selectedProjectID() === projectID &&
        dependencies.workspaceVisible() &&
        dependencies.workspaces.current()?.activeTabID === draftTabID;
      dependencies.personalDrafts.delete(draftTabID);
      if (draftTabID === primaryTabID) {
        dependencies.personalDrafts.delete(projectID);
      }
      try {
        localStorage.removeItem(storageKeyForDraftTab(draftTabID));
      } catch {
        /* Created work is authoritative even without browser storage. */
      }
      // Keep the original tab identity while converting the retained result.
      dependencies.workspaces.update(
        { id: draftTabID, view: "ticket", ticketID: draft.id, label: draft.title },
        projectID,
      );
      if (!activate) return;
      dependencies.workspaces.close(draftTabID);
      dependencies.selectTicket(draft.id);
      await dependencies.refreshTicketDetail(draft.id);
    });
    return result.ok;
  }

  async function createAgentPlanningTicket(input: {
    title?: string | undefined;
    prompt: string;
  }): Promise<string | undefined> {
    const projectID = dependencies.selectedProjectID();
    const trimmed = input.prompt.trim();
    if (!projectID || !trimmed) return undefined;

    function formatShortAgentTitle(raw: string): string {
      const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? raw;
      const cleaned = firstLine.replace(/[.!?:;]+$/, "").trim();
      const prefixed = /\bagent\b/i.test(cleaned) ? cleaned : `Agent: ${cleaned}`;
      if (prefixed.length <= 58) return prefixed;
      const sliced = prefixed.slice(0, 56);
      const boundary = sliced.lastIndexOf(" ");
      return `${(boundary > 24 ? sliced.slice(0, boundary) : sliced).trimEnd()}…`;
    }

    const title = input.title?.trim() || formatShortAgentTitle(trimmed);
    const ticketID = crypto.randomUUID();
    const result = await dependencies.mutate(async () => {
      await dependencies.planningStore.mutate.tickets.create({
        id: ticketID,
        projectId: projectID,
        title,
        description: trimmed.slice(0, 10_000),
        state: "inbox",
      }).server;
      dependencies.selectTicket(ticketID);
      await dependencies.refreshTicketDetail(ticketID);
    });
    return result.ok ? ticketID : undefined;
  }

  async function moveTicket(ticket: Ticket, state: "inbox" | "ready") {
    const mutation = dependencies.planningStore.mutate.tickets.move({
      projectId: ticket.projectId,
      ticketId: ticket.id,
      expectedVersion: ticket.version,
      state,
    });
    return runOptimisticPlanningMutation(
      ticket.projectId,
      `move:${ticket.id}`,
      mutation,
      undefined,
      () => dependencies.refreshTicketDetail(ticket.id),
    );
  }

  return {
    saveEpic,
    assignTicketEpic,
    editDependency,
    openTicketDraft,
    publishTicketDraft,
    createAgentPlanningTicket,
    moveTicket,
  };
}
