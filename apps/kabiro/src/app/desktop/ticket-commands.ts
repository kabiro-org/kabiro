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
import { serverCall } from "../../platform/server-functions/result";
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

function forwardFlat<T extends object>(
  raw: Record<string, unknown>,
  aliases: Readonly<Record<string, string>> = {},
): T {
  return new Proxy({} as T, {
    get(_target, key) {
      if (typeof key !== "string") return undefined;
      const sourceKey = aliases[key] ?? key;
      return sourceKey in raw ? raw[sourceKey] : undefined;
    },
  });
}

function normalizeTicketDeps(rawDeps: TicketCommandsDependencies): TicketCommandsDependencies {
  if ("core" in rawDeps) return rawDeps;
  const raw = rawDeps as unknown as Record<string, unknown>;
  const flat = <T extends object>() => forwardFlat<T>(raw);
  return {
    core: {
      signals: flat(),
      board: flat(),
      planning: flat(),
      permissions: flat(),
      windowState: flat(),
      mutate: (...args) => (raw["mutate"] as DesktopCore["mutate"])(...args),
    },
    agentState: flat(),
    presentation: flat(),
    workspaceActions: flat(),
    reads: flat(),
    openTicketThread:
      "openTicketThread" in raw
        ? (raw["openTicketThread"] as TicketCommandsDependencies["openTicketThread"])
        : undefined,
    onAutoTechnicalPlanning:
      "onAutoTechnicalPlanning" in raw
        ? (raw["onAutoTechnicalPlanning"] as TicketCommandsDependencies["onAutoTechnicalPlanning"])
        : undefined,
  };
}

export function createTicketCommands(rawDependencies: TicketCommandsDependencies) {
  const dependencies = normalizeTicketDeps(rawDependencies);
  const { signals, board, planning, permissions, windowState, mutate } = dependencies.core;
  const { agentState, presentation, workspaceActions, reads } = dependencies;

  async function runIdempotentCommand<T>(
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
  ): Promise<void> {
    await mutate(async () => {
      const value = await execute();
      if (presentation.selectedChange()?.id === changeID) signals.setDelivery(value);
      if (refreshLifecycle) await reads.refreshLifecycleState();
    });
  }

  async function saveTicketDocument(input: TicketDraft, ticketID: string) {
    const current = signals.detail();
    const revision = presentation.latestRevision();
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
    const result = await mutate(
      async () => {
        const saved = await runIdempotentCommand(scope, payload, (commandId) =>
          serverCall(saveTicket({ data: [ticketID, { commandId, ...payload }] })),
        );
        // A competing read may supersede this refresh. The write's exact base
        // comes from its acknowledgement, never whichever projection arrives first.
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
      const saved = await runIdempotentCommand(
        `confirm:${current.ticket.id}`,
        payload,
        (commandId) =>
          serverCall(saveTicket({ data: [current.ticket.id, { commandId, ...payload }] })),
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
      await reads.refreshTicketDetail(current.ticket.id);
    });
    // The editor shows the reason beside the draft, where the person fixes it.
    if (!result.ok && failure) throw new Error(failure);
    return result.ok;
  }

  async function confirmEpicWork(entryID: string, proposal: EpicProposal) {
    const projectID = signals.selectedProjectID();
    if (!projectID) return false;
    const result = await mutate(async () => {
      const value = await runIdempotentCommand(`epic-confirm:${entryID}`, proposal, (commandId) =>
        serverCall(confirmEpicProposal({ data: [projectID, entryID, { commandId, proposal }] })),
      );
      if (signals.selectedProjectID() !== projectID) return;
      planning.setSelectedEpicID(value.epicId);
      windowState.setAgentOpen(false);
      workspaceActions.closeWorkspaceTab(`epic-proposal:${entryID}`);
      const first = value.ticketIds[0];
      if (first) workspaceActions.selectTicket(first, false, false);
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
    const scope = `follow-up:${current.ticket.id}`;
    const input = {
      requirementRevisionId: revision.id,
      expectedDocumentId: current.documentRevisions[0]?.id ?? null,
    };
    await mutate(async () => {
      const result = await runIdempotentCommand(scope, input, (commandId) =>
        serverCall(createTicketFollowUp({ data: [current.ticket.id, { commandId, ...input }] })),
      );
      if (!stillSelected()) return;
      const next = await serverCall(getTicketDetail({ data: [result.ticketId] }));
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
      if (action === "restore" && ticket)
        await serverCall(restoreTicket({ data: [ticketID, ticket.version] }));
      else await serverCall(trashTicket({ data: [ticketID] }));
      await reads.refreshServerState();
    });
  }

  function openCodingOptions(revisionID: string) {
    const projectID = signals.selectedProjectID();
    const ticket = signals.detail()?.ticket;
    if (!projectID || !ticket || !permissions.canDevelopProject() || presentation.selectedChange())
      return;
    const previous = signals.implementationPreparation();
    const previousReasoning =
      previous?.projectID === projectID &&
      previous.ticketID === ticket.id &&
      previous.revisionID === revisionID
        ? previous.reasoning
        : undefined;
    const reasoning =
      agentState.readCodingReasoning?.(`implement:${ticket.id}`, revisionID) ?? previousReasoning;
    signals.setImplementationPreparation({
      projectID,
      ticketID: ticket.id,
      revisionID,
      reasoning,
      failure: undefined,
    });
  }

  async function focusTicketCodingThread(projectID: string, ticketID: string) {
    if (signals.selectedProjectID() !== projectID || signals.selectedTicketID() !== ticketID)
      return;
    if (dependencies.openTicketThread) {
      await dependencies.openTicketThread(ticketID);
      return;
    }
    signals.setChatTarget({ kind: "ticket", ticketID });
    windowState.setAgentOpen(true);
    await reads.refreshConversation(projectID, ticketID).catch(() => undefined);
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
        await serverCall(
          requestImplementation({
            data: [ticket.id, { commandId, revisionId: revisionID, ...options }],
          }),
        );
      } catch (cause) {
        if (!prepared) throw cause;
        signals.setImplementationPreparation((current) =>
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
      agentState.acknowledgeCommand(scope, commandId);
      await Promise.all([
        reads.refreshLifecycleState(),
        reads.refreshTicketDetail(ticket.id).catch(() => undefined),
      ]);
      await focusTicketCodingThread(projectID, ticket.id);
      if (
        prepared &&
        signals.implementationPreparation() === prepared &&
        signals.selectedProjectID() === projectID &&
        signals.selectedTicketID() === ticket.id &&
        signals.assistantTicketID() === ticket.id
      ) {
        signals.setImplementationPreparation(undefined);
        const change = board.changeFor(ticket.id);
        if (change) signals.setCorrectionTarget(change.id);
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
      (presentation.selectedChange()?.id === changeID ? signals.delivery()?.reviewId : undefined);
    if (!reviewId) return;
    const scope = agentState.agentCommandScope("retry-review", changeID);
    await runDeliveryMutation(changeID, () =>
      runIdempotentCommand(scope, { changeID, reviewId }, (commandId) =>
        serverCall(retryCandidateReview({ data: [changeID, { commandId, reviewId }] })),
      ),
    );
  }

  async function retryPromotion(changeID: string) {
    const target = presentation.selectedChange()?.id === changeID ? signals.delivery() : undefined;
    const promotionId = target?.promotionId;
    if (!promotionId) return;
    const scope = agentState.agentCommandScope("retry-promotion", changeID);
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
    const target = presentation.selectedChange()?.id === changeID ? signals.delivery() : undefined;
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
