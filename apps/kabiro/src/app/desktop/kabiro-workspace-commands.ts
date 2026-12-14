import type { Accessor } from "solid-js";
import { createSignal } from "solid-js";
import type { EpicProposal } from "#domain/conversation";
import type { CodingReasoning } from "#domain/models";
import type { TechnicalDesignContent } from "#domain/requirement";
import type { AgentView } from "../../agents/agent/contracts";
import {
  type PersonalTicketDraft,
  readPersonalTicketDraft,
  type Ticket,
  type TicketDraft,
} from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import { readAttachmentContent } from "../../planning/attachments/composer";
import type { Epic } from "../../planning/projects/contracts";
import type { EpicEdit } from "../../planning/tickets/epic-controls";
import {
  confirmEpicProposal,
  getAgentView,
  requestCodingChanges,
  sendCodingPrompt,
  startCoding,
  stopCoding,
} from "../../platform/server-functions/agents";
import {
  approveDelivery as requestDeliveryApproval,
  resumeVerification,
  retryCandidateReview,
  retryStagingPromotion,
  stopRuntimeAttempt,
} from "../../platform/server-functions/coding";
import {
  createTicketFollowUp,
  getTicketDetail,
  implementTicket as requestImplementation,
  restoreTicket,
  saveTicketDocument as saveTicket,
  saveTicketTechnicalDesign,
  trashTicket,
} from "../../platform/server-functions/planning";
import { plainErrorMessage } from "../../shared/command-error";
import { t } from "../i18n/client";
import type { createAssistantPresentation } from "./assistant-presentation";
import { createConversationCommands, type OrchestratorOpenViewHint } from "./conversation-commands";
import {
  clearProvisionalUserMessage,
  markProvisionalUserMessageFailed,
  publishProvisionalUserMessage,
} from "./conversation-state";
import { createDesktopSpaceActions, createRuntimeNavigation } from "./desktop-space-actions";
import { resolvePersonalDraftOpen, type SplitPaneSlot } from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopControllers, DesktopCore } from "./kabiro-workspace-state";

export interface ComposerRequest {
  readonly text?: string | undefined;
  readonly replace?: boolean | undefined;
  readonly focus: boolean;
  readonly nonce: number;
}

