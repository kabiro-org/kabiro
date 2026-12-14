import type { EpicProposal } from "#domain/conversation";
import type { CodingReasoning } from "#domain/models";
import type { TechnicalDesignContent } from "#domain/requirement";
import type { TicketDraft } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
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
import type { createAssistantPresentation } from "./assistant-presentation";
import type { createKabiroAgentState } from "./kabiro-agent-state";
import type { DesktopControllers, DesktopCore } from "./kabiro-workspace-state";

export interface TicketCommandsDependencies {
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
}

export function createTicketCommands(dependencies: TicketCommandsDependencies) {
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

  async function saveTicketDocument(input: TicketDraft, ticketID: string) {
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
  }

  async function confirmRequirements(draft: TicketDraft, ticketID: string) {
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
  }

  async function saveTechnicalDesign(revisionID: string, content: TechnicalDesignContent) {
    const current = signals.detail();
    if (!current || !permissions.canDevelopProject()) return false;
    let failure: string | undefined;
    const result = await mutate(async () => {
      const payload = { expectedRevisionId: revisionID, content };
      await runIdempotent(`technical-design:${current.ticket.id}`, payload, async (commandId) => {
        try {
          await saveTicketTechnicalDesign({ data: [current.ticket.id, { commandId, ...payload }] });
        } catch (cause) {
          if (cause instanceof Error) failure = cause.message;
          throw cause;
        }
      });
      await reads.refreshTicketDetail(current.ticket.id);
    });
    if (!result.ok && failure) throw new Error(failure);
    return result.ok;
  }

  async function confirmEpicWork(entryID: string, proposal: EpicProposal) {
    const projectID = signals.selectedProjectID();
    if (!projectID) return false;
    const result = await mutate(async () => {
      const value = await runIdempotent(`epic-confirm:${entryID}`, proposal, (commandId) =>
        confirmEpicProposal({ data: [projectID, entryID, { commandId, proposal }] }),
      );
      if (signals.selectedProjectID() !== projectID) return;
      planning.setSelectedEpicID(value.epicId);
      windowState.setAgentOpen(false);
      workspaceActions.closeWorkspaceTab(`epic-proposal:${entryID}`);
      if (value.ticketIds[0]) workspaceActions.selectTicket(value.ticketIds[0], false, false);
      await reads.refreshServerState();
    });
    return result.ok;
  }

  async function createFollowUp() {
    const current = signals.detail();
    const revision = presentation.latestRevision();
    if (!current || !revision) return;
    const projectID = signals.selectedProjectID();
    const stillSelected = () =>
      signals.selectedProjectID() === projectID && signals.selectedTicketID() === current.ticket.id;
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
  }

  async function ticketTrashCommand(ticketID: string, action: "trash" | "restore") {
    const ticket =
      signals.detail()?.ticket.id === ticketID
        ? signals.detail()?.ticket
        : board.ticketList().find((item) => item.id === ticketID);
    if (action === "restore" && !ticket) return;
    await mutate(async () => {
      if (action === "restore" && ticket) await restoreTicket({ data: [ticketID, ticket.version] });
      else await trashTicket({ data: [ticketID] });
      await reads.refreshServerState();
    });
  }

  function openCodingOptions(revisionID: string) {
    const projectID = signals.selectedProjectID();
    const ticket = signals.detail()?.ticket;
    if (!projectID || !ticket || !permissions.canDevelopProject() || presentation.selectedChange())
      return;
    const prev = signals.implementationPreparation();
    const prevReasoning =
      prev?.projectID === projectID && prev.ticketID === ticket.id && prev.revisionID === revisionID
        ? prev.reasoning
        : undefined;
    signals.setImplementationPreparation({
      projectID,
      ticketID: ticket.id,
      revisionID,
      reasoning:
        agentState.readCodingReasoning?.(`implement:${ticket.id}`, revisionID) ?? prevReasoning,
      failure: undefined,
    });
  }

  async function focusImplementedTicketThread(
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

  async function implementTicket(revisionID: string, codingReasoning?: CodingReasoning) {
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
      agentState.rememberCodingReasoning?.(scope, codingReasoning, revisionID);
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
      await focusImplementedTicketThread(projectID, ticket.id, prepared);
    });
  }

  const deliveryFor = (changeID: string) =>
    presentation.selectedChange()?.id === changeID ? signals.delivery() : undefined;

  return {
    saveTicketDocument,
    confirmRequirements,
    saveTechnicalDesign,
    confirmEpicWork,
    createFollowUp,
    ticketTrashCommand,
    openCodingOptions,
    implementTicket,
    approveDelivery: (changeID: string) =>
      runDeliveryMutation(changeID, () => requestDeliveryApproval({ data: [changeID] }), true),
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
      const stopId = target?.checksStopId;
      const runtimeAttemptId = target?.checksRetryAttemptId;
      if (!verificationId) return;
      const input = stopId
        ? { verificationId, stopId }
        : runtimeAttemptId
          ? { verificationId, runtimeAttemptId }
          : undefined;
      if (!input) return;
      await runDeliveryMutation(changeID, () =>
        runIdempotent(
          `${stopId ? "checks-resume" : "checks-bootstrap-retry"}:${changeID}`,
          input,
          (commandId) => resumeVerification({ data: [changeID, { commandId, ...input }] }),
        ),
      );
    },
  };
}
