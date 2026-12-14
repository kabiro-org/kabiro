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

/** Flat derived status view for the Ticket header, replacing 6 micro-discriminated unions. */
export type TicketStatusView = {
  readonly saveFeedback: "proposal-private" | "saving" | "error" | "dirty" | "saved" | "idle";
  readonly technicalBadge?: { readonly labelKey: TranslationKey; readonly live: boolean };
  readonly clarificationStatus?: string;
  readonly banner?: {
    readonly message: string;
    readonly actionable: boolean;
    readonly hasActionReasonId: boolean;
  };
  readonly buildStatus?: BuildStatusView;
  readonly recovery?: TicketRecoveryAction;
};

export function resolveTicketSaveError(o: {
  editorError: string | undefined;
  conflict: boolean;
  saving: boolean;
  hasChanges: boolean;
  hasProposal: boolean;
  title: string;
}): { kind: "conflict" | "retryable" | "error"; message: string; saving: boolean } | undefined {
  if (!o.editorError) return undefined;
  if (o.conflict) return { kind: "conflict", message: o.editorError, saving: o.saving };
  if (o.hasChanges && !o.hasProposal && o.title.trim())
    return { kind: "retryable", message: o.editorError, saving: o.saving };
  return { kind: "error", message: o.editorError, saving: false };
}

const BUILD_PHASES: ReadonlyArray<{ id: BuildPhaseId; labelKey: TranslationKey }> = [
  { id: "workspace", labelKey: "tickets.buildPhaseWorkspace" },
  { id: "code", labelKey: "common.code" },
  { id: "checks", labelKey: "tickets.buildPhaseChecks" },
  { id: "review", labelKey: "common.review" },
];

function resolveActiveBuildPhase(params: {
  change: TicketWorkspaceProps["change"];
  implementationBusy: boolean;
  computeWait?: string | null | undefined;
  correctionActive: boolean;
  checksActive: boolean;
  reviewActive: boolean;
}): BuildPhaseId {
  const { change, implementationBusy, computeWait, correctionActive, checksActive, reviewActive } =
    params;
  if (
    correctionActive ||
    (change?.buildTurnPurpose === "review" && isActiveTurnState(change.buildTurnState))
  )
    return "code";
  if (reviewActive && !implementationBusy) return "review";
  if (checksActive && (!implementationBusy || change?.implementationState === "committed"))
    return "checks";
  const coding =
    change?.implementationState === "working" ||
    change?.buildTurnState === "running" ||
    change?.state === "working";
  const starting =
    Boolean(computeWait) ||
    !change ||
    change.state === "starting" ||
    change.runtimeState === "starting" ||
    (change.implementationState === "starting" && change.buildTurnState !== "running");
  return starting && !coding ? "workspace" : "code";
}