interface ComposerRequestController {
  readonly composerRequest: Accessor<ComposerRequest | undefined>;
  readonly requestComposer: (input: {
    readonly text?: string | undefined;
    readonly replace?: boolean | undefined;
    readonly focus?: boolean | undefined;
  }) => void;
  readonly consumeComposerRequest: (nonce: number) => void;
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

function ignoreStorageError(action: () => void) {
  try {
    action();
  } catch {
    /* Browser storage is best-effort; memory and server state remain authoritative. */
  }
}

export function createKabiroWorkspaceCommands(dependencies: KabiroWorkspaceCommandsDependencies) {
  const { core, agentState, presentation, controllers } = dependencies;
  const { planning, windowState, signals, permissions } = core;
  const { workspaceActions, knowledge, reads } = controllers;

  let nextNonce = 0;
  const [composerRequest, setComposerRequest] = createSignal<ComposerRequest | undefined>();
  const composerRequests: ComposerRequestController = {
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
    else if (hint.target === "ide" && permissions.canDevelopProject())
      void spaceActions.openPersonalIDE(split);
    else if (hint.target === "preview") void spaceActions.openLiveApp(split);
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
      if (isPromptTargetActive(changeId, targetKey))
        markProvisionalUserMessageFailed(targetKey, commandId);
      else clearProvisionalUserMessage(targetKey, commandId);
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
    const change = presentation.threadChange();
    if (assistantContextLoading() || !change || !text) return false;
    const targetKey = conversationSelection.key();
    let ok = false;
    await mutate(async () => {
      ok = await dispatchBuildPrompt(change.id, targetKey, text, form);
    });
    return ok;
  }

  return {
    async startAgent() {
      const change = presentation.threadChange();
      if (assistantContextLoading() || !change) return;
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
    },
    async stopAgent() {
      const change = presentation.threadChange();
      if (change)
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

  const runPlanning = async (
    projectId: string,
    key: string,
    mutation: Promise<unknown>,
    onConfirmed?: () => unknown,
  ) =>
    (
      await mutate(
        async () => {
          await mutation;
          await onConfirmed?.();
        },
        () => signals.selectedProjectID() === projectId,
        `planning:${key}`,
      )
    ).ok;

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
      if (cur)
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
      return cur
        ? runTicketPlanning(
            cur.projectId,
            cur.id,
            `dependency:${cur.id}:${prerequisiteId}`,
            planningStore.mutate.dependencies[kind]({
              projectId: cur.projectId,
              ticketId: cur.id,
              prerequisiteId,
              expectedVersion: cur.version,
            }),
          )
        : false;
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
      if (proposed || stage)
        ignoreStorageError(() =>
          localStorage.setItem(resolved.storageKey, JSON.stringify(resolved.draft)),
        );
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
      return (
        await mutate(async () => {
          await planningStore.mutate.tickets.create({
            id: draft.id,
            projectId: projectID,
            title: draft.title,
            description: draft.description,
            state,
          });
          const retained = readDraftForTab(projectID, draftTabID);
          if (!retained || retained.id !== draft.id) return;
          if (
            (retained.title.trim() !== draft.title || retained.description !== draft.description) &&
            !ticketDrafts.has(draft.id)
          ) {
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
        })
      ).ok;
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

export function createTicketCommands(dependencies: {
  core: Pick<
    DesktopCore,
    "signals" | "board" | "planning" | "permissions" | "windowState" | "mutate"
  >;
  agentState: Pick<
    ReturnType<typeof createKabiroAgentState>,
    | "agentCommandIds"
    | "acknowledgeCommand"
    | "agentCommandScope"
    | "rememberCodingReasoning"
    | "readCodingReasoning"
  >;
  presentation: Pick<
    ReturnType<typeof createAssistantPresentation>,
    "latestRevision" | "selectedChange" | "preparingImplementation"
  >;
  workspaceActions: Pick<
    DesktopControllers["workspaceActions"],
    "closeWorkspaceTab" | "selectTicket" | "openWorkspaceTab"
  >;
  reads: Pick<
    DesktopControllers["reads"],
    "refreshTicketDetail" | "refreshConversation" | "refreshServerState" | "refreshLifecycleState"
  >;
  openTicketThread?: ((ticketID: string, recordHistory?: boolean) => Promise<void>) | undefined;
  onAutoTechnicalPlanning?: (() => Promise<void>) | undefined;
}) {
  const { signals, board, planning, permissions, windowState, mutate } = dependencies.core;
  const { agentState, presentation, workspaceActions, reads } = dependencies;

  async function runIdempotent<T>(
    scope: string,
    input: unknown,
    execute: (commandId: string) => Promise<T>,
  ): Promise<T> {
    const commandId = agentState.agentCommandIds.forInput(scope, JSON.stringify(input));
    const value = await execute(commandId);
    agentState.acknowledgeCommand(scope, commandId);
    return value;
  }

  async function runDeliveryMutation(
    changeID: string,
    execute: () => Promise<DeliveryView>,
    refreshLifecycle = false,
  ) {
    await mutate(async () => {
      const value = await execute();
      if (presentation.selectedChange()?.id === changeID) signals.setDelivery(value);
      if (refreshLifecycle) await reads.refreshLifecycleState();
    });
  }

  const deliveryFor = (changeID: string) =>
    presentation.selectedChange()?.id === changeID ? signals.delivery() : undefined;

  async function focusImplementedTicket(
    projectID: string,
    ticketID: string,
    prepared: ReturnType<typeof presentation.preparingImplementation>,
  ) {
    if (signals.selectedProjectID() === projectID && signals.selectedTicketID() === ticketID) {
      if (dependencies.openTicketThread) {
        await dependencies.openTicketThread(ticketID);
      } else {
        signals.setChatTarget({ kind: "ticket", ticketID });
        windowState.setAgentOpen(true);
        await reads.refreshConversation(projectID, ticketID).catch(() => undefined);
      }
    }
    if (
      prepared &&
      signals.implementationPreparation() === prepared &&
      signals.selectedProjectID() === projectID &&
      signals.selectedTicketID() === ticketID &&
      signals.assistantTicketID() === ticketID
    ) {
      signals.setImplementationPreparation(undefined);
      const change = board.changeFor(ticketID);
      if (change) signals.setCorrectionTarget(change.id);
    }
  }

  return {
    async saveTicketDocument(input: TicketDraft, ticketID: string) {
      const current = signals.detail();
      const owned = current?.ticket.id === ticketID ? current : undefined;
      const expectedVersion = input.expectedVersion ?? owned?.ticket.version;
      if (
        expectedVersion === undefined ||
        (!owned &&
          (input.expectedDocumentId === undefined || input.requirementRevisionId === undefined))
      )
        return undefined;
      const payload = {
        expectedVersion,
        expectedDocumentId:
          input.expectedDocumentId === undefined
            ? (owned?.documentRevisions[0]?.id ?? null)
            : input.expectedDocumentId,
        requirementRevisionId:
          input.requirementRevisionId === undefined
            ? (presentation.latestRevision()?.id ?? null)
            : input.requirementRevisionId,
        title: input.title,
        description: input.description,
        requirement: input.requirement,
      };
      const result = await mutate(
        async () => {
          const saved = await runIdempotent(`document:${ticketID}`, payload, (commandId) =>
            saveTicket({ data: [ticketID, { commandId, ...payload }] }),
          );
          await reads.refreshTicketDetail(ticketID).catch(() => undefined);
          return saved;
        },
        () => signals.selectedTicketID() === ticketID,
        `autosave:${ticketID}`,
      );
      return result.ok ? result.value : undefined;
    },
    async confirmRequirements(draft: TicketDraft, ticketID: string) {
      const current = signals.detail();
      const proposal = current?.proposal;
      if (current?.ticket.id !== ticketID || !proposal) return undefined;
      const result = await mutate(async () => {
        const payload = {
          expectedVersion: proposal.base.version,
          expectedDocumentId: proposal.base.documentId,
          requirementRevisionId: proposal.base.revisionId,
          proposalEntryId: proposal.id,
          title: draft.title,
          description: draft.description,
          requirement: draft.requirement,
        };
        const saved = await runIdempotent(`confirm:${current.ticket.id}`, payload, (commandId) =>
          saveTicket({ data: [current.ticket.id, { commandId, ...payload }] }),
        );
        await reads.refreshTicketDetail(current.ticket.id).catch(() => undefined);
        if (proposal.fullPlanning) {
          windowState.setAgentOpen(true);
          await reads.refreshConversation();
        } else if (
          permissions.canDevelopProject() &&
          !(current.technicalDesigns?.length ?? 0) &&
          dependencies.onAutoTechnicalPlanning
        ) {
          void dependencies.onAutoTechnicalPlanning().catch(() => undefined);
        }
        return saved;
      });
      return result.ok ? result.value : undefined;
    },
    async saveTechnicalDesign(revisionID: string, content: TechnicalDesignContent) {
      const current = signals.detail();
      if (!current || !permissions.canDevelopProject()) return false;
      let failure: string | undefined;
      const result = await mutate(async () => {
        const payload = { expectedRevisionId: revisionID, content };
        await runIdempotent(`technical-design:${current.ticket.id}`, payload, async (commandId) => {
          try {
            await saveTicketTechnicalDesign({
              data: [current.ticket.id, { commandId, ...payload }],
            });
          } catch (cause) {
            if (cause instanceof Error) failure = cause.message;
            throw cause;
          }
        });
        await reads.refreshTicketDetail(current.ticket.id);
      });
      if (!result.ok && failure) throw new Error(failure);
      return result.ok;
    },
    async confirmEpicWork(entryID: string, proposal: EpicProposal) {
      const projectID = signals.selectedProjectID();
      if (!projectID) return false;
      return (
        await mutate(async () => {
          const value = await runIdempotent(`epic-confirm:${entryID}`, proposal, (commandId) =>
            confirmEpicProposal({ data: [projectID, entryID, { commandId, proposal }] }),
          );
          if (signals.selectedProjectID() !== projectID) return;
          planning.setSelectedEpicID(value.epicId);
          windowState.setAgentOpen(false);
          workspaceActions.closeWorkspaceTab(`epic-proposal:${entryID}`);
          if (value.ticketIds[0]) workspaceActions.selectTicket(value.ticketIds[0], false, false);
          await reads.refreshServerState();
        })
      ).ok;
    },
    async createFollowUp() {
      const current = signals.detail();
      const revision = presentation.latestRevision();
      if (!current || !revision) return;
      const projectID = signals.selectedProjectID();
      const stillSelected = () =>
        signals.selectedProjectID() === projectID &&
        signals.selectedTicketID() === current.ticket.id;
      const input = {
        requirementRevisionId: revision.id,
        expectedDocumentId: current.documentRevisions[0]?.id ?? null,
      };
      await mutate(async () => {
        const result = await runIdempotent(`follow-up:${current.ticket.id}`, input, (commandId) =>
          createTicketFollowUp({ data: [current.ticket.id, { commandId, ...input }] }),
        );
        if (!stillSelected()) return;
        const next = await getTicketDetail({ data: [result.ticketId] });
        if (!stillSelected()) return;
        signals.setSelectedTicketID(result.ticketId);
        signals.setDetail(next);
        workspaceActions.openWorkspaceTab({
          id: `ticket:${result.ticketId}`,
          view: "ticket",
          label: next.ticket.title,
          ticketID: result.ticketId,
        });
      });
    },
    async ticketTrashCommand(ticketID: string, action: "trash" | "restore") {
      const ticket =
        signals.detail()?.ticket.id === ticketID
          ? signals.detail()?.ticket
          : board.ticketList().find((item) => item.id === ticketID);
      if (action === "restore" && !ticket) return;
      await mutate(async () => {
        if (action === "restore" && ticket)
          await restoreTicket({ data: [ticketID, ticket.version] });
        else await trashTicket({ data: [ticketID] });
        await reads.refreshServerState();
      });
    },
    openCodingOptions(revisionID: string) {
      const projectID = signals.selectedProjectID();
      const ticket = signals.detail()?.ticket;
      if (
        !projectID ||
        !ticket ||
        !permissions.canDevelopProject() ||
        presentation.selectedChange()
      )
        return;
      const prev = signals.implementationPreparation();
      const prevReasoning =
        prev?.projectID === projectID &&
        prev.ticketID === ticket.id &&
        prev.revisionID === revisionID
          ? prev.reasoning
          : undefined;
      signals.setImplementationPreparation({
        projectID,
        ticketID: ticket.id,
        revisionID,
        reasoning:
          agentState.readCodingReasoning(`implement:${ticket.id}`, revisionID) ?? prevReasoning,
        failure: undefined,
      });
    },
    async implementTicket(revisionID: string, codingReasoning?: CodingReasoning) {
      const projectID = signals.selectedProjectID();
      const ticket = signals.detail()?.ticket;
      if (!ticket || !projectID) return;
      const prepared = presentation.preparingImplementation();
      const scope = `implement:${ticket.id}`;
      await mutate(async () => {
        const technicalID = signals.detail()?.technicalDesigns?.[0]?.id;
        const options = {
          ...(codingReasoning ? { codingReasoning } : {}),
          ...(technicalID ? { technicalDesignRevisionId: technicalID } : {}),
        };
        const commandId = agentState.agentCommandIds.forInput(
          scope,
          JSON.stringify({ ticketID: ticket.id, revisionID, ...options }),
        );
        agentState.rememberCodingReasoning(scope, codingReasoning, revisionID);
        try {
          await requestImplementation({
            data: [ticket.id, { commandId, revisionId: revisionID, ...options }],
          });
        } catch (cause) {
          if (!prepared) throw cause;
          const failure =
            cause instanceof Error
              ? plainErrorMessage(cause.message)
              : t("desktop.errImplementationResponseUnavailable");
          signals.setImplementationPreparation((cur) =>
            cur?.projectID === projectID &&
            cur.ticketID === ticket.id &&
            cur.revisionID === revisionID
              ? { ...cur, failure }
              : cur,
          );
          return;
        }
        agentState.acknowledgeCommand(scope, commandId);
        await Promise.all([
          reads.refreshLifecycleState(),
          reads.refreshTicketDetail(ticket.id).catch(() => undefined),
        ]);
        await focusImplementedTicket(projectID, ticket.id, prepared);
      });
    },
    approveDelivery: (changeID: string) =>
      runDeliveryMutation(changeID, () => requestDeliveryApproval({ data: [changeID] }), true),
    async retryReview(changeID: string, explicitReviewID?: string) {
      const reviewId = explicitReviewID ?? deliveryFor(changeID)?.reviewId;
      if (reviewId)
        await runDeliveryMutation(changeID, () =>
          runIdempotent(
            agentState.agentCommandScope("retry-review", changeID),
            { changeID, reviewId },
            (commandId) => retryCandidateReview({ data: [changeID, { commandId, reviewId }] }),
          ),
        );
    },
    async retryPromotion(changeID: string) {
      const target = deliveryFor(changeID);
      const promotionId = target?.promotionId;
      if (!promotionId) return;
      await runDeliveryMutation(
        changeID,
        () =>
          runIdempotent(
            agentState.agentCommandScope("retry-promotion", changeID),
            { changeID, promotionId },
            async (commandId) => {
              if (
                target?.mergeState === "succeeded" &&
                target?.promotionState === "failed" &&
                target.replacementRuntimeAttemptId &&
                ["failed", "stopped", "stopping"].includes(target.replacementRuntimeState ?? "")
              ) {
                await stopRuntimeAttempt({ data: [target.replacementRuntimeAttemptId] });
              }
              return retryStagingPromotion({ data: [changeID, { commandId, promotionId }] });
            },
          ),
        true,
      );
    },
    async resumeChecks(changeID: string) {
      const target = deliveryFor(changeID);
      const verificationId = target?.verificationId;
      if (!verificationId) return;
      const input = target.checksStopId
        ? { verificationId, stopId: target.checksStopId }
        : target.checksRetryAttemptId
          ? { verificationId, runtimeAttemptId: target.checksRetryAttemptId }
          : undefined;
      if (!input) return;
      await runDeliveryMutation(changeID, () =>
        runIdempotent(
          `${target.checksStopId ? "checks-resume" : "checks-bootstrap-retry"}:${changeID}`,
          input,
          (commandId) => resumeVerification({ data: [changeID, { commandId, ...input }] }),
        ),
      );
    },
  };
}
