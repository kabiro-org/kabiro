import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createSignal } from "solid-js";
import type { NonTicketConversationSpace } from "#domain/conversation";
import type { AgentView } from "../../agents/agent/contracts";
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
import { t } from "../i18n/client";
import type { PlanningClient, PlanningMutationHandle } from "../realtime/planning-state";
import { createChangeEffect } from "../realtime/reads";
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createBoardProjection } from "./board-projection";
import type { DesktopMutation, TicketDetail } from "./contracts";
import { createConversationCommands, type OrchestratorOpenViewHint } from "./conversation-commands";
import {
  clearProvisionalUserMessage,
  type createConversationState,
  markProvisionalUserMessageFailed,
  publishProvisionalUserMessage,
} from "./conversation-state";
import { createDesktopSpaceActions } from "./desktop-space-actions";
import {
  type ChatTarget,
  resolvePersonalDraftOpen,
  type SplitPaneSlot,
} from "./desktop-space-state";
import type { createKabiroAgentState, ImplementationPreparation } from "./kabiro-agent-state";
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

export interface ComposerRequestController {
  readonly composerRequest: Accessor<ComposerRequest | undefined>;
  readonly requestComposer: (input: {
    readonly text?: string | undefined;
    readonly replace?: boolean | undefined;
    readonly focus?: boolean | undefined;
  }) => void;
  readonly consumeComposerRequest: (nonce: number) => void;
}

function createComposerRequestController(): ComposerRequestController {
  let nextNonce = 0;
  const [composerRequest, setComposerRequest] = createSignal<ComposerRequest | undefined>();
  return {
    composerRequest,
    requestComposer(input) {
      nextNonce += 1;
      setComposerRequest({
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.replace ? { replace: true } : {}),
        focus: input.focus ?? true,
        nonce: nextNonce,
      });
    },
    consumeComposerRequest(nonce) {
      setComposerRequest((current) => (current?.nonce === nonce ? undefined : current));
    },
  };
}

function ignoreStorageError(action: () => void) {
  try {
    action();
  } catch {
    /* Browser storage is best-effort; memory and server state remain authoritative. */
  }
}

