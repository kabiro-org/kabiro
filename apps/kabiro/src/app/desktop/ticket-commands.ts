import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { z } from "zod";
import type { EpicProposal } from "#domain/conversation";
import { type CodingReasoning, codingReasoningInput } from "#domain/models";
import type { TechnicalDesignContent } from "#domain/requirement";
import type { Change, Ticket, TicketDraft } from "../../coding/change/contracts";
import type { DeliveryView } from "../../coding/delivery/contracts";
import type { createProjectPlanning } from "../../planning/projects/planning";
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
import { serverCall } from "../../platform/server-functions/result";
import { plainErrorMessage } from "../../shared/command-error";
import type { WorkspaceTab } from "../../shared/workspace-tabs";
import { t } from "../i18n/client";
import type { DesktopMutation, ReadTicketDetail, TicketDetail } from "./contracts";
import type { ChatTarget } from "./desktop-space-state";
import type { createAgentCommandIds, ImplementationPreparation } from "./kabiro-agent-state";

interface TicketCommandsDependencies {
  detail: Accessor<TicketDetail | undefined>;
  latestRevision: () => TicketDetail["revisions"][number] | undefined;
  mutate: DesktopMutation;
  agentCommandIds: ReturnType<typeof createAgentCommandIds>;
  acknowledgeCommand: (scope: string, ...commandIds: string[]) => void;
  refreshTicketDetail: ReadTicketDetail;
  setAgentOpen: (value: boolean | ((previous: boolean) => boolean)) => boolean;
  setChatTarget?: Setter<ChatTarget> | undefined;
  openTicketThread?: ((ticketID: string, recordHistory?: boolean) => Promise<void>) | undefined;
  refreshConversation: (
    projectID?: string | undefined,
    ticketID?: string | undefined,
  ) => Promise<void>;
  canDevelopProject: () => boolean;
  selectedProjectID: SourceAccessor<string | undefined>;
  setSelectedEpicID: ReturnType<typeof createProjectPlanning>["setSelectedEpicID"];
  closeWorkspaceTab: (tabID: string) => void;
  selectTicket: (ticketID: string, fromInbox?: boolean, read?: boolean, publish?: boolean) => void;
  refreshServerState: () => Promise<void>;
  selectedTicketID: SourceAccessor<string | undefined>;
  setSelectedTicketID: Setter<string | undefined>;
  setDetail: Setter<TicketDetail | undefined>;
  openWorkspaceTab: (tab: WorkspaceTab, publish?: boolean) => void;
  ticketList: () => Ticket[];
  selectedChange: Accessor<Change | undefined>;
  implementationPreparation: SourceAccessor<ImplementationPreparation | undefined>;
  setError: Setter<string>;
  setImplementationPreparation: Setter<ImplementationPreparation | undefined>;
  preparingImplementation: () => ImplementationPreparation | undefined;
  assistantTicketID: () => string | undefined;
  changeFor: (ticketID: string) => Change | undefined;
  setCorrectionTarget: Setter<string | undefined>;
  setDelivery: Setter<DeliveryView | undefined>;
  refreshLifecycleState: () => Promise<void>;
  onAutoTechnicalPlanning?: () => Promise<void>;
  delivery: Accessor<DeliveryView | undefined>;
  agentCommandScope: (
    kind: string,
    identity?: string | null | undefined,
    projectID?: string | undefined,
  ) => string;
}

