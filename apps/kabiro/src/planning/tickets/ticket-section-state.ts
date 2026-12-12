import { ticketProgress } from "#domain/interface";
import type { ProjectAgentEvalSummary } from "#domain/project-agents";
import type { CandidateReviewResult } from "#domain/review";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL } from "../../shared/source-review";
import type { TicketWorkspaceProps } from "./ticket-workspace-types";

const PENDING_VERIFICATION_STATES = new Set(["pending", "runner-starting"]);
const ACTIVE_VERIFICATION_STATES = new Set(["pending", "runner-starting", "running"]);
const TERMINAL_CHANGE_STATES = new Set(["delivered", "delivering", "cancelled", "cancelling"]);
const ACTIVE_CHANGE_STATES = new Set(["branch-pending", "starting", "working", "verifying"]);
const STARTING_RUNTIME_STATES = new Set(["pending", "starting", "provisioning", "booting"]);
const RETRY_REVIEW_STATES = new Set(["incomplete", "failed", "stopped"]);

export const isActiveTurnState = (state: string | undefined): boolean =>
  state === "pending" || state === "dispatching" || state === "running";

export const effectiveOpenReviewThreads = (
  liveCount: number | undefined,
  deliveryCount: number | undefined,
): number | undefined => liveCount ?? deliveryCount;

export const technicalDesignStale = (
  technical: Pick<TechnicalDesignRevision, "requirementRevisionId"> | undefined,
  latestRevisionID: string | undefined,
): boolean => Boolean(technical && technical.requirementRevisionId !== latestRevisionID);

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

export function resolveHeaderPlanningBadges(options: {
  technicalBadge: TicketTechnicalBadgeState;
  hasChange: boolean;
  hasProposal: boolean;
  technicalPlanningPending: boolean;
  planningBusy: boolean;
  canInterview: boolean;
  clarificationAction: { label: string; status: boolean; working?: boolean | undefined };
}) {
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
  return {
    technicalBadge:
      options.technicalBadge.kind === "hidden"
        ? undefined
        : options.technicalBadge.kind === "planning-required" && technicalPlanningActive
          ? { label: "Technical planning in progress", live: true }
          : { label: options.technicalBadge.label, live: false },
    clarificationStatus:
      options.canInterview && options.clarificationAction.status && !technicalPlanningActive
        ? options.clarificationAction.label
        : undefined,
  };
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

export function approvedDocument(
  documents: readonly DocumentFields[],
  implementation: { id: string; approvedAt?: string | null | undefined },
) {
  const approvedAt = Date.parse(implementation.approvedAt ?? "");
  if (Number.isNaN(approvedAt)) return undefined;
  const before = documents
    .filter((doc) => Date.parse(doc.createdAt ?? "") <= approvedAt)
    .sort(
      (a, b) =>
        Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "") || b.ordinal - a.ordinal,
    );
  return before.find((doc) => doc.requirementRevisionId === implementation.id) ?? before[0];
}

export function documentChangedSinceImplementation(
  documents: readonly DocumentFields[],
  implementation: { id: string; approvedAt?: string | null | undefined } | undefined,
) {
  const current = documents[0];
  const approvedAt = Date.parse(implementation?.approvedAt ?? "");
  if (!current || !implementation || Number.isNaN(approvedAt)) return false;
  if (!(Date.parse(current.createdAt ?? "") > approvedAt)) return false;
  const baseline = approvedDocument(documents, implementation);
  if (!baseline) return true;
  return (
    baseline.id !== current.id &&
    (baseline.title !== current.title ||
      baseline.description !== current.description ||
      baseline.canonicalContent !== current.canonicalContent)
  );
}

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
  if (options.saving) return { kind: "standard", state: "saving" };
  if (options.editorError) return { kind: "standard", state: "error" };
  if (options.editing && options.hasChanges) {
    return options.hasProposal
      ? { kind: "proposal-private" }
      : { kind: "standard", state: "dirty" };
  }
  return { kind: "standard", state: options.savedDocument ? "saved" : "idle" };
}

