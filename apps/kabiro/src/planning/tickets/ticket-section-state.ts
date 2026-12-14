import { deliveryCleanupProgress } from "#domain/interface";
import type { AgentTodoItem } from "../../agents/agent/contracts";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { TechnicalDesignRevision } from "../../coding/change/contracts";
import { plainFailureMessage } from "../../shared/command-error";
import { forgejoSsoURL } from "../../shared/source-review";
import type { TicketWorkspaceProps } from "./ticket-workspace-types";

const PENDING_VERIFICATION_STATES = new Set(["pending", "runner-starting"]);
const ACTIVE_VERIFICATION_STATES = new Set(["pending", "runner-starting", "running"]);
const TERMINAL_CHANGE_STATES = new Set(["delivered", "delivering", "cancelled", "cancelling"]);
const ACTIVE_CHANGE_STATES = new Set(["starting", "working", "verifying"]);
const STARTING_RUNTIME_STATES = new Set(["pending", "starting", "provisioning", "booting"]);
const RETRY_REVIEW_STATES = new Set(["incomplete", "failed", "stopped"]);

export const isActiveTurnState = (state: string | undefined): boolean =>
  state === "pending" || state === "dispatching" || state === "running";

export const isTerminalChangeState = (state: string | undefined): boolean =>
  Boolean(state && TERMINAL_CHANGE_STATES.has(state));

export const isImplementationBusy = (
  change: TicketWorkspaceProps["change"],
  buildInProgress?: boolean | undefined,
): boolean =>
  Boolean(buildInProgress) ||
  isActiveTurnState(change?.buildTurnState) ||
  change?.implementationState === "starting" ||
  change?.implementationState === "working";

export const isImplementationPreparing = (change: TicketWorkspaceProps["change"]): boolean =>
  change?.buildTurnPurpose !== "review" &&
  change?.buildTurnState !== "running" &&
  change?.implementationState !== "working" &&
  (change?.state === "starting" ||
    change?.buildTurnState === "pending" ||
    change?.implementationState === "starting");

export type TicketLifecycleSnapshot = {
  readonly trashed: boolean;
  readonly converted: boolean;
  readonly cancelled: boolean;
  readonly delivered: boolean;
  readonly terminalChange: boolean;
  readonly implementationBusy: boolean;
  readonly implementationPreparing: boolean;
  readonly correctionActive: boolean;
};

export function ticketLifecycleSnapshot(
  workspace: Pick<TicketWorkspaceProps, "current" | "change" | "delivery" | "buildInProgress">,
): TicketLifecycleSnapshot {
  const ticket = workspace.current.ticket;
  const change = workspace.change;
  return {
    trashed: Boolean(ticket.trashedAt),
    converted: Boolean(ticket.convertedToEpicId),
    cancelled: ticket.state === "cancelled" || change?.state === "cancelled",
    delivered: change?.state === "delivered" || ticket.state === "done",
    terminalChange: isTerminalChangeState(change?.state),
    implementationBusy: isImplementationBusy(change, workspace.buildInProgress),
    implementationPreparing: isImplementationPreparing(change),
    correctionActive: isActiveTurnState(workspace.delivery?.correctionState),
  };
}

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
  | { kind: "editing"; labelKey: "tickets.badgeEditingDesign" }
  | { kind: "planning-required"; labelKey: "tickets.badgeDesignPending" }
  | { kind: "stale"; labelKey: "tickets.badgeDesignStale" }
  | { kind: "review-required"; labelKey: "tickets.badgeDevReviewRequired" };

export type TicketSaveFeedbackState =
  | { kind: "proposal-private" }
  | { kind: "standard"; state: "saving" | "error" | "dirty" | "saved" | "idle" };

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
          ? { labelKey: "tickets.badgeTechPlanningInProgress" as const, live: true }
          : { labelKey: options.technicalBadge.labelKey, live: false },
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
  const base = approvedDocument(documents, implementation);
  if (!base) return true;
  return (
    base.id !== current.id &&
    (base.title !== current.title ||
      base.description !== current.description ||
      base.canonicalContent !== current.canonicalContent)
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
  if (technicalDirty) return { kind: "editing", labelKey: "tickets.badgeEditingDesign" };
  if (workspace.current.technicalPlanningPending)
    return { kind: "planning-required", labelKey: "tickets.badgeDesignPending" };
  if (technicalDesignStale(technical, workspace.latestRevision.id))
    return { kind: "stale", labelKey: "tickets.badgeDesignStale" };
  if (workspace.current.technicalDesignPresent && !workspace.canDevelop)
    return { kind: "review-required", labelKey: "tickets.badgeDevReviewRequired" };
  return { kind: "hidden" };
}

export function resolveTicketSaveFeedback(o: {
  hasProposal: boolean;
  editing: boolean;
  hasChanges: boolean;
  saving: boolean;
  editorError: string | undefined;
  savedDocument: boolean;
}): TicketSaveFeedbackState {
  if (o.saving) return { kind: "standard", state: "saving" };
  if (o.editorError) return { kind: "standard", state: "error" };
  if (o.editing && o.hasChanges)
    return o.hasProposal ? { kind: "proposal-private" } : { kind: "standard", state: "dirty" };
  return { kind: "standard", state: o.savedDocument ? "saved" : "idle" };
}