function resolveBuildActivityKey(params: {
  activePhase: BuildPhaseId;
  change: TicketWorkspaceProps["change"];
  delivery: TicketWorkspaceProps["delivery"];
  computeWait?: string | null | undefined;
  correctionActive: boolean;
  verificationState: string | undefined;
}): TranslationKey {
  const { activePhase, change, delivery, computeWait, correctionActive, verificationState } =
    params;
  if (computeWait) return "tickets.buildActivityComputeWait";
  if (correctionActive) return "tickets.buildActivityFixingChecks";
  if (activePhase === "workspace")
    return change?.runtimeState === "starting"
      ? "tickets.buildActivityStartingWorkspace"
      : "tickets.buildActivityPreparingWorkspace";
  if (activePhase === "code") {
    if (change?.buildTurnPurpose === "review") return "tickets.buildActivityAddressingReview";
    if (change?.buildTurnState === "pending" || change?.buildTurnState === "dispatching")
      return "tickets.buildActivityDispatchingAgent";
    return "tickets.buildActivityWritingCode";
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

  const activePhase = resolveActiveBuildPhase({
    change,
    implementationBusy,
    computeWait,
    correctionActive,
    checksActive,
    reviewActive,
  });
  const activityKey = resolveBuildActivityKey({
    activePhase,
    change,
    delivery,
    computeWait,
    correctionActive,
    verificationState,
  });

  const activeIndex = BUILD_PHASES.findIndex((p) => p.id === activePhase);
  return {
    phases: BUILD_PHASES.map((phase, i) => ({
      ...phase,
      state: i < activeIndex ? "done" : i === activeIndex ? "active" : "upcoming",
    })),
    activePhase,
    activityKey,
    buildActivity: options.buildActivity?.trim() || undefined,
    todos: options.buildTodos?.length ? options.buildTodos : undefined,
    verificationSummary: delivery?.verificationSummary?.trim() || undefined,
  };
}

function resolveRetryPromotionAction(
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

function resolveQuickRecoveryAction(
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

function buildChecksFailedAction(
  workspace: TicketWorkspaceProps,
  delivery: NonNullable<TicketWorkspaceProps["delivery"]>,
  ideAction: Partial<TicketRecoveryAction>,
): TicketRecoveryAction {
  const ciLogsUrl = forgejoSsoURL(delivery.actionRunUrl);
  const secondaryIde =
    workspace.canDevelop && workspace.onOpenIDE
      ? {
          secondaryLabel: t("tickets.actionOpenIDE"),
          secondaryRun: () => workspace.onOpenIDE(),
        }
      : {};
  return {
    kind: "checks-failed",
    message: delivery.verificationSummary
      ? plainFailureMessage(delivery.verificationSummary)
      : t("tickets.recoveryChecksFailed"),
    ...(ciLogsUrl
      ? { actionLabel: t("common.viewCiLogs"), href: ciLogsUrl, ...secondaryIde }
      : ideAction),
  };
}

function resolveStalledChangeAction(
  workspace: TicketWorkspaceProps,
  change: NonNullable<TicketWorkspaceProps["change"]>,
  delivery: TicketWorkspaceProps["delivery"],
  canDeliver: boolean,
): TicketRecoveryAction | undefined {
  if (TERMINAL_CHANGE_STATES.has(change.state) || isActiveTurnState(delivery?.correctionState))
    return undefined;
  const ideAction: Partial<TicketRecoveryAction> =
    workspace.canDevelop && workspace.onOpenIDE
      ? { actionLabel: t("tickets.actionOpenIDE"), run: () => workspace.onOpenIDE() }
      : {};
  const codingStopped =
    change.buildTurnState === "stopped" || change.implementationState === "stopped";
  if (
    codingStopped ||
    change.state === "failed" ||
    change.buildTurnState === "failed" ||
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
  if (delivery?.verificationState === "failed")
    return buildChecksFailedAction(workspace, delivery, ideAction);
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
  delivery: NonNullable<TicketWorkspaceProps["delivery"]>,
): TicketRecoveryAction | undefined {
  if (delivery.checksStopId)
    return { kind: "checks-alert", message: t("tickets.checksDetailPaused") };
  if (delivery.promotionFailure)
    return { kind: "checks-alert", message: plainFailureMessage(delivery.promotionFailure) };
  if (delivery.cleanupError) {
    const progress =
      delivery.promotionState === "succeeded"
        ? deliveryCleanupProgress(delivery.cleanupError)
        : undefined;
    return {
      kind: "checks-alert",
      message: progress ?? t("tickets.checksMainPreviewNotReady"),
    };
  }
  const unsubmitted =
    change.state === "active" &&
    !delivery.reviewCurrent &&
    Boolean(delivery.verificationState) &&
    ((change.implementationState !== undefined && change.implementationState !== "committed") ||
      ["failed", "stopped"].includes(change.buildTurnState ?? ""));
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
    !inactive &&
    !delivery.checksRetryAttemptId &&
    !delivery.reviewState &&
    !isActiveTurnState(delivery.correctionState)
  )
    return { kind: "checks-alert", message: t("tickets.checksCapacityMessage") };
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

  const promotion = resolveRetryPromotionAction(workspace, change, delivery);
  if (promotion) return promotion;
  if (implementationBusy) return undefined;

  return (
    resolveQuickRecoveryAction(workspace, change, delivery, canDeliver) ??
    resolveStalledChangeAction(workspace, change, delivery, canDeliver) ??
    (delivery ? resolveChecksEdgeCaseAlert(workspace, change, delivery) : undefined)
  );
}

type TicketStatusOptions = {
  workspace: TicketWorkspaceProps;
  hasProposal: boolean;
  editing: boolean;
  hasChanges: boolean;
  saving: boolean;
  editorError: string | undefined;
  savedDocument: boolean;
  technical: TechnicalDesignRevision | undefined;
  technicalDirty: boolean;
  canInterview: boolean;
  implementationBusy: boolean;
  canDeliver: boolean;
  requirementsIncomplete: boolean;
  incompleteReason: string;
  visibleDisabledReason: string | undefined;
};

function resolveSaveFeedback(options: TicketStatusOptions): TicketStatusView["saveFeedback"] {
  if (options.saving) return "saving";
  if (options.editorError) return "error";
  if (options.editing && options.hasChanges)
    return options.hasProposal ? "proposal-private" : "dirty";
  return options.savedDocument ? "saved" : "idle";
}

function resolveTechnicalBadge(
  workspace: TicketWorkspaceProps,
  hasProposal: boolean,
  technical: TechnicalDesignRevision | undefined,
  technicalDirty: boolean,
  technicalPlanningActive: boolean,
): TicketStatusView["technicalBadge"] {
  if (
    workspace.change ||
    hasProposal ||
    workspace.current.ticket.state !== "ready" ||
    !workspace.latestRevision
  )
    return undefined;
  if (technicalDirty) return { labelKey: "tickets.badgeEditingDesign", live: false };
  if (workspace.current.technicalPlanningPending)
    return technicalPlanningActive
      ? { labelKey: "tickets.badgeTechPlanningInProgress", live: true }
      : { labelKey: "tickets.badgeDesignPending", live: false };
  if (technicalDesignStale(technical, workspace.latestRevision.id))
    return { labelKey: "tickets.badgeDesignStale", live: false };
  if (workspace.current.technicalDesignPresent && !workspace.canDevelop)
    return { labelKey: "tickets.badgeDevReviewRequired", live: false };
  return undefined;
}

function resolvePendingBannerCandidate(
  workspace: TicketWorkspaceProps,
  requirementsIncomplete: boolean,
): { message: string; hasActionReasonId: boolean } | undefined {
  if (workspace.awaitingAnswer) {
    return {
      message: t("tickets.progressInterviewWaiting"),
      hasActionReasonId: requirementsIncomplete,
    };
  }
  if (workspace.planningBusy)
    return { message: t("tickets.actionReasonPlanningBusy"), hasActionReasonId: true };
  if (workspace.current.technicalPlanningPending) {
    return {
      message: t("tickets.bannerTechPlanningUnfinished"),
      hasActionReasonId: requirementsIncomplete,
    };
  }
  return undefined;
}

function resolveTicketBanner(options: TicketStatusOptions): TicketStatusView["banner"] {
  const { workspace, hasProposal, technicalDirty } = options;
  const ticket = workspace.current.ticket;
  if (workspace.computeWait || ticket.trashedAt || ticket.convertedToEpicId) return undefined;
  if (technicalDirty) {
    return {
      message: t("tickets.bannerTechnicalDirty"),
      actionable: true,
      hasActionReasonId: true,
    };
  }
  if (hasProposal && !workspace.planningBusy) {
    return {
      message: t("tickets.bannerProposalReview"),
      actionable: true,
      hasActionReasonId: options.requirementsIncomplete,
    };
  }
  if (options.requirementsIncomplete && !workspace.planningBusy && !workspace.awaitingAnswer) {
    return {
      message: options.incompleteReason,
      actionable: true,
      hasActionReasonId: true,
    };
  }
  if (workspace.change) return undefined;
  const candidate = resolvePendingBannerCandidate(workspace, options.requirementsIncomplete);
  if (candidate?.hasActionReasonId && !options.visibleDisabledReason)
    return { ...candidate, actionable: false };
  return undefined;
}

export function resolveTicketStatusView(options: TicketStatusOptions): TicketStatusView {
  const { workspace, hasProposal, technical, technicalDirty } = options;
  const ticket = workspace.current.ticket;

  const saveFeedback = resolveSaveFeedback(options);
  const technicalPlanningActive = Boolean(
    !workspace.change &&
      !hasProposal &&
      workspace.current.technicalPlanningPending &&
      (workspace.planningBusy ||
        (workspace.clarificationAction.status && Boolean(workspace.clarificationAction.working))),
  );
  const technicalBadge = resolveTechnicalBadge(
    workspace,
    hasProposal,
    technical,
    technicalDirty,
    technicalPlanningActive,
  );
  const clarificationStatus =
    options.canInterview && workspace.clarificationAction.status && !technicalPlanningActive
      ? workspace.clarificationAction.label
      : undefined;
  const banner = resolveTicketBanner(options);

  const buildStatus = resolveBuildStatus({
    change: workspace.change,
    delivery: workspace.delivery,
    implementationBusy: options.implementationBusy,
    computeWait: workspace.computeWait,
    trashed: Boolean(ticket.trashedAt),
    buildTodos: workspace.buildTodos,
    buildActivity: workspace.buildActivity,
  });

  const rawRecovery = resolveTicketRecoveryAction({
    workspace,
    implementationBusy: options.implementationBusy,
    canDeliver: options.canDeliver,
  });
  const keepRecovery =
    !buildStatus ||
    (rawRecovery?.kind === "checks-alert" &&
      Boolean(workspace.delivery?.verificationPreparationFailure));
  const recovery = rawRecovery && keepRecovery ? rawRecovery : undefined;

  return {
    saveFeedback,
    ...(technicalBadge ? { technicalBadge } : {}),
    ...(clarificationStatus ? { clarificationStatus } : {}),
    ...(banner ? { banner } : {}),
    ...(buildStatus ? { buildStatus } : {}),
    ...(recovery ? { recovery } : {}),
  };
}