export function createTicketCommands(dependencies: TicketCommandsDependencies) {
  async function runIdempotentCommand<T>(
    scope: string,
    input: unknown,
    execute: (commandId: string) => Promise<T>,
  ): Promise<T> {
    const commandId = dependencies.agentCommandIds.forInput(scope, JSON.stringify(input));
    const value = await execute(commandId);
    dependencies.acknowledgeCommand(scope, commandId);
    return value;
  }

  async function runDeliveryMutation(
    changeID: string,
    execute: () => Promise<DeliveryView>,
    refreshLifecycle = false,
  ): Promise<void> {
    await dependencies.mutate(async () => {
      const value = await execute();
      if (dependencies.selectedChange()?.id === changeID) dependencies.setDelivery(value);
      if (refreshLifecycle) await dependencies.refreshLifecycleState();
    });
  }
  async function saveTicketDocument(input: TicketDraft, ticketID: string) {
    const current = dependencies.detail();
    const revision = dependencies.latestRevision();
    const owned = current?.ticket.id === ticketID ? current : undefined;
    const expectedVersion = input.expectedVersion ?? owned?.ticket.version;
    // A disposed editor can never borrow the selected Ticket's revision base.
    if (
      expectedVersion === undefined ||
      (!owned &&
        (input.expectedDocumentId === undefined || input.requirementRevisionId === undefined))
    )
      return undefined;
    const scope = `document:${ticketID}`;
    const payload = {
      expectedVersion,
      expectedDocumentId:
        input.expectedDocumentId === undefined
          ? (owned?.documentRevisions[0]?.id ?? null)
          : input.expectedDocumentId,
      requirementRevisionId:
        input.requirementRevisionId === undefined
          ? (revision?.id ?? null)
          : input.requirementRevisionId,
      title: input.title,
      description: input.description,
      requirement: input.requirement,
    };
    const result = await dependencies.mutate(
      async () => {
        const saved = await runIdempotentCommand(scope, payload, (commandId) =>
          serverCall(saveTicket({ data: [ticketID, { commandId, ...payload }] })),
        );
        // A competing read may supersede this refresh. The write's exact base
        // comes from its acknowledgement, never whichever projection arrives first.
        await dependencies.refreshTicketDetail(ticketID).catch(() => undefined);
        return saved;
      },
      () => dependencies.selectedTicketID() === ticketID,
      `autosave:${ticketID}`,
    );
    return result.ok ? result.value : undefined;
  }

  async function confirmRequirements(draft: TicketDraft, ticketID: string) {
    const current = dependencies.detail();
    const proposal = current?.proposal;
    if (current?.ticket.id !== ticketID || !proposal) return undefined;
    const result = await dependencies.mutate(async () => {
      const payload = {
        expectedVersion: proposal.base.version,
        expectedDocumentId: proposal.base.documentId,
        requirementRevisionId: proposal.base.revisionId,
        proposalEntryId: proposal.id,
        title: draft.title,
        description: draft.description,
        requirement: draft.requirement,
      };
      const saved = await runIdempotentCommand(
        `confirm:${current.ticket.id}`,
        payload,
        (commandId) =>
          serverCall(saveTicket({ data: [current.ticket.id, { commandId, ...payload }] })),
      );
      await dependencies.refreshTicketDetail(current.ticket.id).catch(() => undefined);
      if (proposal.fullPlanning) {
        dependencies.setAgentOpen(true);
        await dependencies.refreshConversation();
      } else if (
        dependencies.canDevelopProject() &&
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
    const current = dependencies.detail();
    if (!current || !dependencies.canDevelopProject()) return false;
    let failure: string | undefined;
    const result = await dependencies.mutate(async () => {
      const payload = { expectedRevisionId: revisionID, content };
      await runIdempotentCommand(
        `technical-design:${current.ticket.id}`,
        payload,
        async (commandId) => {
          try {
            await serverCall(
              saveTicketTechnicalDesign({ data: [current.ticket.id, { commandId, ...payload }] }),
            );
          } catch (cause) {
            if (cause instanceof Error) failure = cause.message;
            throw cause;
          }
        },
      );
      await dependencies.refreshTicketDetail(current.ticket.id);
    });
    // The editor shows the reason beside the draft, where the person fixes it.
    if (!result.ok && failure) throw new Error(failure);
    return result.ok;
  }

  async function confirmEpicWork(entryID: string, proposal: EpicProposal) {
    const projectID = dependencies.selectedProjectID();
    if (!projectID) return false;
    const result = await dependencies.mutate(async () => {
      const value = await runIdempotentCommand(`epic-confirm:${entryID}`, proposal, (commandId) =>
        serverCall(confirmEpicProposal({ data: [projectID, entryID, { commandId, proposal }] })),
      );
      if (dependencies.selectedProjectID() !== projectID) return;
      dependencies.setSelectedEpicID(value.epicId);
      dependencies.setAgentOpen(false);
      dependencies.closeWorkspaceTab(`epic-proposal:${entryID}`);
      const first = value.ticketIds[0];
      if (first) dependencies.selectTicket(first, false, false);
      await dependencies.refreshServerState();
    });
    return result.ok;
  }

  async function createFollowUp() {
    const current = dependencies.detail();
    const revision = dependencies.latestRevision();
    if (!current || !revision) return;
    const projectID = dependencies.selectedProjectID();
    const stillSelected = () =>
      dependencies.selectedProjectID() === projectID &&
      dependencies.selectedTicketID() === current.ticket.id;
    const scope = `follow-up:${current.ticket.id}`;
    const input = {
      requirementRevisionId: revision.id,
      expectedDocumentId: current.documentRevisions[0]?.id ?? null,
    };
    await dependencies.mutate(async () => {
      const result = await runIdempotentCommand(scope, input, (commandId) =>
        serverCall(createTicketFollowUp({ data: [current.ticket.id, { commandId, ...input }] })),
      );
      if (!stillSelected()) return;
      const next = await serverCall(getTicketDetail({ data: [result.ticketId] }));
      if (!stillSelected()) return;
      dependencies.setSelectedTicketID(result.ticketId);
      dependencies.setDetail(next);
      dependencies.openWorkspaceTab({
        id: `ticket:${result.ticketId}`,
        view: "ticket",
        label: next.ticket.title,
        ticketID: result.ticketId,
      });
    });
  }

  async function ticketTrashCommand(ticketID: string, action: "trash" | "restore") {
    const ticket =
      dependencies.detail()?.ticket.id === ticketID
        ? dependencies.detail()?.ticket
        : dependencies.ticketList().find((item) => item.id === ticketID);
    if (action === "restore" && !ticket) return;
    await dependencies.mutate(async () => {
      if (action === "restore" && ticket)
        await serverCall(restoreTicket({ data: [ticketID, ticket.version] }));
      else await serverCall(trashTicket({ data: [ticketID] }));
      await dependencies.refreshServerState();
    });
  }

  function openCodingOptions(revisionID: string) {
    const projectID = dependencies.selectedProjectID();
    const ticket = dependencies.detail()?.ticket;
    if (!projectID || !ticket || !dependencies.canDevelopProject() || dependencies.selectedChange())
      return;
    const previous = dependencies.implementationPreparation();
    let reasoning =
      previous?.projectID === projectID &&
      previous.ticketID === ticket.id &&
      previous.revisionID === revisionID
        ? previous.reasoning
        : undefined;
    try {
      const saved = dependencies.agentCommandIds.latest(`implement:${ticket.id}`);
      if (saved) {
        const input = z
          .object({
            ticketID: z.literal(ticket.id),
            revisionID: z.literal(revisionID),
            codingReasoning: codingReasoningInput.optional(),
          })
          .safeParse(JSON.parse(saved.input));
        if (input.success) reasoning = input.data.codingReasoning;
      }
    } catch (cause) {
      dependencies.setError(
        cause instanceof Error
          ? plainErrorMessage(cause.message)
          : t("desktop.errBrowserRecoveryUnavailable"),
      );
      return;
    }
    dependencies.setImplementationPreparation({
      projectID,
      ticketID: ticket.id,
      revisionID,
      reasoning,
      failure: undefined,
    });
  }

  async function focusTicketCodingThread(projectID: string, ticketID: string) {
    if (
      dependencies.selectedProjectID() !== projectID ||
      dependencies.selectedTicketID() !== ticketID
    )
      return;
    if (dependencies.openTicketThread) {
      await dependencies.openTicketThread(ticketID);
      return;
    }
    dependencies.setChatTarget?.({ kind: "ticket", ticketID });
    dependencies.setAgentOpen(true);
    await dependencies.refreshConversation(projectID, ticketID).catch(() => undefined);
  }

  async function implementTicket(revisionID: string, codingReasoning?: CodingReasoning) {
    const projectID = dependencies.selectedProjectID();
    const ticket = dependencies.detail()?.ticket;
    if (!ticket || !projectID) return;
    const prepared = dependencies.preparingImplementation();
    const scope = `implement:${ticket.id}`;
    await dependencies.mutate(async () => {
      const technicalID = dependencies.detail()?.technicalDesigns?.[0]?.id;
      const options = {
        ...(codingReasoning ? { codingReasoning } : {}),
        ...(technicalID ? { technicalDesignRevisionId: technicalID } : {}),
      };
      const commandId = dependencies.agentCommandIds.forInput(
        scope,
        JSON.stringify({ ticketID: ticket.id, revisionID, ...options }),
      );
      try {
        await serverCall(
          requestImplementation({
            data: [ticket.id, { commandId, revisionId: revisionID, ...options }],
          }),
        );
      } catch (cause) {
        if (!prepared) throw cause;
        dependencies.setImplementationPreparation((current) =>
          current?.projectID === projectID &&
          current.ticketID === ticket.id &&
          current.revisionID === revisionID
            ? {
                ...current,
                failure:
                  cause instanceof Error
                    ? plainErrorMessage(cause.message)
                    : t("desktop.errImplementationResponseUnavailable"),
              }
            : current,
        );
        return;
      }
      dependencies.acknowledgeCommand(scope, commandId);
      await Promise.all([
        dependencies.refreshLifecycleState(),
        dependencies.refreshTicketDetail(ticket.id).catch(() => undefined),
      ]);
      await focusTicketCodingThread(projectID, ticket.id);
      if (
        prepared &&
        dependencies.implementationPreparation() === prepared &&
        dependencies.selectedProjectID() === projectID &&
        dependencies.selectedTicketID() === ticket.id &&
        dependencies.assistantTicketID() === ticket.id
      ) {
        dependencies.setImplementationPreparation(undefined);
        const change = dependencies.changeFor(ticket.id);
        if (change) dependencies.setCorrectionTarget(change.id);
      }
    });
  }

  function approveDelivery(changeID: string) {
    return runDeliveryMutation(
      changeID,
      () => serverCall(requestDeliveryApproval({ data: [changeID] })),
      true,
    );
  }

  async function retryReview(changeID: string, explicitReviewID?: string) {
    const reviewId =
      explicitReviewID ??
      (dependencies.selectedChange()?.id === changeID
        ? dependencies.delivery()?.reviewId
        : undefined);
    if (!reviewId) return;
    const scope = dependencies.agentCommandScope("retry-review", changeID);
    await runDeliveryMutation(changeID, () =>
      runIdempotentCommand(scope, { changeID, reviewId }, (commandId) =>
        serverCall(retryCandidateReview({ data: [changeID, { commandId, reviewId }] })),
      ),
    );
  }

  async function retryPromotion(changeID: string) {
    const target =
      dependencies.selectedChange()?.id === changeID ? dependencies.delivery() : undefined;
    const promotionId = target?.promotionId;
    if (!promotionId) return;
    const scope = dependencies.agentCommandScope("retry-promotion", changeID);
    await runDeliveryMutation(
      changeID,
      () =>
        runIdempotentCommand(scope, { changeID, promotionId }, async (commandId) => {
          // Use the failed replacement's normal cleanup owner, never the Coding
          // Workspace. The retry still requires the server's confirmed cleanup.
          if (
            target?.mergeState === "succeeded" &&
            target?.promotionState === "failed" &&
            target.replacementRuntimeAttemptId &&
            ["failed", "stopped", "stopping"].includes(target.replacementRuntimeState ?? "")
          )
            await serverCall(stopRuntimeAttempt({ data: [target.replacementRuntimeAttemptId] }));
          return serverCall(
            retryStagingPromotion({ data: [changeID, { commandId, promotionId }] }),
          );
        }),
      true,
    );
  }

  async function resumeChecks(changeID: string) {
    const target =
      dependencies.selectedChange()?.id === changeID ? dependencies.delivery() : undefined;
    const verificationId = target?.verificationId;
    const stopId = target?.checksStopId;
    const runtimeAttemptId = target?.checksRetryAttemptId;
    if (!verificationId || (!stopId && !runtimeAttemptId)) return;
    const input = stopId
      ? { verificationId, stopId }
      : runtimeAttemptId
        ? { verificationId, runtimeAttemptId }
        : undefined;
    if (!input) return;
    const scope = `${stopId ? "checks-resume" : "checks-bootstrap-retry"}:${changeID}`;
    await runDeliveryMutation(changeID, () =>
      runIdempotentCommand(scope, input, (commandId) =>
        serverCall(resumeVerification({ data: [changeID, { commandId, ...input }] })),
      ),
    );
  }

  return {
    saveTicketDocument,
    confirmRequirements,
    saveTechnicalDesign,
    confirmEpicWork,
    createFollowUp,
    ticketTrashCommand,
    openCodingOptions,
    implementTicket,
    approveDelivery,
    retryReview,
    retryPromotion,
    resumeChecks,
  };
}
