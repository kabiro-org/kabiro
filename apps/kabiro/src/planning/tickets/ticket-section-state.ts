import { ticketProgress } from "#domain/interface";
import type { ProjectAgentEvalSummary } from "#domain/project-agents";
import type { CandidateReviewResult } from "#domain/review";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { plainFailureMessage } from "../../shared/command-error";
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

type BuildPhaseId = "workspace" | "code" | "checks" | "review";
type BuildPhaseState = "done" | "active" | "upcoming";

export type BuildStatusView = {
  phases: ReadonlyArray<{ id: BuildPhaseId; labelKey: TranslationKey; state: BuildPhaseState }>;
  activePhase: BuildPhaseId;
  activityKey: TranslationKey;
  buildActivity: string | undefined;
  todos: readonly AgentTodoItem[] | undefined;
  verificationSummary: string | undefined;
  reviewCriteria: CandidateReviewResult["criteria"] | undefined;
  criteriaPassed: number;
  criteriaTotal: number;
};

export type TicketRecoveryAction = {
  kind: "retry-promotion" | "resume-checks" | "retry-review";
  message: string;
  actionLabel: string;
  run: () => void;
};

const BUILD_PHASES: ReadonlyArray<{ id: BuildPhaseId; labelKey: TranslationKey }> = [
  { id: "workspace", labelKey: "tickets.buildPhaseWorkspace" },
  { id: "code", labelKey: "tickets.buildPhaseCode" },
  { id: "checks", labelKey: "tickets.buildPhaseChecks" },
  { id: "review", labelKey: "tickets.buildPhaseReview" },
];

const TERMINAL_CHANGE_STATES = new Set(["delivered", "delivering", "cancelled", "cancelling"]);
const ACTIVE_CHANGE_STATES = new Set(["branch-pending", "starting", "working", "verifying"]);
const STARTING_RUNTIME_STATES = new Set(["pending", "starting", "provisioning", "booting"]);
const RETRY_REVIEW_STATES = new Set(["incomplete", "failed", "stopped"]);

function resolveActiveBuildPhase(options: {
  change: TicketWorkspaceProps["change"];
  implementationBusy: boolean;
  computeWait: string | null | undefined;
  correctionActive: boolean;
  checksActive: boolean;
  reviewActive: boolean;
}): BuildPhaseId {
  const { change, implementationBusy, computeWait, correctionActive, checksActive, reviewActive } =
    options;
  if (
    correctionActive ||
    (change?.buildTurnPurpose === "review" && isActiveTurnState(change.buildTurnState))
  ) {
    return "code";
  }
  if (reviewActive && !implementationBusy) return "review";
  if (checksActive && (!implementationBusy || change?.implementationState === "committed")) {
    return "checks";
  }
  const activelyCoding =
    change?.implementationState === "working" ||
    change?.buildTurnState === "running" ||
    change?.state === "working";
  const workspaceStarting =
    Boolean(computeWait) ||
    !change ||
    change.state === "branch-pending" ||
    change.state === "starting" ||
    STARTING_RUNTIME_STATES.has(change.runtimeState ?? "") ||
    (change.implementationState === "starting" && change.buildTurnState !== "running");
  if (workspaceStarting && !activelyCoding) return "workspace";
  return "code";
}

function resolveBuildActivityKey(options: {
  activePhase: BuildPhaseId;
  change: TicketWorkspaceProps["change"];
  delivery: TicketWorkspaceProps["delivery"];
  verificationState: string | undefined;
  computeWait: string | null | undefined;
  correctionActive: boolean;
}): TranslationKey {
  const { activePhase, change, delivery, verificationState, computeWait, correctionActive } =
    options;
  if (computeWait) return "tickets.buildActivityComputeWait";
  if (correctionActive) return "tickets.buildActivityFixingChecks";
  if (activePhase === "workspace") {
    return change?.runtimeState === "starting" || change?.runtimeState === "provisioning"
      ? "tickets.buildActivityStartingWorkspace"
      : "tickets.buildActivityPreparingWorkspace";
  }
  if (activePhase === "code") {
    if (change?.buildTurnPurpose === "review") return "tickets.buildActivityAddressingReview";
    if (change?.buildTurnState === "pending" || change?.buildTurnState === "dispatching") {
      return "tickets.buildActivityDispatchingAgent";
    }
    return "tickets.buildActivityWritingCode";
  }
  if (activePhase === "checks") {
    if (delivery?.verificationComputeWait) return "tickets.buildActivityChecksCapacity";
    if (verificationState === "pending" || verificationState === "runner-starting") {
      return "tickets.buildActivityPreparingChecks";
    }
    return "tickets.buildActivityRunningChecks";
  }
  return delivery?.reviewState === "pending"
    ? "tickets.buildActivityPreparingReview"
    : "tickets.buildActivityRunningReview";
}