export function resolveTicketProgressBanner(options: {
  workspace: TicketWorkspaceProps;
  hasProposal: boolean;
  technicalDirty: boolean;
  requirementsIncomplete: boolean;
  incompleteReason: string;
}): TicketProgressBannerState {
  const { workspace } = options;
  const ticket = workspace.current.ticket;
  if (workspace.computeWait || ticket.trashedAt || ticket.convertedToEpicId)
    return { kind: "hidden" };
  if (options.technicalDirty)
    return {
      kind: "technical-dirty",
      hasActionReasonId: true,
      message: t("tickets.bannerTechnicalDirty"),
    };
  if (options.hasProposal && !workspace.planningBusy)
    return {
      kind: "proposal-review",
      hasActionReasonId: options.requirementsIncomplete,
      message: t("tickets.bannerProposalReview"),
    };
  if (options.requirementsIncomplete && !workspace.planningBusy && !workspace.awaitingAnswer)
    return { kind: "incomplete", hasActionReasonId: true, message: options.incompleteReason };
  if (workspace.change) return { kind: "hidden" };
  if (workspace.awaitingAnswer)
    return {
      kind: "progress",
      hasActionReasonId: options.requirementsIncomplete,
      message: t("tickets.progressInterviewWaiting"),
    };
  if (workspace.planningBusy)
    return {
      kind: "progress",
      hasActionReasonId: true,
      message: t("tickets.actionReasonPlanningBusy"),
    };
  if (workspace.current.technicalPlanningPending)
    return {
      kind: "progress",
      hasActionReasonId: options.requirementsIncomplete,
      message: t("tickets.bannerTechPlanningUnfinished"),
    };
  return { kind: "hidden" };
}

export function resolveTicketSaveError(o: {
  editorError: string | undefined;
  conflict: boolean;
  saving: boolean;
  hasChanges: boolean;
  hasProposal: boolean;
  title: string;
}): TicketSaveErrorState {
  if (!o.editorError) return { kind: "hidden" };
  if (o.conflict) return { kind: "conflict", message: o.editorError, saving: o.saving };
  if (o.hasChanges && !o.hasProposal && o.title.trim())
    return { kind: "retryable", message: o.editorError, saving: o.saving };
  return { kind: "error", message: o.editorError };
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
};

export type TicketRecoveryAction = {
  kind:
    | "retry-promotion"
    | "resume-checks"
    | "retry-review"
    | "coding-failed"
    | "checks-failed"
    | "changes-requested"
    | "checks-alert";
  message: string;
  actionLabel?: string | undefined;
  run?: (() => void) | undefined;
  href?: string | undefined;
  secondaryLabel?: string | undefined;
  secondaryRun?: (() => void) | undefined;
};

const BUILD_PHASES: ReadonlyArray<{ id: BuildPhaseId; labelKey: TranslationKey }> = [
  { id: "workspace", labelKey: "tickets.buildPhaseWorkspace" },
  { id: "code", labelKey: "common.code" },
  { id: "checks", labelKey: "tickets.buildPhaseChecks" },
  { id: "review", labelKey: "common.review" },
];

const buildPhaseOf = (
  change: TicketWorkspaceProps["change"],
  busy: boolean,
  computeWait: string | null | undefined,
  f: { correction: boolean; checks: boolean; review: boolean },
): BuildPhaseId => {
  if (
    f.correction ||
    (change?.buildTurnPurpose === "review" && isActiveTurnState(change.buildTurnState))
  )
    return "code";
  if (f.review && !busy) return "review";
  if (f.checks && (!busy || change?.implementationState === "committed")) return "checks";
  const coding =
    change?.implementationState === "working" ||
    change?.buildTurnState === "running" ||
    change?.state === "working";
  const starting =
    Boolean(computeWait) ||
    !change ||
    change.state === "starting" ||
    STARTING_RUNTIME_STATES.has(change.runtimeState ?? "") ||
    (change.implementationState === "starting" && change.buildTurnState !== "running");
  return starting && !coding ? "workspace" : "code";
};

