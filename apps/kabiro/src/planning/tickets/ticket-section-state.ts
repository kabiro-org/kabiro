import { ticketProgress } from "#domain/interface";
import type { ProjectAgentEvalSummary } from "#domain/project-agents";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import type { TicketWorkspaceProps } from "./ticket-workspace-types";

export function isActiveTurnState(state: string | undefined): boolean {
  return state === "pending" || state === "dispatching" || state === "running";
}

export function effectiveOpenReviewThreads(
  liveCount: number | undefined,
  deliveryCount: number | undefined,
): number | undefined {
  return liveCount ?? deliveryCount;
}

export function technicalDesignStale(
  technical: Pick<TechnicalDesignRevision, "requirementRevisionId"> | undefined,
  latestRevisionID: string | undefined,
): boolean {
  return Boolean(technical && technical.requirementRevisionId !== latestRevisionID);
}

export function resolveHeaderPlanningBadges(options: {
  technicalBadge: TicketTechnicalBadgeState;
  hasChange: boolean;
  hasProposal: boolean;
  technicalPlanningPending: boolean;
  planningBusy: boolean;
  canInterview: boolean;
  clarificationAction: { label: string; status: boolean; working?: boolean | undefined };
}): {
  technicalBadge: { label: string; live: boolean } | undefined;
  clarificationStatus: string | undefined;
} {
  const clarificationWorking =
    options.clarificationAction.working ??
    (options.clarificationAction.label === "Clarification in progress" ||
      options.clarificationAction.label === t("tickets.actionClarificationInProgress"));
  const technicalPlanningActive = Boolean(
    !options.hasChange &&
      !options.hasProposal &&
      options.technicalPlanningPending &&
      (options.planningBusy || (options.clarificationAction.status && clarificationWorking)),
  );
  const technicalBadge =
    options.technicalBadge.kind === "hidden"
      ? undefined
      : options.technicalBadge.kind === "planning-required" && technicalPlanningActive
        ? { label: "Technical planning in progress", live: true }
        : { label: options.technicalBadge.label, live: false };
  const clarificationStatus =
    options.canInterview && options.clarificationAction.status && !technicalPlanningActive
      ? options.clarificationAction.label
      : undefined;
  return { technicalBadge, clarificationStatus };
}

type DocumentFields = {
  id: string;
  ordinal: number;
  createdAt?: string | undefined;
  title: string;
  description: string;
  canonicalContent: string;
  requirementRevisionId: string | null;
};
type ImplementationFields = { id: string; approvedAt?: string | null | undefined };

function documentSignature(document: DocumentFields) {
  return JSON.stringify([document.title, document.description, document.canonicalContent]);
}

// The document that was current when the implementation's requirements were approved.
export function approvedDocument(
  documents: readonly DocumentFields[],
  implementation: ImplementationFields,
) {
  const approvedAt = Date.parse(implementation.approvedAt ?? "");
  if (Number.isNaN(approvedAt)) return undefined;
  const before = documents
    .filter((document) => Date.parse(document.createdAt ?? "") <= approvedAt)
    .sort(
      (a, b) =>
        Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "") || b.ordinal - a.ordinal,
    );
  return (
    before.find((document) => document.requirementRevisionId === implementation.id) ?? before[0]
  );
}

// Compares what the document says, not when it was saved: writing the approved text back
// after an edit leaves nothing to announce. Without a recorded baseline the later save time
// is the only evidence, so the notice stays.
export function documentChangedSinceImplementation(
  documents: readonly DocumentFields[],
  implementation: ImplementationFields | undefined,
) {
  const current = documents[0];
  if (!current || !implementation?.approvedAt) return false;
  const approvedAt = Date.parse(implementation.approvedAt);
  if (Number.isNaN(approvedAt) || !(Date.parse(current.createdAt ?? "") > approvedAt)) return false;
  const baseline = approvedDocument(documents, implementation);
  if (!baseline) return true;
  return baseline.id !== current.id && documentSignature(baseline) !== documentSignature(current);
}

export type TicketTechnicalBadgeState =
  | { kind: "hidden" }
  | { kind: "editing"; label: "Editing technical design" }
  | { kind: "planning-required"; label: "Technical design pending" }
  | { kind: "stale"; label: "Technical design out of date" }
  | { kind: "review-required"; label: "Developer review required" };

export type TicketSaveFeedbackState =
  | { kind: "proposal-private" }
  | { kind: "standard"; state: "saving" | "error" | "dirty" | "saved" | "idle" };

export type TicketActivityNoticeState = { kind: "none" } | { kind: "compute-wait" };

export type TicketProgressBannerState =
  | { kind: "hidden" }
  | {
      kind: "technical-dirty" | "proposal-review" | "incomplete" | "progress";
      message: string;
      hasActionReasonId: boolean;
    };

export type TicketSaveErrorState =
  | { kind: "hidden" }
  | { kind: "conflict"; message: string; saving: boolean }
  | { kind: "retryable"; message: string; saving: boolean }
  | { kind: "error"; message: string };