export function resolveBuildStatus(options: {
  change?: TicketWorkspaceProps["change"];
  delivery?: TicketWorkspaceProps["delivery"];
  implementationBusy: boolean;
  computeWait?: string | null | undefined;
  trashed?: boolean | undefined;
  buildTodos?: readonly AgentTodoItem[] | undefined;
  buildActivity?: string | undefined;
}): BuildStatusView | undefined {
  if (options.trashed) return undefined;
  const { change, delivery, implementationBusy, computeWait } = options;
  if (change && TERMINAL_CHANGE_STATES.has(change.state)) return undefined;

  const verificationState = delivery?.verificationState ?? change?.verificationState;
  const reviewState = delivery?.reviewState;
  const checksPaused = Boolean(delivery?.checksStopId);
  const correctionActive = isActiveTurnState(delivery?.correctionState);
  const checksActive =
    !checksPaused &&
    (["pending", "runner-starting", "running"].includes(verificationState ?? "") ||
      change?.state === "verifying");
  const reviewActive =
    !checksPaused &&
    (["pending", "running"].includes(reviewState ?? "") ||
      (verificationState === "succeeded" &&
        !reviewState &&
        change?.implementationState === "committed" &&
        !implementationBusy));

  const isActive =
    implementationBusy ||
    ACTIVE_CHANGE_STATES.has(change?.state ?? "") ||
    checksActive ||
    reviewActive ||
    correctionActive;
  if (!isActive) return undefined;

  const activePhase = resolveActiveBuildPhase({
    change,
    implementationBusy,
    computeWait,
    correctionActive,
    checksActive,
    reviewActive,
  });
  const activeIndex = BUILD_PHASES.findIndex((phase) => phase.id === activePhase);
  const phases = BUILD_PHASES.map((phase, index) => ({
    ...phase,
    state: (index < activeIndex
      ? "done"
      : index === activeIndex
        ? "active"
        : "upcoming") as BuildPhaseState,
  }));

  const buildActivity = options.buildActivity?.trim() || undefined;
  const todos = options.buildTodos?.length ? options.buildTodos : undefined;
  const verificationSummary = delivery?.verificationSummary?.trim() || undefined;
  const reviewCriteria = delivery?.reviewCriteria?.length ? delivery.reviewCriteria : undefined;
  const criteriaTotal = reviewCriteria?.length ?? 0;
  const criteriaPassed = reviewCriteria?.filter((item) => item.status === "passed").length ?? 0;

  return {
    phases,
    activePhase,
    activityKey: resolveBuildActivityKey({
      activePhase,
      change,
      delivery,
      verificationState,
      computeWait,
      correctionActive,
    }),
    buildActivity,
    todos,
    verificationSummary,
    reviewCriteria,
    criteriaPassed,
    criteriaTotal,
  };
}

function canRetryReviewChange(change: TicketWorkspaceProps["change"]): boolean {
  if (!change) return false;
  if (change.state === "active") return true;
  const recoverableState = change.state === "starting" || change.state === "failed";
  const stoppedRuntime = change.runtimeState === "stopped" || change.runtimeState === "failed";
  return recoverableState && stoppedRuntime;
}

export function resolveTicketRecoveryAction(options: {
  workspace: TicketWorkspaceProps;
  implementationBusy: boolean;
  canDeliver: boolean;
}): TicketRecoveryAction | undefined {
  const { workspace, implementationBusy, canDeliver } = options;
  const ticket = workspace.current.ticket;
  const change = workspace.change;
  const delivery = workspace.delivery;
  if (ticket.trashedAt || !change) return undefined;

  if (
    workspace.canDevelop &&
    workspace.onRetryPromotion &&
    change.state === "delivering" &&
    delivery?.mergeState === "succeeded" &&
    delivery.promotionState === "failed" &&
    delivery.promotionId
  ) {
    return {
      kind: "retry-promotion",
      message: delivery.promotionFailure
        ? plainFailureMessage(delivery.promotionFailure)
        : t("tickets.checksMainPreviewNeedsAttention"),
      actionLabel: t("tickets.actionRetryMainPreview"),
      run: () => workspace.onRetryPromotion?.(change.id),
    };
  }

  if (
    workspace.canDevelop &&
    workspace.onResumeChecks &&
    !implementationBusy &&
    (delivery?.checksStopId || delivery?.checksRetryAttemptId)
  ) {
    return {
      kind: "resume-checks",
      message: delivery.checksStopId
        ? t("tickets.checksDetailPaused")
        : delivery.verificationPreparationFailure
          ? plainFailureMessage(delivery.verificationPreparationFailure)
          : t("tickets.checksEnvFailed"),
      actionLabel: delivery.checksStopId
        ? t("tickets.actionResumeChecks")
        : t("tickets.actionRetryChecks"),
      run: () => workspace.onResumeChecks?.(change.id),
    };
  }

  if (
    !canDeliver &&
    !implementationBusy &&
    workspace.onRetryReview &&
    canRetryReviewChange(change) &&
    RETRY_REVIEW_STATES.has(delivery?.reviewState ?? "")
  ) {
    return {
      kind: "retry-review",
      message:
        delivery?.reviewState === "incomplete"
          ? t("tickets.checksAutoReviewIncomplete")
          : t("tickets.checksAutoReviewInterrupted"),
      actionLabel: t("tickets.actionRetryReview"),
      run: () => workspace.onRetryReview?.(change.id),
    };
  }

  return undefined;
}

