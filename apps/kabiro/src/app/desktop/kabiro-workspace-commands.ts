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
      setComposerRequest({
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.replace ? { replace: true } : {}),
        focus: input.focus ?? true,
        nonce: ++nextNonce,
      });
    },
    consumeComposerRequest(nonce) {
      setComposerRequest((cur) => (cur?.nonce === nonce ? undefined : cur));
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
  const { planning, windowState, signals, permissions } = core;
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

  const openWikiSpace = (
    beside = false,
    companion?: SplitPaneSlot | null,
    leftSlot?: SplitPaneSlot,
  ) =>
    windowState.openDocumentPane(() => knowledge.open(), {
      beside,
      space: "wiki",
      companion,
      leftSlot,
    });

  function handleOpenViewHint(hint: OrchestratorOpenViewHint) {
    const split = Boolean(hint.split);
    if (hint.target === "board") spaceActions.openHome();
    else if (hint.target === "ticket" && hint.id) {
      signals.setSelectedTicketID(hint.id);
      if (split) windowState.dockChat();
    } else if (hint.target === "epic" && hint.id) {
      spaceActions.openHome();
      planning.setSelectedEpicID(hint.id);
    } else if (hint.target === "wiki") void openWikiSpace(split);
    else if (hint.target === "ide" && permissions.canDevelopProject()) {
      void spaceActions.openPersonalIDE(split);
    } else if (hint.target === "preview") void spaceActions.openLiveApp(split);
    else if (hint.target === "settings") workspaceActions.openSettings();
  }

  const projectCommands = createProjectCommands(dependencies);
  const codingCommands = createCodingCommands(dependencies);
  const ticketCommands = createTicketCommands({
    core,
    agentState,
    presentation,
    workspaceActions,
    reads,
    openTicketThread: spaceActions.openTicketThread,
    onAutoTechnicalPlanning: () =>
      conversationCommands.beginRequirementsInterview("technical-planning"),
  });
  const conversationCommands = createConversationCommands({
    core,
    agentState,
    presentation,
    reads,
    promptAgent: codingCommands.promptAgent,
    moveTicket: projectCommands.moveTicket,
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
  const isPromptTargetActive = (changeID: string, targetKey: string) =>
    isSelectedChange(changeID) && conversationSelection.key() === targetKey;
  const isBuildTargetCurrent = (changeID: string, targetKey: string) =>
    isPromptTargetActive(changeID, targetKey) &&
    presentation.conversationMode() === "build" &&
    !presentation.historicalCoding();

  const publishIfSelected = (
    changeID: string,
    view: AgentView,
    read?: { revision: number; read: number },
  ) => {
    if (isSelectedChange(changeID)) agentState.publishAgentView(changeID, view, read);
  };

  async function startAgent() {
    if (assistantContextLoading()) return;
    const change = presentation.threadChange();
    if (!change) return;
    const scope = agentState.agentCommandScope("change-start", change.id);
    const targetKey = conversationSelection.key();
    await mutate(async () => {
      if (!isBuildTargetCurrent(change.id, targetKey)) return;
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
      agentState.rememberCodingReasoning(scope, codingReasoning);
      const value = await startCoding({ data: [change.id, { commandId, ...input }] });
      agentState.acknowledgeCommand(scope, commandId);
      publishIfSelected(change.id, value);
      await reads.refreshLifecycleState();
    });
  }

  async function dispatchBuildPrompt(
    changeId: string,
    targetKey: string,
    text: string,
    form?: HTMLFormElement,
  ): Promise<boolean> {
    if (!isBuildTargetCurrent(changeId, targetKey)) return false;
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
      value = await send({
        data: [changeId, { commandId, text, ...(contextId ? { contextId } : {}) }],
      });
    } catch (cause) {
      if (isPromptTargetActive(changeId, targetKey)) {
        markProvisionalUserMessageFailed(targetKey, commandId);
      } else {
        clearProvisionalUserMessage(targetKey, commandId);
      }
      throw cause;
    }
    agentState.acknowledgeCommand(scope, commandId);
    clearProvisionalUserMessage(targetKey, commandId);
    if (isPromptTargetActive(changeId, targetKey)) {
      agentState.publishAgentView(changeId, value);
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

  return {
    startAgent,
    async stopAgent() {
      const change = presentation.threadChange();
      if (!change) return;
      await mutate(async () =>
        publishIfSelected(change.id, await stopCoding({ data: [change.id] })),
      );
    },
    async checkStopStatus() {
      const change = presentation.threadChange();
      if (!change) return;
      const read = agentState.agentReadFence.beginRead();
      await mutate(async () =>
        publishIfSelected(change.id, await getAgentView({ data: [change.id] }), read),
      );
    },
    async promptAgent(event: SubmitEvent) {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      const input = form.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
      const text = input ? readAttachmentContent(input).trim() : "";
      if (text) await sendBuildText(text, form);
    },
    sendBuildText,
  };
}

function createProjectCommands(dependencies: KabiroWorkspaceCommandsDependencies) {
  const { core, controllers, personalDraftKey } = dependencies;
  const { userID, planningStore, planning, workspaces, windowState, signals, error, mutate } = core;
  const { workspaceActions, reads } = controllers;
  const { personalDrafts, ticketDrafts } = signals;

  async function runPlanning(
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

  const runTicketPlanning = (
    projectId: string,
    ticketId: string,
    key: string,
    mutation: Promise<unknown>,
  ) => runPlanning(projectId, key, mutation, () => reads.refreshTicketDetail(ticketId));

  const primaryDraftTabID = (projectID: string) => `ticket-draft:${projectID}`;
  const storageKeyForDraftTab = (tabID: string) =>
    tabID.replace(/^ticket-draft:/, `ticket-draft:${userID}:`);
  const readDraftForTab = (projectID: string, tabID: string): PersonalTicketDraft | undefined =>
    personalDrafts.get(tabID) ??
    (tabID === primaryDraftTabID(projectID) ? personalDrafts.get(projectID) : undefined);

  function preservePostPublishEdits(draft: PersonalTicketDraft, retained: PersonalTicketDraft) {
    if (
      (retained.title.trim() === draft.title && retained.description === draft.description) ||
      ticketDrafts.has(draft.id)
    )
      return;
    const editing: TicketDraft = {
      title: retained.title,
      description: retained.description,
      requirement: { summary: retained.description, acceptanceCriteria: [], nonGoals: [] },
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
    };
    ticketDrafts.set(draft.id, editing);
    ignoreStorageError(() =>
      localStorage.setItem(`ticket-edit:${userID}:${draft.id}`, JSON.stringify(editing)),
    );
  }

  return {
    async saveEpic(input: EpicEdit, current?: Epic) {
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
      const ok = await runPlanning(projectId, `epic:${id}`, mutation, () => {
        if (signals.selectedProjectID() === projectId) planning.setSelectedEpicID(id);
      });
      if (!ok) throw new Error(error() || t("desktop.errEpicSaveFailed"));
      return true;
    },
    async assignTicketEpic(epicId: string | null) {
      const cur = signals.detail()?.ticket;
      if (!cur) return;
      await runTicketPlanning(
        cur.projectId,
        cur.id,
        `assign-epic:${cur.id}`,
        planningStore.mutate.tickets.assignEpic({
          projectId: cur.projectId,
          ticketId: cur.id,
          expectedVersion: cur.version,
          epicId,
        }),
      );
    },
    async editDependency(kind: "add" | "remove", prerequisiteId: string) {
      const cur = signals.detail()?.ticket;
      if (!cur) return false;
      return runTicketPlanning(
        cur.projectId,
        cur.id,
        `dependency:${cur.id}:${prerequisiteId}`,
        planningStore.mutate.dependencies[kind]({
          projectId: cur.projectId,
          ticketId: cur.id,
          prerequisiteId,
          expectedVersion: cur.version,
        }),
      );
    },
    openTicketDraft(proposed?: PersonalTicketDraft, stage?: "inbox" | "ready") {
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
    },
    async publishTicketDraft(
      draft: PersonalTicketDraft,
      state: "inbox" | "ready",
      projectID: string,
      draftTabID = primaryDraftTabID(projectID),
    ) {
      if (!projectID || readDraftForTab(projectID, draftTabID)?.id !== draft.id) return false;
      const result = await mutate(async () => {
        await planningStore.mutate.tickets.create({
          id: draft.id,
          projectId: projectID,
          title: draft.title,
          description: draft.description,
          state,
        });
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
    },
    moveTicket: (ticket: Ticket, state: "inbox" | "ready") =>
      runTicketPlanning(
        ticket.projectId,
        ticket.id,
        `move:${ticket.id}`,
        planningStore.mutate.tickets.move({
          projectId: ticket.projectId,
          ticketId: ticket.id,
          expectedVersion: ticket.version,
          state,
        }),
      ),
  };
}
