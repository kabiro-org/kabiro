import type { Accessor } from "solid-js";
import { createSignal } from "solid-js";
import type { AgentView } from "../../agents/agent/contracts";
import {
  type PersonalTicketDraft,
  readPersonalTicketDraft,
  type Ticket,
  type TicketDraft,
} from "../../coding/change/contracts";
import { readAttachmentContent } from "../../planning/attachments/composer";
import type { Epic } from "../../planning/projects/contracts";
import type { EpicEdit } from "../../planning/tickets/epic-controls";
import {
  getAgentView,
  requestCodingChanges,
  sendCodingPrompt,
  startCoding,
  stopCoding,
} from "../../platform/server-functions/agents";
import { serverCall } from "../../platform/server-functions/result";
import { t } from "../i18n/client";
import type { createAssistantPresentation } from "./assistant-presentation";
import { createConversationCommands, type OrchestratorOpenViewHint } from "./conversation-commands";
import {
  clearProvisionalUserMessage,
  markProvisionalUserMessageFailed,
  publishProvisionalUserMessage,
} from "./conversation-state";
import { createDesktopSpaceActions } from "./desktop-space-actions";
import { resolvePersonalDraftOpen, type SplitPaneSlot } from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import { resolveBesideCompanion } from "./kabiro-window-state";
import type { DesktopControllers, DesktopCore } from "./kabiro-workspace-state";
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

export interface KabiroWorkspaceCommandsDependencies {
  core: DesktopCore;
  agentState: ReturnType<typeof createKabiroAgentState>;
  presentation: ReturnType<typeof createAssistantPresentation>;
  controllers: DesktopControllers;
  personalDraftKey: () => string;
}

export function createKabiroWorkspaceCommands(dependencies: KabiroWorkspaceCommandsDependencies) {
  const { core, agentState, presentation, controllers } = dependencies;
  const {
    planning,
    board,
    windowState,
    studio,
    conversationSelection,
    conversationState,
    lifecycle,
    signals,
    permissions,
    setError,
    mutate,
    assistantContextLoading,
    assistantPending,
  } = core;
  const { workspaceActions, knowledge, reads } = controllers;

  const composerRequests = createComposerRequestController();

  const runtimeNavigation = createRuntimeNavigation({
    core,
    agentState,
    presentation,
    workspaceActions,
    reads,
  });

  const spaceActions = createDesktopSpaceActions({
    core,
    agentState,
    presentation,
    workspaceActions,
    runtimeNavigation,
    reads,
    requestComposerFocus: () => composerRequests.requestComposer({ focus: true }),
  });

  async function openWikiSpace(
    beside = false,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) {
    const nextCompanion =
      beside && companion !== undefined
        ? companion
        : beside && windowState.desktopSpace() !== "wiki"
          ? resolveBesideCompanion(windowState.layoutState())
          : undefined;
    if (nextCompanion === undefined) {
      windowState.clearStageSplit();
      await knowledge.open();
      return;
    }
    await knowledge.open();
    windowState.applySplitCompanion(nextCompanion, "document", leftSlot);
  }

  function handleOpenViewHint(hint: OrchestratorOpenViewHint) {
    switch (hint.target) {
      case "board":
        spaceActions.openHome();
        break;
      case "ticket":
        if (hint.id) {
          signals.setSelectedTicketID(hint.id);
          if (hint.split) windowState.dockChat();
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
        if (permissions.canDevelopProject()) void spaceActions.openPersonalIDE(Boolean(hint.split));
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
    canDevelopProject: permissions.canDevelopProject,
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
    clarificationOrigins: signals.clarificationOrigins,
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

export type DesktopCommands = ReturnType<typeof createKabiroWorkspaceCommands>;

function createCodingCommands(dependencies: KabiroWorkspaceCommandsDependencies) {
  const { core, agentState, presentation, controllers } = dependencies;
  const { assistantContextLoading, conversationSelection, conversationState, signals, mutate } =
    core;
  const { reads } = controllers;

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

  async function dispatchBuildPrompt(
    changeId: string,
    targetKey: string,
    text: string,
    form?: HTMLFormElement,
  ): Promise<boolean> {
    if (!buildTargetCurrent(changeId, targetKey)) return false;
    const scope = agentState.agentCommandScope("change-prompt", changeId);
    const contextId = conversationState.current()?.contextId ?? undefined;
    const commandId = agentState.agentCommandIds.forInput(
      scope,
      JSON.stringify({ changeID: changeId, text }),
      text,
    );
    publishProvisionalUserMessage(targetKey, {
      commandId,
      text,
      createdAt: new Date().toISOString(),
      state: "sending",
    });
    const send = signals.correctionTarget() === changeId ? requestCodingChanges : sendCodingPrompt;
    let value: AgentView;
    try {
      value = await serverCall(
        send({
          data: [changeId, { commandId, text, ...(contextId ? { contextId } : {}) }],
        }),
      );
    } catch (cause) {
      if (promptTargetStillActive(changeId, targetKey)) {
        markProvisionalUserMessageFailed(targetKey, commandId);
      } else {
        clearProvisionalUserMessage(targetKey, commandId);
      }
      throw cause;
    }
    agentState.acknowledgeCommand(scope, commandId);
    clearProvisionalUserMessage(targetKey, commandId);
    if (promptTargetStillActive(changeId, targetKey)) {
      agentState.publishAgentView(changeId, value);
      // Pending disables the composer, so FormData omits its submitted value.
      const field = form?.elements.namedItem("message") as HTMLTextAreaElement | null;
      if (field && readAttachmentContent(field).trim() === text) form?.reset();
    }
    return true;
  }

  async function sendBuildText(text: string, form?: HTMLFormElement): Promise<boolean> {
    if (assistantContextLoading()) return false;
    const change = presentation.threadChange();
    if (!change || !text) return false;
    const targetKey = conversationSelection.key();
    let ok = false;
    await mutate(async () => {
      ok = await dispatchBuildPrompt(change.id, targetKey, text, form);
    });
    return ok;
  }

  async function promptAgent(event: SubmitEvent) {
    event.preventDefault();
    const form = event.currentTarget as HTMLFormElement;
    const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
    const text = input ? readAttachmentContent(input).trim() : "";
    if (!text) return;
    await sendBuildText(text, form);
  }

  return { startAgent, stopAgent, checkStopStatus, promptAgent, sendBuildText };
}

function createProjectCommands(dependencies: KabiroWorkspaceCommandsDependencies) {
  const { core, controllers, personalDraftKey } = dependencies;
  const { userID, planningStore, planning, workspaces, windowState, signals, error, mutate } = core;
  const { workspaceActions, reads } = controllers;
  const { personalDrafts, ticketDrafts } = signals;

  async function runOptimisticPlanningMutation(
    projectId: string,
    key: string,
    mutation: Promise<unknown>,
    onConfirmed?: () => unknown,
  ) {
    const result = await mutate(
      async () => {
        await mutation;
        await onConfirmed?.();
      },
      () => signals.selectedProjectID() === projectId,
      `planning:${key}`,
    );
    return result.ok;
  }

  const runTicketPlanningMutation = (
    projectId: string,
    ticketId: string,
    key: string,
    mutation: Promise<unknown>,
  ) =>
    runOptimisticPlanningMutation(projectId, key, mutation, () =>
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
      label: resolved.draft.title || t("common.newTicket"),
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
      });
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
      });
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
