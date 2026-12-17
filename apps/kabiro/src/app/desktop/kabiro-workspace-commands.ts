import type { EpicProposal } from "#domain/conversation";
import type { CodingReasoning } from "#domain/models";
import type { TechnicalDesignContent } from "#domain/requirement";
import {
  type PersonalTicketDraft,
  readPersonalTicketDraft,
  type Ticket,
  type TicketDraft,
} from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { Epic } from "../../planning/projects/contracts";
import type { EpicEdit } from "../../planning/tickets/epic-controls";
import { confirmEpicProposal } from "../../platform/server-functions/agents";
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
import {
  assignBoardTicketEpic,
  createBoardTicket,
  mutateBoardDependency,
  optimisticMoveTicket,
  saveBoardEpic,
} from "../realtime/planning-queries";
import type { createAssistantPresentation } from "./assistant-presentation";
import {
  createCodingCommands,
  createConversationCommands,
  type OrchestratorOpenViewHint,
} from "./conversation-commands";
import { createRuntimeNavigation } from "./desktop-runtime-panes";
import { createDesktopSpaceActions } from "./desktop-space-actions";
import { resolvePersonalDraftOpen, type SplitPaneSlot } from "./desktop-space-state";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopControllers, DesktopCore } from "./kabiro-workspace-state";