export function resolveTicketActivityNotice(
  workspace: Pick<TicketWorkspaceProps, "computeWait">,
): TicketActivityNoticeState {
  return workspace.computeWait ? { kind: "compute-wait" } : { kind: "none" };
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
  const ticket = workspace.current.ticket;
  if (workspace.computeWait || ticket.trashedAt || ticket.convertedToEpicId) {
    return { kind: "hidden" };
  }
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
      hasActionReasonId: options.requirementsIncomplete,
      message: t("tickets.bannerProposalReview"),
    };
  }
  if (options.requirementsIncomplete && !workspace.planningBusy && !workspace.awaitingAnswer) {
    return { kind: "incomplete", hasActionReasonId: true, message: options.incompleteReason };
  }
  if (
    !workspace.change &&
    !workspace.awaitingAnswer &&
    !workspace.planningBusy &&
    workspace.current.technicalPlanningPending
  ) {
    return {
      kind: "progress",
      hasActionReasonId: options.requirementsIncomplete,
      message: t("tickets.bannerTechPlanningUnfinished"),
    };
  }
  const delivery = workspace.delivery;
  return {
    kind: "progress",
    hasActionReasonId:
      options.requirementsIncomplete ||
      Boolean(!workspace.change && !workspace.awaitingAnswer && workspace.planningBusy),
    message:
      !workspace.change && workspace.awaitingAnswer
        ? t("tickets.progressInterviewWaiting")
        : ticketProgress({
            ticketState: ticket.state,
            changeState: workspace.change?.state,
            turnState: workspace.change?.buildTurnState,
            turnPurpose: workspace.change?.buildTurnPurpose,
            implementationState: workspace.change?.implementationState,
            building: options.implementationBusy,
            preparing: options.implementationPreparing,
            verificationState: delivery?.verificationState,
            verificationFailureKind: delivery?.verificationFailureKind,
            verificationSummary: delivery?.verificationSummary,
            verificationPreparationFailure: delivery?.verificationPreparationFailure,
            verificationComputeWait: delivery?.verificationComputeWait,
            correctionState: delivery?.correctionState,
            reviewState: delivery?.reviewState,
            checksPaused: Boolean(delivery?.checksStopId),
            checksRetryable: Boolean(delivery?.checksRetryAttemptId),
            threads: options.openThreads,
            approved: Boolean(delivery?.approvedAt),
            cleanupError: delivery?.cleanupError,
            promotionState: delivery?.promotionState,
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
  const change = workspace.change;
  return {
    building: implementationBusy && !workspace.computeWait,
    preparing: implementationPreparing,
    inactive:
      change?.state !== "active" ||
      workspace.current.ticket.state === "cancelled" ||
      Boolean(workspace.current.ticket.trashedAt),
    unsubmitted:
      change?.state === "active" &&
      ((change.implementationState !== undefined && change.implementationState !== "committed") ||
        ["failed", "stopped", "uncertain"].includes(change.buildTurnState ?? "")),
  };
}

const PROMOTION_STATE_KEYS: Readonly<Record<string, TranslationKey>> = {
  pending: "tickets.promotionStatePending",
  starting: "tickets.promotionStateStarting",
  succeeded: "tickets.promotionStateSucceeded",
  failed: "tickets.promotionStateFailed",
  cancelled: "tickets.promotionStateCancelled",
  superseded: "tickets.promotionStateSuperseded",
};

export function localizePromotionState(state: string | undefined): string {
  return t((state ? PROMOTION_STATE_KEYS[state] : undefined) ?? "tickets.promotionStateUnknown");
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
      PENDING_VERIFICATION_STATES.has(details.verificationState ?? "") &&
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
  return Boolean(
    details.checksStopId ||
      (!unsubmitted && !flags.building && !flags.inactive && checksWaitingForCapacity(details)) ||
      (!unsubmitted &&
        PENDING_VERIFICATION_STATES.has(details.verificationState ?? "") &&
        details.verificationPreparationFailure) ||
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
      text: t("tickets.checksAgentEvalsFailed", { failed: summary.failed, total: summary.total }),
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
    text: t("tickets.checksAgentEvalsPassed", { passed: summary.passed, total: summary.total }),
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
  kind:
    | "retry-promotion"
    | "resume-checks"
    | "retry-review"
    | "coding-failed"
    | "checks-failed"
    | "changes-requested";
  message: string;
  actionLabel?: string | undefined;
  run?: (() => void) | undefined;
  href?: string | undefined;
  secondaryLabel?: string | undefined;
  secondaryRun?: (() => void) | undefined;
};

const BUILD_PHASES: ReadonlyArray<{ id: BuildPhaseId; labelKey: TranslationKey }> = [
  { id: "workspace", labelKey: "tickets.buildPhaseWorkspace" },
  { id: "code", labelKey: "tickets.buildPhaseCode" },
  { id: "checks", labelKey: "tickets.buildPhaseChecks" },
  { id: "review", labelKey: "tickets.buildPhaseReview" },
];

function resolveActiveBuildPhase(
  change: TicketWorkspaceProps["change"],
  implementationBusy: boolean,
  computeWait: string | null | undefined,
  flags: { correctionActive: boolean; checksActive: boolean; reviewActive: boolean },
): BuildPhaseId {
  if (
    flags.correctionActive ||
    (change?.buildTurnPurpose === "review" && isActiveTurnState(change.buildTurnState))
  )
    return "code";
  if (flags.reviewActive && !implementationBusy) return "review";
  if (flags.checksActive && (!implementationBusy || change?.implementationState === "committed"))
    return "checks";
  const coding =
    change?.implementationState === "working" ||
    change?.buildTurnState === "running" ||
    change?.state === "working";
  const starting =
    Boolean(computeWait) ||
    !change ||
    change.state === "branch-pending" ||
    change.state === "starting" ||
    STARTING_RUNTIME_STATES.has(change.runtimeState ?? "") ||
    (change.implementationState === "starting" && change.buildTurnState !== "running");
  return starting && !coding ? "workspace" : "code";
}

function resolveBuildActivityKey(
  activePhase: BuildPhaseId,
  change: TicketWorkspaceProps["change"],
  delivery: TicketWorkspaceProps["delivery"],
  verificationState: string | undefined,
  computeWait: string | null | undefined,
  correctionActive: boolean,
): TranslationKey {
  if (computeWait) return "tickets.buildActivityComputeWait";
  if (correctionActive) return "tickets.buildActivityFixingChecks";
  if (activePhase === "workspace") {
    return change?.runtimeState === "starting" || change?.runtimeState === "provisioning"
      ? "tickets.buildActivityStartingWorkspace"
      : "tickets.buildActivityPreparingWorkspace";
  }
  if (activePhase === "code") {
    if (change?.buildTurnPurpose === "review") return "tickets.buildActivityAddressingReview";
    return change?.buildTurnState === "pending" || change?.buildTurnState === "dispatching"
      ? "tickets.buildActivityDispatchingAgent"
      : "tickets.buildActivityWritingCode";
  }
  if (activePhase === "checks") {
    if (delivery?.verificationComputeWait) return "tickets.buildActivityChecksCapacity";
    return PENDING_VERIFICATION_STATES.has(verificationState ?? "")
      ? "tickets.buildActivityPreparingChecks"
      : "tickets.buildActivityRunningChecks";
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
  const { change, delivery, implementationBusy, computeWait } = options;
  if (options.trashed || (change && TERMINAL_CHANGE_STATES.has(change.state))) return undefined;

  const verificationState = delivery?.verificationState ?? change?.verificationState;
  const reviewState = delivery?.reviewState;
  const checksPaused = Boolean(delivery?.checksStopId);
  const correctionActive = isActiveTurnState(delivery?.correctionState);
  const checksActive =
    !checksPaused &&
    (ACTIVE_VERIFICATION_STATES.has(verificationState ?? "") || change?.state === "verifying");
  const reviewActive =
    !checksPaused &&
    (reviewState === "pending" ||
      reviewState === "running" ||
      (verificationState === "succeeded" &&
        !reviewState &&
        change?.implementationState === "committed" &&
        !implementationBusy));

  if (
    !implementationBusy &&
    !ACTIVE_CHANGE_STATES.has(change?.state ?? "") &&
    !checksActive &&
    !reviewActive &&
    !correctionActive
  )
    return undefined;

  const activePhase = resolveActiveBuildPhase(change, implementationBusy, computeWait, {
    correctionActive,
    checksActive,
    reviewActive,
  });
  const activeIndex = BUILD_PHASES.findIndex((phase) => phase.id === activePhase);
  const reviewCriteria = delivery?.reviewCriteria?.length ? delivery.reviewCriteria : undefined;

  return {
    phases: BUILD_PHASES.map((phase, index) => ({
      ...phase,
      state: index < activeIndex ? "done" : index === activeIndex ? "active" : "upcoming",
    })),
    activePhase,
    activityKey: resolveBuildActivityKey(
      activePhase,
      change,
      delivery,
      verificationState,
      computeWait,
      correctionActive,
    ),
    buildActivity: options.buildActivity?.trim() || undefined,
    todos: options.buildTodos?.length ? options.buildTodos : undefined,
    verificationSummary: delivery?.verificationSummary?.trim() || undefined,
    reviewCriteria,
    criteriaPassed: reviewCriteria?.filter((item) => item.status === "passed").length ?? 0,
    criteriaTotal: reviewCriteria?.length ?? 0,
  };
}

function resolvePromotionRecovery(
  workspace: TicketWorkspaceProps,
  change: NonNullable<TicketWorkspaceProps["change"]>,
  delivery: TicketWorkspaceProps["delivery"],
): TicketRecoveryAction | undefined {
  if (
    !workspace.canDevelop ||
    !workspace.onRetryPromotion ||
    change.state !== "delivering" ||
    delivery?.mergeState !== "succeeded" ||
    delivery.promotionState !== "failed" ||
    !delivery.promotionId
  )
    return undefined;
  return {
    kind: "retry-promotion",
    message: delivery.promotionFailure
      ? plainFailureMessage(delivery.promotionFailure)
      : t("tickets.checksMainPreviewNeedsAttention"),
    actionLabel: t("tickets.actionRetryMainPreview"),
    run: () => workspace.onRetryPromotion?.(change.id),
  };
}

function resolveChecksResumeRecovery(
  workspace: TicketWorkspaceProps,
  change: NonNullable<TicketWorkspaceProps["change"]>,
  delivery: TicketWorkspaceProps["delivery"],
): TicketRecoveryAction | undefined {
  if (!workspace.canDevelop || !workspace.onResumeChecks) return undefined;
  if (!delivery?.checksStopId && !delivery?.checksRetryAttemptId) return undefined;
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

function resolveReviewRetryRecovery(
  workspace: TicketWorkspaceProps,
  change: NonNullable<TicketWorkspaceProps["change"]>,
  delivery: TicketWorkspaceProps["delivery"],
  canDeliver: boolean,
): TicketRecoveryAction | undefined {
  const canRetryReview =
    change.state === "active" ||
    ((change.state === "starting" || change.state === "failed") &&
      (change.runtimeState === "stopped" || change.runtimeState === "failed"));
  if (
    canDeliver ||
    !workspace.onRetryReview ||
    !canRetryReview ||
    !RETRY_REVIEW_STATES.has(delivery?.reviewState ?? "")
  )
    return undefined;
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

function resolveStalledChangeRecovery(
  workspace: TicketWorkspaceProps,
  change: NonNullable<TicketWorkspaceProps["change"]>,
  delivery: TicketWorkspaceProps["delivery"],
  canDeliver: boolean,
): TicketRecoveryAction | undefined {
  if (TERMINAL_CHANGE_STATES.has(change.state) || isActiveTurnState(delivery?.correctionState)) {
    return undefined;
  }
  const ideAction =
    workspace.canDevelop && workspace.onOpenIDE
      ? { actionLabel: t("tickets.actionOpenIDE"), run: () => workspace.onOpenIDE() }
      : {};
  const codingStopped =
    change.buildTurnState === "stopped" || change.implementationState === "stopped";
  const codingFailed =
    codingStopped ||
    change.state === "failed" ||
    change.buildTurnState === "failed" ||
    change.buildTurnState === "uncertain" ||
    change.implementationState === "failed";
  if (codingFailed) {
    return {
      kind: "coding-failed",
      message: change.failure
        ? plainFailureMessage(change.failure)
        : codingStopped
          ? t("tickets.recoveryBuildStopped")
          : t("tickets.recoveryBuildFailed"),
      ...ideAction,
    };
  }
  if (delivery?.verificationState === "failed") {
    const ciLogsUrl = forgejoSsoURL(delivery.actionRunUrl);
    return {
      kind: "checks-failed",
      message: delivery.verificationSummary
        ? plainFailureMessage(delivery.verificationSummary)
        : t("tickets.recoveryChecksFailed"),
      ...(ciLogsUrl
        ? {
            actionLabel: t("tickets.checksViewCiLogs"),
            href: ciLogsUrl,
            ...(workspace.canDevelop && workspace.onOpenIDE
              ? {
                  secondaryLabel: t("tickets.actionOpenIDE"),
                  secondaryRun: () => workspace.onOpenIDE(),
                }
              : {}),
          }
        : ideAction),
    };
  }
  if (!canDeliver && delivery?.reviewState === "changes-requested") {
    return {
      kind: "changes-requested",
      message: delivery.reviewSummary
        ? plainFailureMessage(delivery.reviewSummary)
        : t("tickets.recoveryReviewChangesRequested"),
      ...ideAction,
    };
  }
  return undefined;
}

export function resolveTicketRecoveryAction(options: {
  workspace: TicketWorkspaceProps;
  implementationBusy: boolean;
  canDeliver: boolean;
}): TicketRecoveryAction | undefined {
  const { workspace, implementationBusy, canDeliver } = options;
  const change = workspace.change;
  if (workspace.current.ticket.trashedAt || !change) return undefined;
  const delivery = workspace.delivery;
  const promotion = resolvePromotionRecovery(workspace, change, delivery);
  if (promotion) return promotion;
  if (implementationBusy) return undefined;
  return (
    resolveChecksResumeRecovery(workspace, change, delivery) ??
    resolveReviewRetryRecovery(workspace, change, delivery, canDeliver) ??
    resolveStalledChangeRecovery(workspace, change, delivery, canDeliver)
  );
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
  return waitingForCapacity ? t("tickets.checksWaitingCapacity") : undefined;
}

export function resolveVerificationStateLabel(
  details: CheckDetailsInput,
  waitingForCapacity: boolean,
): string | undefined {
  switch (details?.verificationState) {
    case "succeeded":
      if (details.reviewState === "passed") return t("tickets.checksAndReviewPassed");
      if (details.reviewState === "changes-requested") return t("tickets.checksReviewFoundDefects");
      if (details.reviewState === "incomplete") return t("tickets.checksAutoReviewIncomplete");
      if (["failed", "stopped", "uncertain"].includes(details.reviewState ?? ""))
        return t("tickets.checksAutoReviewInterrupted");
      return t("tickets.checksRunningAutoReview");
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
  return waitingForCapacity ? t("tickets.checksCapacityMessage") : t("tickets.checksDetailBlocked");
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
  if (ACTIVE_VERIFICATION_STATES.has(details?.verificationState ?? "")) return true;
  return (
    details?.verificationState === "succeeded" &&
    (!details.reviewState || details.reviewState === "pending" || details.reviewState === "running")
  );
}