export function resolveTicketTechnicalBadge(options: {
  workspace: TicketWorkspaceProps;
  hasProposal: boolean;
  technical: TechnicalDesignRevision | undefined;
  technicalDirty: boolean;
}): TicketTechnicalBadgeState {
  const { workspace, hasProposal, technical, technicalDirty } = options;
  if (
    workspace.change ||
    hasProposal ||
    workspace.current.ticket.state !== "ready" ||
    !workspace.latestRevision
  )
    return { kind: "hidden" };
  if (technicalDirty) return { kind: "editing", label: "Editing technical design" };
  if (workspace.current.technicalPlanningPending)
    return { kind: "planning-required", label: "Technical design pending" };
  if (technicalDesignStale(technical, workspace.latestRevision.id))
    return { kind: "stale", label: "Technical design out of date" };
  if (workspace.current.technicalDesignPresent && !workspace.canDevelop)
    return { kind: "review-required", label: "Developer review required" };
  return { kind: "hidden" };
}

export function resolveTicketSaveFeedback(options: {
  hasProposal: boolean;
  editing: boolean;
  hasChanges: boolean;
  saving: boolean;
  editorError: string | undefined;
  savedDocument: boolean;
}): TicketSaveFeedbackState {
  if (
    options.hasProposal &&
    options.editing &&
    options.hasChanges &&
    !options.saving &&
    !options.editorError
  )
    return { kind: "proposal-private" };
  if (options.saving) return { kind: "standard", state: "saving" };
  if (options.editorError) return { kind: "standard", state: "error" };
  if (options.editing && options.hasChanges) return { kind: "standard", state: "dirty" };
  if (options.savedDocument) return { kind: "standard", state: "saved" };
  return { kind: "standard", state: "idle" };
}

export function resolveTicketActivityNotice(
  workspace: Pick<TicketWorkspaceProps, "computeWait">,
): TicketActivityNoticeState {
  if (workspace.computeWait) return { kind: "compute-wait" };
  return { kind: "none" };
}

export function resolveTicketProgressBanner(options: {
  workspace: TicketWorkspaceProps;
  hasProposal: boolean;
  technicalDirty: boolean;
  requirementsIncomplete: boolean;
  incompleteReason: string;
  description: string;
  summary: string;
  implementationBusy: boolean;
  implementationPreparing: boolean;
  openThreads: number | undefined;
}): TicketProgressBannerState {
  const { workspace } = options;
  if (
    workspace.computeWait ||
    workspace.current.ticket.trashedAt ||
    workspace.current.ticket.convertedToEpicId
  )
    return { kind: "hidden" };
  const hasSignal = Boolean(
    workspace.change ||
      workspace.planningBusy ||
      workspace.awaitingAnswer ||
      options.hasProposal ||
      workspace.current.technicalPlanningPending ||
      options.technicalDirty ||
      options.requirementsIncomplete ||
      (!options.description.trim() && !options.summary.trim()),
  );
  if (!hasSignal) return { kind: "hidden" };
  const hasActionReasonId = options.requirementsIncomplete;
  if (options.technicalDirty) {
    return {
      kind: "technical-dirty",
      hasActionReasonId: true,
      message: t("tickets.bannerTechnicalDirty"),
    };
  }
  if (options.hasProposal && !workspace.planningBusy) {
    return {
      kind: "proposal-review",
      hasActionReasonId,
      message: t("tickets.bannerProposalReview"),
    };
  }
  if (options.requirementsIncomplete && !workspace.planningBusy && !workspace.awaitingAnswer) {
    return {
      kind: "incomplete",
      hasActionReasonId: true,
      message: options.incompleteReason,
    };
  }
  if (
    !workspace.change &&
    !workspace.awaitingAnswer &&
    !workspace.planningBusy &&
    workspace.current.technicalPlanningPending
  ) {
    return {
      kind: "progress",
      hasActionReasonId,
      message: t("tickets.bannerTechPlanningUnfinished"),
    };
  }
  const explainsPlanningReason = Boolean(
    !workspace.change && !workspace.awaitingAnswer && workspace.planningBusy,
  );
  return {
    kind: "progress",
    hasActionReasonId: hasActionReasonId || explainsPlanningReason,
    message:
      !workspace.change && workspace.awaitingAnswer
        ? t("tickets.progressInterviewWaiting")
        : ticketProgress({
            ticketState: workspace.current.ticket.state,
            changeState: workspace.change?.state,
            turnState: workspace.change?.buildTurnState,
            turnPurpose: workspace.change?.buildTurnPurpose,
            implementationState: workspace.change?.implementationState,
            building: options.implementationBusy,
            preparing: options.implementationPreparing,
            verificationState: workspace.delivery?.verificationState,
            verificationFailureKind: workspace.delivery?.verificationFailureKind,
            verificationSummary: workspace.delivery?.verificationSummary,
            verificationPreparationFailure: workspace.delivery?.verificationPreparationFailure,
            verificationComputeWait: workspace.delivery?.verificationComputeWait,
            correctionState: workspace.delivery?.correctionState,
            reviewState: workspace.delivery?.reviewState,
            checksPaused: Boolean(workspace.delivery?.checksStopId),
            checksRetryable: Boolean(workspace.delivery?.checksRetryAttemptId),
            threads: options.openThreads,
            approved: Boolean(workspace.delivery?.approvedAt),
            cleanupError: workspace.delivery?.cleanupError,
            promotionState: workspace.delivery?.promotionState,
            deliveryBlock: workspace.deliveryBlock,
            canDevelop: workspace.canDevelop,
            planning: workspace.planningBusy,
            awaitingAnswer: workspace.awaitingAnswer,
            technicalPlanningOutstanding: false,
          }),
  };
}