function formatShortAgentTitle(raw: string): string {
  const firstLine = raw.split(/\r?\n/)[0]?.trim() ?? raw;
  const cleaned = firstLine.replace(/[.!?:;]+$/, "").trim();
  const prefixed = /\bagent\b/i.test(cleaned) ? cleaned : `Agent: ${cleaned}`;
  if (prefixed.length <= 58) return prefixed;
  const sliced = prefixed.slice(0, 56);
  const boundary = sliced.lastIndexOf(" ");
  return `${(boundary > 24 ? sliced.slice(0, boundary) : sliced).trimEnd()}…`;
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
    setError,
    mutate,
    canDevelopProject,
    assistantContextLoading,
    assistantPending,
    clarificationOrigins,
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
    ...signals,
    canDevelopProject,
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
    workspaceTabs: workspaces.tabs,
    activateWorkspaceTab: workspaceActions.activateWorkspaceTab,
    previewTargets: agentState.previewTargets,
  });

  const spaceActions = createDesktopSpaceActions({
    ...signals,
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
    const nextCompanion =
      beside && companion !== undefined
        ? companion
        : beside && windowState.desktopSpace() !== "wiki"
          ? resolveBesideCompanion(windowState)
          : undefined;
    if (nextCompanion === undefined) {
      windowState.clearStageSplit();
      await knowledge.open();
      return;
    }
    await knowledge.open();
    windowState.applySplitCompanion(nextCompanion, "document");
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

  const projectCommands = createProjectCommands(dependencies);
  const codingCommands = createCodingCommands(dependencies);

  const ticketCommands = createTicketCommands({
    ...signals,
    ...reads,
    latestRevision: presentation.latestRevision,
    mutate,
    agentCommandIds: agentState.agentCommandIds,
    acknowledgeCommand: agentState.acknowledgeCommand,
    setAgentOpen: windowState.setAgentOpen,
    openTicketThread: spaceActions.openTicketThread,
    canDevelopProject,
    setSelectedEpicID: planning.setSelectedEpicID,
    closeWorkspaceTab: workspaceActions.closeWorkspaceTab,
    selectTicket: workspaceActions.selectTicket,
    openWorkspaceTab: workspaceActions.openWorkspaceTab,
    ticketList: board.ticketList,
    selectedChange: presentation.selectedChange,
    setError,
    preparingImplementation: presentation.preparingImplementation,
    changeFor: board.changeFor,
    agentCommandScope: agentState.agentCommandScope,
    onAutoTechnicalPlanning: () =>
      conversationCommands.beginRequirementsInterview("technical-planning"),
  });

  const conversationCommands = createConversationCommands({
    ...signals,
    ...reads,
    assistantContextLoading,
    assistantPending,
    canPromptBuild: presentation.canPromptBuild,
    promptAgent: codingCommands.promptAgent,
    activeStudioFocus: studio.activeStudioFocus,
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
    setError,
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

type CodingCommandsDependencies = Pick<
  KabiroWorkspaceCommandsDependencies,
  | "assistantContextLoading"
  | "agentState"
  | "presentation"
  | "conversationSelection"
  | "conversationState"
  | "reads"
  | "signals"
  | "mutate"
>;

export function createCodingCommands(dependencies: CodingCommandsDependencies) {
  const {
    assistantContextLoading,
    agentState,
    presentation,
    conversationSelection,
    conversationState,
    reads,
    signals,
    mutate,
  } = dependencies;

  const isSelectedChange = (changeID: string) => presentation.threadChange()?.id === changeID;
  const promptTargetStillActive = (changeID: string, targetKey: string) =>
    isSelectedChange(changeID) && conversationSelection.key() === targetKey;
  const buildTargetCurrent = (changeID: string, contextKey: string) =>
    promptTargetStillActive(changeID, contextKey) &&
    presentation.conversationMode() === "build" &&
    !presentation.historicalCoding();

  function publishIfSelected(
    changeID: string,
    view: AgentView,
    read?: { revision: number; read: number },
  ) {
    if (isSelectedChange(changeID)) agentState.publishAgentView(changeID, view, read);
  }

  async function startAgent() {
    if (assistantContextLoading()) return;
    const change = presentation.threadChange();
    if (!change) return;
    const scope = agentState.agentCommandScope("change-start", change.id);
    const targetKey = conversationSelection.key();
    await mutate(async () => {
      if (!buildTargetCurrent(change.id, targetKey)) return;
      const codingReasoning = agentState.agent().turn
        ? undefined
        : agentState.chosenCodingReasoning();
      const contextId = conversationState.current()?.contextId;
      const input = {
        ...(codingReasoning ? { codingReasoning } : {}),
        ...(contextId ? { contextId } : {}),
      };
      const commandId = agentState.agentCommandIds.forInput(
        scope,
        codingReasoning ? JSON.stringify({ changeID: change.id, ...input }) : change.id,
      );
      const value = await serverCall(startCoding({ data: [change.id, { commandId, ...input }] }));
      agentState.acknowledgeCommand(scope, commandId);
      publishIfSelected(change.id, value);
      await reads.refreshLifecycleState();
    });
  }

  async function stopAgent() {
    const change = presentation.threadChange();
    if (!change) return;
    await mutate(async () => {
      publishIfSelected(change.id, await serverCall(stopCoding({ data: [change.id] })));
    });
  }

  async function checkStopStatus() {
    const change = presentation.threadChange();
    if (!change) return;
    const read = agentState.agentReadFence.beginRead();
    await mutate(async () => {
      publishIfSelected(change.id, await serverCall(getAgentView({ data: [change.id] })), read);
    });
  }

  async function promptAgent(event: SubmitEvent) {
    event.preventDefault();
    if (assistantContextLoading()) return;
    const change = presentation.threadChange();
    if (!change) return;
    const form = event.currentTarget as HTMLFormElement;
    const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    const text = input ? readAttachmentContent(input).trim() : "";
    if (!text) return;
    const scope = agentState.agentCommandScope("change-prompt", change.id);
    const contextId = conversationState.current()?.contextId ?? undefined;
    const targetKey = conversationSelection.key();
    await mutate(async () => {
      if (!buildTargetCurrent(change.id, targetKey)) return;
      const commandId = agentState.agentCommandIds.forInput(
        scope,
        JSON.stringify({ changeID: change.id, text }),
        text,
      );
      publishProvisionalUserMessage(targetKey, {
        commandId,
        text,
        createdAt: new Date().toISOString(),
        state: "sending",
      });
      const send =
        signals.correctionTarget() === change.id ? requestCodingChanges : sendCodingPrompt;
      let value: AgentView;
      try {
        value = await serverCall(
          send({ data: [change.id, { commandId, text, ...(contextId ? { contextId } : {}) }] }),
        );
      } catch (cause) {
        if (promptTargetStillActive(change.id, targetKey)) {
          markProvisionalUserMessageFailed(targetKey, commandId);
        } else {
          clearProvisionalUserMessage(targetKey, commandId);
        }
        throw cause;
      }
      agentState.acknowledgeCommand(scope, commandId);
      clearProvisionalUserMessage(targetKey, commandId);
      if (promptTargetStillActive(change.id, targetKey)) {
        agentState.publishAgentView(change.id, value);
        // Pending disables the composer, so FormData omits its submitted value.
        const field = form.elements.namedItem("message") as HTMLTextAreaElement | null;
        if (field && readAttachmentContent(field).trim() === text) form.reset();
      }
    });
  }

  return { startAgent, stopAgent, checkStopStatus, promptAgent };
}

type ProjectCommandsDependencies = Pick<
  KabiroWorkspaceCommandsDependencies,
  | "userID"
  | "planningStore"
  | "planning"
  | "workspaces"
  | "windowState"
  | "workspaceActions"
  | "reads"
  | "signals"
  | "error"
  | "mutate"
  | "personalDrafts"
  | "personalDraftKey"
  | "ticketDrafts"
>;

export function createProjectCommands(dependencies: ProjectCommandsDependencies) {
  const {
    userID,
    planningStore,
    planning,
    workspaces,
    windowState,
    workspaceActions,
    reads,
    signals,
    error,
    mutate,
    personalDrafts,
    personalDraftKey,
    ticketDrafts,
  } = dependencies;

  async function runOptimisticPlanningMutation(
    projectId: string,
    key: string,
    mutation: PlanningMutationHandle,
    onClientApplied?: () => void,
    onServerConfirmed?: () => Promise<unknown>,
  ) {
    const isCurrentProject = () => signals.selectedProjectID() === projectId;
    const clientResult = await mutate(
      async () => {
        await mutation.client;
        onClientApplied?.();
      },
      isCurrentProject,
      `planning-client:${key}`,
    );
    if (!clientResult.ok) return false;
    void mutate(
      async () => {
        await mutation.server;
        await onServerConfirmed?.();
      },
      isCurrentProject,
      `planning-server:${key}`,
    );
    return true;
  }

  const runTicketPlanningMutation = (
    projectId: string,
    ticketId: string,
    key: string,
    mutation: PlanningMutationHandle,
  ) =>
    runOptimisticPlanningMutation(projectId, key, mutation, undefined, () =>
      reads.refreshTicketDetail(ticketId),
    );

  async function saveEpic(input: EpicEdit, current?: Epic) {
    const projectId = signals.selectedProjectID();
    if (!projectId) return false;
    const id = current?.id ?? crypto.randomUUID();
    const mutation = current
      ? planningStore.mutate.epics.update({
          projectId,
          epicId: id,
          expectedVersion: current.version,
          ...input,
        })
      : planningStore.mutate.epics.create({ projectId, id, ...input });
    const ok = await runOptimisticPlanningMutation(projectId, `epic:${id}`, mutation, () => {
      if (signals.selectedProjectID() === projectId) planning.setSelectedEpicID(id);
    });
    if (!ok) throw new Error(error() || t("desktop.errEpicSaveFailed"));
    return true;
  }

  async function assignTicketEpic(epicId: string | null) {
    const current = signals.detail()?.ticket;
    if (!current) return;
    await runTicketPlanningMutation(
      current.projectId,
      current.id,
      `assign-epic:${current.id}`,
      planningStore.mutate.tickets.assignEpic({
        projectId: current.projectId,
        ticketId: current.id,
        expectedVersion: current.version,
        epicId,
      }),
    );
  }

  async function editDependency(kind: "add" | "remove", prerequisiteId: string) {
    const current = signals.detail()?.ticket;
    if (!current) return false;
    return runTicketPlanningMutation(
      current.projectId,
      current.id,
      `dependency:${current.id}:${prerequisiteId}`,
      planningStore.mutate.dependencies[kind]({
        projectId: current.projectId,
        ticketId: current.id,
        prerequisiteId,
        expectedVersion: current.version,
      }),
    );
  }

  const primaryDraftTabID = (projectID: string) => `ticket-draft:${projectID}`;
  const storageKeyForDraftTab = (tabID: string) =>
    tabID.replace(/^ticket-draft:/, `ticket-draft:${userID}:`);

  function readDraftForTab(projectID: string, tabID: string): PersonalTicketDraft | undefined {
    return (
      personalDrafts.get(tabID) ??
      (tabID === primaryDraftTabID(projectID) ? personalDrafts.get(projectID) : undefined)
    );
  }

  function preservePostPublishEdits(draft: PersonalTicketDraft, retained: PersonalTicketDraft) {
    if (
      (retained.title.trim() === draft.title && retained.description === draft.description) ||
      ticketDrafts.has(draft.id)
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
    ticketDrafts.set(draft.id, editing);
    ignoreStorageError(() =>
      localStorage.setItem(`ticket-edit:${userID}:${draft.id}`, JSON.stringify(editing)),
    );
  }

  function openTicketDraft(proposed?: PersonalTicketDraft, stage?: "inbox" | "ready") {
    const projectID = signals.selectedProjectID();
    if (!projectID) return;
    const primaryTabID = primaryDraftTabID(projectID);
    const retained =
      readDraftForTab(projectID, primaryTabID) ?? readPersonalTicketDraft(personalDraftKey());
    const resolved = resolvePersonalDraftOpen({
      projectID,
      userID,
      primaryStorageKey: personalDraftKey(),
      retained,
      proposed,
      stage,
    });
    if (resolved.keepPrimaryIntact) personalDrafts.set(primaryTabID, retained);
    personalDrafts.set(resolved.tabID, resolved.draft);
    if (resolved.tabID === primaryTabID) personalDrafts.set(projectID, resolved.draft);
    if (proposed || stage) {
      ignoreStorageError(() =>
        localStorage.setItem(resolved.storageKey, JSON.stringify(resolved.draft)),
      );
    }
    signals.setSelectedTicketID(undefined);
    signals.setDetail(undefined);
    workspaceActions.openWorkspaceTab({
      id: resolved.tabID,
      view: "ticket-draft",
      label: resolved.draft.title || t("desktop.newTicket"),
    });
  }

  async function publishTicketDraft(
    draft: PersonalTicketDraft,
    state: "inbox" | "ready",
    projectID: string,
    draftTabID = primaryDraftTabID(projectID),
  ) {
    if (!projectID) return false;
    const ownedDraft = readDraftForTab(projectID, draftTabID);
    if (!ownedDraft || ownedDraft.id !== draft.id) return false;
    const result = await mutate(async () => {
      await planningStore.mutate.tickets.create({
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
        signals.selectedProjectID() === projectID &&
        windowState.workspaceVisible() &&
        workspaces.current()?.activeTabID === draftTabID;
      personalDrafts.delete(draftTabID);
      if (draftTabID === primaryDraftTabID(projectID)) personalDrafts.delete(projectID);
      ignoreStorageError(() => localStorage.removeItem(storageKeyForDraftTab(draftTabID)));
      // Keep the original tab identity while converting the retained result.
      workspaces.update(
        { id: draftTabID, view: "ticket", ticketID: draft.id, label: draft.title },
        projectID,
      );
      if (!activate) return;
      workspaces.close(draftTabID);
      workspaceActions.selectTicket(draft.id);
      await reads.refreshTicketDetail(draft.id);
    });
    return result.ok;
  }

  async function createAgentPlanningTicket(input: {
    title?: string | undefined;
    prompt: string;
  }): Promise<string | undefined> {
    const projectID = signals.selectedProjectID();
    const trimmed = input.prompt.trim();
    if (!projectID || !trimmed) return undefined;
    const ticketID = crypto.randomUUID();
    const result = await mutate(async () => {
      await planningStore.mutate.tickets.create({
        id: ticketID,
        projectId: projectID,
        title: input.title?.trim() || formatShortAgentTitle(trimmed),
        description: trimmed.slice(0, 10_000),
        state: "inbox",
      }).server;
      workspaceActions.selectTicket(ticketID);
      await reads.refreshTicketDetail(ticketID);
    });
    return result.ok ? ticketID : undefined;
  }

  async function moveTicket(ticket: Ticket, state: "inbox" | "ready") {
    return runTicketPlanningMutation(
      ticket.projectId,
      ticket.id,
      `move:${ticket.id}`,
      planningStore.mutate.tickets.move({
        projectId: ticket.projectId,
        ticketId: ticket.id,
        expectedVersion: ticket.version,
        state,
      }),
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