export interface ComposerRequest {
  readonly text?: string | undefined;
  readonly replace?: boolean | undefined;
  readonly focus: boolean;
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

const ignoreStorageError = (action: () => void) => {
  try {
    action();
  } catch {
    /* Browser storage is best-effort; memory and server state remain authoritative. */
  }
};

function createProjectAndTicketCommands(
  dependencies: KabiroWorkspaceCommandsDependencies,
  openTicketThread: (ticketID: string, recordHistory?: boolean) => Promise<void>,
  onAutoTechnicalPlanning: () => Promise<void>,
) {
  const { core, agentState, presentation, controllers, personalDraftKey } = dependencies;
  const { userID, planning, workspaces, windowState, signals, board, permissions, error, mutate } =
    core;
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
  const runIdempotent = async <T>(
    scope: string,
    input: unknown,
    execute: (commandId: string) => Promise<T>,
  ): Promise<T> => {
    const commandId = agentState.agentCommandIds.forInput(scope, JSON.stringify(input));
    const value = await execute(commandId);
    agentState.acknowledgeCommand(scope, commandId);
    return value;
  };
  const runDeliveryMutation = (
    changeID: string,
    execute: () => Promise<DeliveryView>,
    refreshLifecycle = false,
  ) =>
    mutate(async () => {
      const value = await execute();
      if (presentation.selectedChange()?.id === changeID) signals.setDelivery(value);
      if (refreshLifecycle) await reads.refreshLifecycleState();
    });
  const deliveryFor = (changeID: string) =>
    presentation.selectedChange()?.id === changeID ? signals.delivery() : undefined;

  async function focusImplementedTicket(
    projectID: string,
    ticketID: string,
    prepared: ReturnType<typeof presentation.preparingImplementation>,
  ) {
    if (signals.selectedProjectID() === projectID && signals.selectedTicketID() === ticketID) {
      await openTicketThread(ticketID);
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

  const primaryDraftTabID = (projectID: string) => `ticket-draft:${projectID}`;
  const storageKeyForDraftTab = (tabID: string) =>
    tabID.replace(/^ticket-draft:/, `ticket-draft:${userID}:`);
  const readDraftForTab = (projectID: string, tabID: string): PersonalTicketDraft | undefined =>
    personalDrafts.get(tabID) ??
    (tabID === primaryDraftTabID(projectID) ? personalDrafts.get(projectID) : undefined);

  const projectCommands = {
    async saveEpic(input: EpicEdit, current?: Epic) {
      const projectId = signals.selectedProjectID();
      if (!projectId) return false;
      const id = current?.id ?? crypto.randomUUID();
      const mutation = current
        ? saveBoardEpic(planning.boardQuery, "update", {
            projectId,
            epicId: id,
            expectedVersion: current.version,
            ...input,
          })
        : saveBoardEpic(planning.boardQuery, "create", { projectId, id, ...input });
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
          assignBoardTicketEpic(planning.boardQuery, {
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
            mutateBoardDependency(planning.boardQuery, kind, {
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
          await createBoardTicket(planning.boardQuery, {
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
        })
      ).ok;
    },
    moveTicket: (ticket: Ticket, state: "inbox" | "ready") =>
      runTicketPlanning(
        ticket.projectId,
        ticket.id,
        `move:${ticket.id}`,
        optimisticMoveTicket(planning.boardQuery, {
          projectId: ticket.projectId,
          ticketId: ticket.id,
          expectedVersion: ticket.version,
          state,
        }),
      ),
  };

  const ticketCommands = {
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
          if (signals.selectedTicketID() === ticketID)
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
        } else if (permissions.canDevelopProject() && !(current.technicalDesigns?.length ?? 0)) {
          void onAutoTechnicalPlanning().catch(() => undefined);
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
      void runDeliveryMutation(changeID, () => requestDeliveryApproval({ data: [changeID] }), true),
    async retryReview(changeID: string, explicitReviewID?: string) {
      const reviewId = explicitReviewID ?? deliveryFor(changeID)?.reviewId;
      if (!reviewId) return;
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
      if (!target?.promotionId) return;
      const promotionId = target.promotionId;
      await runDeliveryMutation(
        changeID,
        () =>
          runIdempotent(
            agentState.agentCommandScope("retry-promotion", changeID),
            { changeID, promotionId },
            async (commandId) => {
              if (
                target.mergeState === "succeeded" &&
                target.promotionState === "failed" &&
                target.replacementRuntimeAttemptId &&
                ["failed", "stopped"].includes(target.replacementRuntimeState ?? "")
              )
                await stopRuntimeAttempt({ data: [target.replacementRuntimeAttemptId] });
              return retryStagingPromotion({ data: [changeID, { commandId, promotionId }] });
            },
          ),
        true,
      );
    },
    async resumeChecks(changeID: string) {
      const target = deliveryFor(changeID);
      if (!target?.verificationId) return;
      const input = target.checksStopId
        ? { verificationId: target.verificationId, stopId: target.checksStopId }
        : target.checksRetryAttemptId
          ? { verificationId: target.verificationId, runtimeAttemptId: target.checksRetryAttemptId }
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

  return { projectCommands, ticketCommands };
}

export function createKabiroWorkspaceCommands(dependencies: KabiroWorkspaceCommandsDependencies) {
  const { core, agentState, presentation, controllers } = dependencies;
  const { planning, windowState, signals, permissions } = core;
  const { workspaceActions, knowledge, reads } = controllers;

  let pendingComposerRequest: ComposerRequest | undefined;
  let composerHandler: ((request: ComposerRequest) => boolean) | undefined;
  const flushComposerRequest = () => {
    if (pendingComposerRequest && composerHandler?.(pendingComposerRequest))
      pendingComposerRequest = undefined;
  };
  const composerRequests = {
    requestComposer: (input: { text?: string; replace?: boolean; focus?: boolean }) => {
      pendingComposerRequest = { ...input, focus: input.focus ?? true };
      queueMicrotask(flushComposerRequest);
    },
    registerHandler: (handler: (request: ComposerRequest) => boolean) => {
      composerHandler = handler;
      queueMicrotask(flushComposerRequest);
      return () => {
        if (composerHandler === handler) composerHandler = undefined;
      };
    },
    flush: flushComposerRequest,
  };

  const runtimeNavigation = createRuntimeNavigation(dependencies);
  const spaceActions = createDesktopSpaceActions(dependencies, runtimeNavigation, () =>
    composerRequests.requestComposer({ focus: true }),
  );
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

  const handleOpenViewHint = (hint: OrchestratorOpenViewHint) => {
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
  };

  const codingCommands = createCodingCommands({ core, agentState, presentation, reads });
  const { projectCommands, ticketCommands } = createProjectAndTicketCommands(
    dependencies,
    spaceActions.openTicketThread,
    () => conversationCommands.beginRequirementsInterview("technical-planning"),
  );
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