export function resolveTicketSaveError(options: {
  editorError: string | undefined;
  conflict: boolean;
  saving: boolean;
  hasChanges: boolean;
  hasProposal: boolean;
  title: string;
}): TicketSaveErrorState {
  if (!options.editorError) return { kind: "hidden" };
  if (options.conflict) {
    return { kind: "conflict", message: options.editorError, saving: options.saving };
  }
  if (options.hasChanges && !options.hasProposal && options.title.trim()) {
    return { kind: "retryable", message: options.editorError, saving: options.saving };
  }
  return { kind: "error", message: options.editorError };
}

export function resolveTicketChecksFlags(options: {
  workspace: TicketWorkspaceProps;
  implementationBusy: boolean;
  implementationPreparing: boolean;
}) {
  const { workspace, implementationBusy, implementationPreparing } = options;
  return {
    building: implementationBusy && !workspace.computeWait,
    preparing: implementationPreparing,
    inactive:
      workspace.change?.state !== "active" ||
      workspace.current.ticket.state === "cancelled" ||
      Boolean(workspace.current.ticket.trashedAt),
    unsubmitted:
      workspace.change?.state === "active" &&
      ((workspace.change.implementationState !== undefined &&
        workspace.change.implementationState !== "committed") ||
        ["failed", "stopped", "uncertain"].includes(workspace.change.buildTurnState ?? "")),
  };
}

const PROMOTION_STATE_KEYS: Readonly<Record<string, TranslationKey>> = {
  pending: "tickets.promotionStatePending",
  starting: "tickets.promotionStateStarting",
  switching: "tickets.promotionStateSwitching",
  succeeded: "tickets.promotionStateSucceeded",
  failed: "tickets.promotionStateFailed",
  cancelled: "tickets.promotionStateCancelled",
  superseded: "tickets.promotionStateSuperseded",
};

export function localizePromotionState(state: string | undefined): string {
  const key = state ? PROMOTION_STATE_KEYS[state] : undefined;
  return t(key ?? "tickets.promotionStateUnknown");
}

export interface TicketCheckAlertDetails {
  checksStopId?: string | undefined;
  checksRetryAttemptId?: string | undefined;
  verificationState?: string | undefined;
  verificationPreparationFailure?: string | undefined;
  verificationComputeWait?: boolean | undefined;
  correctionState?: string | undefined;
  reviewState?: string | undefined;
  reviewCurrent?: boolean | undefined;
  promotionFailure?: string | undefined;
  cleanupError?: string | undefined;
}

export function checksWaitingForCapacity(details: TicketCheckAlertDetails | undefined): boolean {
  return Boolean(
    details?.verificationComputeWait &&
      ["pending", "runner-starting"].includes(details.verificationState ?? "") &&
      !details.verificationPreparationFailure &&
      !details.checksStopId &&
      !details.checksRetryAttemptId &&
      !details.reviewState &&
      !isActiveTurnState(details.correctionState),
  );
}

export function hasSuppressedTicketCheckAlert(
  details: TicketCheckAlertDetails | undefined,
  flags: {
    building: boolean;
    unsubmitted?: boolean | undefined;
    inactive?: boolean | undefined;
  },
): boolean {
  if (!details) return false;
  const unsubmitted =
    !details.checksStopId &&
    Boolean(flags.unsubmitted) &&
    !details.reviewCurrent &&
    Boolean(details.verificationState);
  const waitingForCapacity =
    !unsubmitted && !flags.building && !flags.inactive && checksWaitingForCapacity(details);
  const prepFailure =
    !unsubmitted &&
    ["pending", "runner-starting"].includes(details.verificationState ?? "") &&
    Boolean(details.verificationPreparationFailure);
  return Boolean(
    details.checksStopId ||
      waitingForCapacity ||
      prepFailure ||
      details.promotionFailure ||
      details.cleanupError,
  );
}

export function formatAgentEvalGateLine(
  summary: ProjectAgentEvalSummary | undefined,
): { tone: "pass" | "fail" | "pending"; text: string } | undefined {
  if (!summary || summary.total <= 0) return undefined;
  if (summary.failed > 0) {
    return {
      tone: "fail",
      text: t("tickets.checksAgentEvalsFailed", {
        failed: summary.failed,
        total: summary.total,
      }),
    };
  }
  if (summary.pending > 0) {
    return {
      tone: "pending",
      text: t("tickets.checksAgentEvalsPending", {
        pending: summary.pending,
        total: summary.total,
      }),
    };
  }
  return {
    tone: "pass",
    text: t("tickets.checksAgentEvalsPassed", {
      passed: summary.passed,
      total: summary.total,
    }),
  };
}