function buildActivityKeyOf(
  phase: BuildPhaseId,
  change: TicketWorkspaceProps["change"],
  delivery: TicketWorkspaceProps["delivery"],
  verificationState: string | undefined,
  computeWait: string | null | undefined,
  correctionActive: boolean,
): TranslationKey {
  if (computeWait) return "tickets.buildActivityComputeWait";
  if (correctionActive) return "tickets.buildActivityFixingChecks";
  if (phase === "workspace")
    return change?.runtimeState === "starting" || change?.runtimeState === "provisioning"
      ? "tickets.buildActivityStartingWorkspace"
      : "tickets.buildActivityPreparingWorkspace";
  if (phase === "code") {
    if (change?.buildTurnPurpose === "review") return "tickets.buildActivityAddressingReview";
    return change?.buildTurnState === "pending" || change?.buildTurnState === "dispatching"
      ? "tickets.buildActivityDispatchingAgent"
      : "tickets.buildActivityWritingCode";
  }
  if (phase === "checks") {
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

  const activePhase = buildPhaseOf(change, implementationBusy, computeWait, {
    correction: correctionActive,
    checks: checksActive,
    review: reviewActive,
  });
  const activeIndex = BUILD_PHASES.findIndex((p) => p.id === activePhase);
  return {
    phases: BUILD_PHASES.map((phase, i) => ({
      ...phase,
      state: i < activeIndex ? "done" : i === activeIndex ? "active" : "upcoming",
    })),
    activePhase,
    activityKey: buildActivityKeyOf(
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
  };
}

function resolveStalledChangeRecovery(
  workspace: TicketWorkspaceProps,
  change: NonNullable<TicketWorkspaceProps["change"]>,
  delivery: TicketWorkspaceProps["delivery"],
  canDeliver: boolean,
): TicketRecoveryAction | undefined {
  if (TERMINAL_CHANGE_STATES.has(change.state) || isActiveTurnState(delivery?.correctionState))
    return undefined;
  const ideAction =
    workspace.canDevelop && workspace.onOpenIDE
      ? { actionLabel: t("tickets.actionOpenIDE"), run: () => workspace.onOpenIDE() }
      : {};
  const codingStopped =
    change.buildTurnState === "stopped" || change.implementationState === "stopped";
  if (
    codingStopped ||
    change.state === "failed" ||
    change.buildTurnState === "failed" ||
    change.buildTurnState === "uncertain" ||
    change.implementationState === "failed"
  ) {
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
            actionLabel: t("common.viewCiLogs"),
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

function resolveChecksEdgeCaseAlert(
  workspace: TicketWorkspaceProps,
  change: NonNullable<TicketWorkspaceProps["change"]>,
  delivery: TicketWorkspaceProps["delivery"],
  implementationBusy: boolean,
): TicketRecoveryAction | undefined {
  if (!delivery) return undefined;
  if (delivery.checksStopId)
    return { kind: "checks-alert", message: t("tickets.checksDetailPaused") };
  if (delivery.promotionFailure)
    return { kind: "checks-alert", message: plainFailureMessage(delivery.promotionFailure) };
  if (delivery.cleanupError) {
    return {
      kind: "checks-alert",
      message:
        (delivery.promotionState === "succeeded"
          ? deliveryCleanupProgress(delivery.cleanupError)
          : undefined) ?? t("tickets.checksMainPreviewNotReady"),
    };
  }
  const unsubmitted =
    change.state === "active" &&
    !delivery.reviewCurrent &&
    Boolean(delivery.verificationState) &&
    ((change.implementationState !== undefined && change.implementationState !== "committed") ||
      ["failed", "stopped", "uncertain"].includes(change.buildTurnState ?? ""));
  if (unsubmitted || !PENDING_VERIFICATION_STATES.has(delivery.verificationState ?? ""))
    return undefined;
  if (delivery.verificationPreparationFailure) {
    return {
      kind: "checks-alert",
      message: t("tickets.checksLastPrepIssue", { issue: delivery.verificationPreparationFailure }),
    };
  }
  const inactive =
    change.state !== "active" ||
    workspace.current.ticket.state === "cancelled" ||
    Boolean(workspace.current.ticket.trashedAt);
  if (
    delivery.verificationComputeWait &&
    !implementationBusy &&
    !inactive &&
    !delivery.checksRetryAttemptId &&
    !delivery.reviewState &&
    !isActiveTurnState(delivery.correctionState)
  ) {
    return { kind: "checks-alert", message: t("tickets.checksCapacityMessage") };
  }
  return undefined;
}

function resolveQuickRecovery(
  workspace: TicketWorkspaceProps,
  change: NonNullable<TicketWorkspaceProps["change"]>,
  delivery: TicketWorkspaceProps["delivery"],
  canDeliver: boolean,
): TicketRecoveryAction | undefined {
  if (
    workspace.canDevelop &&
    workspace.onResumeChecks &&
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
  const canRetryReview =
    change.state === "active" ||
    ((change.state === "starting" || change.state === "failed") &&
      (change.runtimeState === "stopped" || change.runtimeState === "failed"));
  if (
    !canDeliver &&
    workspace.onRetryReview &&
    canRetryReview &&
    RETRY_REVIEW_STATES.has(delivery?.reviewState ?? "")
  ) {
    return {
      kind: "retry-review",
      message:
        delivery?.reviewState === "incomplete"
          ? t("common.autoReviewIncomplete")
          : t("tickets.checksAutoReviewInterrupted"),
      actionLabel: t("tickets.actionRetryReview"),
      run: () => workspace.onRetryReview?.(change.id),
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
  if (implementationBusy) return undefined;
  return (
    resolveQuickRecovery(workspace, change, delivery, canDeliver) ??
    resolveStalledChangeRecovery(workspace, change, delivery, canDeliver) ??
    resolveChecksEdgeCaseAlert(workspace, change, delivery, implementationBusy)
  );
}