type CheckDetailsInput = TicketWorkspaceProps["delivery"];

export function resolveAlertOnlyLabel(
  details: CheckDetailsInput,
  hasPrepFailure: boolean,
  waitingForCapacity: boolean,
): string | undefined {
  if (details?.checksStopId) return t("tickets.checksPaused");
  if (details?.promotionFailure) return t("tickets.checksMainPreviewNeedsAttention");
  if (details?.cleanupError) return t("tickets.checksCleanupAttention");
  if (hasPrepFailure) return t("tickets.checksPrepNeedsAttention");
  if (waitingForCapacity) return t("tickets.checksWaitingCapacity");
  return undefined;
}

function resolveSucceededVerificationLabel(reviewState: string | undefined): string {
  if (reviewState === "passed") return t("tickets.checksAndReviewPassed");
  if (reviewState === "changes-requested") return t("tickets.checksReviewFoundDefects");
  if (reviewState === "incomplete") return t("tickets.checksAutoReviewIncomplete");
  if (["failed", "stopped", "uncertain"].includes(reviewState ?? ""))
    return t("tickets.checksAutoReviewInterrupted");
  return t("tickets.checksRunningAutoReview");
}

export function resolveVerificationStateLabel(
  details: CheckDetailsInput,
  waitingForCapacity: boolean,
): string | undefined {
  switch (details?.verificationState) {
    case "succeeded":
      return resolveSucceededVerificationLabel(details.reviewState);
    case "failed":
      return details.verificationFailureKind === "execution-failed"
        ? t("tickets.checksEnvFailed")
        : t("tickets.checksNeedAttention");
    case "running":
      return t("tickets.checksRunning");
    case "runner-starting":
    case "pending":
      if (details.verificationPreparationFailure) return t("tickets.checksPrepNeedsAttention");
      return waitingForCapacity ? t("tickets.checksWaitingCapacity") : t("tickets.checksPreparing");
    case "cancelled":
      return t("tickets.checksStopped");
    default:
      return undefined;
  }
}

export function resolveCheckDetailSummary(
  details: CheckDetailsInput,
  unsubmitted: boolean,
  passed: boolean,
  waitingForCapacity: boolean,
): string {
  if (unsubmitted) return t("tickets.checksDetailUnsubmitted");
  if (details?.checksStopId) return t("tickets.checksDetailPaused");
  if (details?.promotionState) return t("tickets.checksDetailMerged");
  if (details?.approvedAt) return t("tickets.checksDetailApproved");
  if (passed) return t("tickets.checksDetailNeedsApproval");
  if (waitingForCapacity) return t("tickets.checksCapacityMessage");
  return t("tickets.checksDetailBlocked");
}

export function resolveBuildingDetailSummary(
  verificationState: string | undefined,
  preparing: boolean | undefined,
): string {
  if (verificationState) return t("tickets.checksDetailCorrectionsNotApproved");
  return preparing ? t("tickets.checksDetailPreparing") : t("tickets.checksDetailImplementing");
}

export function isCheckBusy(
  details: CheckDetailsInput,
  building: boolean,
  unsubmitted: boolean,
): boolean {
  if (isActiveTurnState(details?.correctionState) || building) return true;
  if (unsubmitted) return false;
  if (["pending", "runner-starting", "running"].includes(details?.verificationState ?? ""))
    return true;
  return (
    details?.verificationState === "succeeded" &&
    (!details.reviewState || ["pending", "running"].includes(details.reviewState))
  );
}
