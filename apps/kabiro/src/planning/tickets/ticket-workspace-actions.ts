import { createMemo } from "solid-js";
import { ticketBoardStatus } from "#domain/interface/ticket-board";
import type { RequirementProposal, TechnicalDesignRevision } from "../../coding/change/contracts";
import { t } from "../../app/i18n/client";
import type { ReviewActions } from "../../coding/review/panel";
import type { TicketHeaderAction } from "../../app/ui/ticket-action-bar";
import {
  effectiveOpenReviewThreads,
  isActiveTurnState,
  technicalDesignStale,
} from "./ticket-state-helpers";
import {
  canEditTicketSpecification,
  type TicketDocumentRevisionView,
  type TicketView,
  type TicketWorkspaceProps,
} from "./ticket-workspace-types";

export type TicketPrimaryActionContext = {
  ticketState: TicketView["state"];
  continueTechnical: boolean;
  technicalPlanningPending: boolean;
};

type HeaderActionContext = {
  props: TicketWorkspaceProps;
  ticket: TicketView;
  review: ReviewActions | undefined;
  proposal: RequirementProposal | undefined;
  continueTechnical: (() => void) | undefined;
  hasChanges: boolean;
  saving: boolean;
  technicalDirty: boolean;
  canInterview: boolean;
  implementationBusy: boolean;
  canDeliver: boolean;
  requirementsIncomplete: boolean;
  canImplement: boolean;
  implementationDisabled: boolean;
  implementationDisabledReason: string | undefined;
  visibleDisabledReason: string | undefined;
  onConfirmProposal: () => Promise<void>;
};

const IDE_HIDDEN_CHANGE_STATES = new Set(["cancelled", "cancelling", "delivering", "delivered"]);
const RETRY_REVIEW_STATES = new Set(["incomplete", "failed", "stopped"]);

const PRIMARY_ACTION_PRIORITY = [
  "restore",
  "confirm",
  "retry-promotion",
  "resume-checks",
  "retry-review",
  "revision",
  "deliver",
  "follow-up",
  "implement",
] as const;

function buildInterviewAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (!ctx.canInterview || ctx.props.clarificationAction.status) return undefined;
  const fullPlanning = ctx.props.canDevelop ? ctx.props.onFullPlanning : undefined;
  const title = ctx.continueTechnical
    ? t("tickets.actionTipContinueTechnical")
    : fullPlanning
      ? t("tickets.actionTipClarifyAndDesign")
      : undefined;
  return {
    id: "interview",
    label: ctx.continueTechnical
      ? "Continue technical planning"
      : ctx.props.clarificationAction.label,
    title,
    disabled: ctx.hasChanges || ctx.technicalDirty || ctx.props.planningBusy || ctx.props.pending,
    run: ctx.continueTechnical ?? fullPlanning ?? ctx.props.onInterview,
  };
}

function buildEpicAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  const epicId = ctx.ticket.convertedToEpicId;
  if (!epicId) return undefined;
  return {
    id: "epic",
    label: "Open Epic",
    run: () => ctx.props.onOpenEpic(epicId),
  };
}

function buildPreviewAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (ctx.ticket.trashedAt || !ctx.props.change || !ctx.props.onOpenPreview) return undefined;
  return {
    id: "preview",
    label: "Open Live Preview",
    persistent: true,
    run: ctx.props.onOpenPreview,
  };
}

function buildIdeAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  const change = ctx.props.change;
  if (ctx.ticket.trashedAt || !change || !ctx.props.canDevelop || !ctx.props.onOpenIDE)
    return undefined;
  if (IDE_HIDDEN_CHANGE_STATES.has(change.state)) return undefined;
  return {
    id: "ide",
    label: "Open IDE",
    persistent: true,
    run: ctx.props.onOpenIDE,
  };
}

function buildStopAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (ctx.ticket.trashedAt || !ctx.implementationBusy) return undefined;
  return {
    id: "stop",
    label: "Stop implementation",
    danger: true,
    disabled: ctx.props.pending,
    run: ctx.props.onStopImplementation,
  };
}

function buildFeedbackAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (ctx.ticket.trashedAt || !ctx.review?.addFeedback) return undefined;
  return { id: "feedback", label: "Add feedback", run: ctx.review.addFeedback };
}

function buildRestoreAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (!ctx.ticket.trashedAt) return undefined;
  return {
    id: "restore",
    label: "Restore",
    disabled: ctx.props.pending || Boolean(ctx.ticket.trashStopPending),
    run: ctx.props.onRestore,
  };
}

function buildConfirmAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (!ctx.proposal) return undefined;
  return {
    id: "confirm",
    label: ctx.proposal.fullPlanning ? "Confirm product spec" : "Confirm answers",
    title: ctx.proposal.fullPlanning
      ? t("tickets.actionTipConfirmProductSpec")
      : t("tickets.actionTipConfirmAnswers"),
    disabled: ctx.props.pending || ctx.saving || ctx.proposal.base.version !== ctx.ticket.version,
    run: () => void ctx.onConfirmProposal(),
  };
}

function buildDeliverAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (!ctx.canDeliver) return undefined;
  return {
    id: "deliver",
    label: "Deliver",
    disabled: ctx.props.pending,
    run: () => ctx.props.change && ctx.props.onApproveDelivery(ctx.props.change.id),
  };
}

function buildRetryPromotionAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  const delivery = ctx.props.delivery;
  if (ctx.ticket.trashedAt || !ctx.props.canDevelop || !ctx.props.onRetryPromotion)
    return undefined;
  if (ctx.props.change?.state !== "delivering") return undefined;
  if (
    delivery?.mergeState !== "succeeded" ||
    delivery.promotionState !== "failed" ||
    !delivery.promotionId
  )
    return undefined;
  return {
    id: "retry-promotion",
    label: "Retry Main Preview",
    disabled: ctx.props.pending,
    run: () => ctx.props.change && ctx.props.onRetryPromotion?.(ctx.props.change.id),
  };
}

function buildIncompleteImplementAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (!ctx.requirementsIncomplete) return undefined;
  return {
    id: "implement",
    label: "Implement",
    disabled: true,
    title: t("tickets.incompleteRequirementsReason"),
    describedBy: "ticket-action-reason",
    run: () => {},
  };
}

function buildImplementAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (!ctx.canImplement || ctx.props.codingOptionsOpen) return undefined;
  return {
    id: "implement",
    label: "Implement",
    disabled: ctx.implementationDisabled,
    title: ctx.implementationDisabledReason,
    describedBy: ctx.visibleDisabledReason ? "ticket-action-reason" : undefined,
    run: () => ctx.props.latestRevision && ctx.props.onImplement(ctx.props.latestRevision.id),
  };
}

function buildResumeChecksAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  const delivery = ctx.props.delivery;
  if (ctx.ticket.trashedAt || !ctx.props.canDevelop || !ctx.props.onResumeChecks) return undefined;
  if (!delivery?.checksStopId && !delivery?.checksRetryAttemptId) return undefined;
  return {
    id: "resume-checks",
    label: delivery.checksStopId ? "Resume checks" : "Retry checks",
    disabled: ctx.props.pending,
    run: () => ctx.props.change && ctx.props.onResumeChecks?.(ctx.props.change.id),
  };
}

function canRetryReviewChange(change: TicketWorkspaceProps["change"]): boolean {
  if (!change) return false;
  if (change.state === "active") return true;
  const recoverableState = change.state === "starting" || change.state === "failed";
  const stoppedRuntime = change.runtimeState === "stopped" || change.runtimeState === "failed";
  return recoverableState && stoppedRuntime;
}

function buildRetryReviewAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (ctx.ticket.trashedAt || ctx.canDeliver || ctx.implementationBusy) return undefined;
  if (!ctx.props.onRetryReview) return undefined;
  if (!canRetryReviewChange(ctx.props.change)) return undefined;
  if (!RETRY_REVIEW_STATES.has(ctx.props.delivery?.reviewState ?? "")) return undefined;
  return {
    id: "retry-review",
    label: "Retry review",
    disabled: ctx.props.pending,
    run: () => ctx.props.change && ctx.props.onRetryReview?.(ctx.props.change.id),
  };
}

function buildRevisionAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  const revision = ctx.review?.revision;
  if (ctx.ticket.trashedAt || !revision) return undefined;
  const verb = revision.sending ? "Requesting revision…" : "Request revision";
  const noun = revision.count === 1 ? "Thread" : "Threads";
  return {
    id: "revision",
    label: `${verb} · ${revision.count} ${noun}`,
    disabled: ctx.props.pending || revision.disabled,
    title:
      revision.count === 1
        ? t("tickets.actionTipRequestRevisionOne", { count: revision.count })
        : t("tickets.actionTipRequestRevisionOther", { count: revision.count }),
    run: revision.request,
  };
}

function buildFollowUpAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (ctx.ticket.trashedAt || ctx.props.change?.state !== "delivered") return undefined;
  return {
    id: "follow-up",
    label: "Create follow-up",
    disabled: ctx.props.pending || ctx.hasChanges,
    run: ctx.props.onFollowUp,
  };
}

const ACTION_BUILDERS: ReadonlyArray<(ctx: HeaderActionContext) => TicketHeaderAction | undefined> =
  [
    buildInterviewAction,
    buildEpicAction,
    buildPreviewAction,
    buildIdeAction,
    buildStopAction,
    buildFeedbackAction,
    buildRestoreAction,
    buildConfirmAction,
    buildDeliverAction,
    buildRetryPromotionAction,
    buildIncompleteImplementAction,
    buildImplementAction,
    buildResumeChecksAction,
    buildRetryReviewAction,
    buildRevisionAction,
    buildFollowUpAction,
  ];

function collectTicketHeaderActions(ctx: HeaderActionContext): TicketHeaderAction[] {
  const actions: TicketHeaderAction[] = [];
  for (const build of ACTION_BUILDERS) {
    const action = build(ctx);
    if (action) actions.push(action);
  }
  return actions;
}

/**
 * Selects at most one primary header action by explicit stage priority so
 * no ticket state ever presents competing primary buttons.
 */
export function selectPrimaryHeaderActionId(
  actions: readonly Pick<TicketHeaderAction, "id">[],
  context: TicketPrimaryActionContext,
): string | undefined {
  const ids = new Set(actions.map((action) => action.id));
  const prioritized = PRIMARY_ACTION_PRIORITY.find((id) => ids.has(id));
  if (prioritized) return prioritized;
  const interviewLeads =
    context.continueTechnical ||
    context.ticketState === "inbox" ||
    context.ticketState === "backlog";
  if (interviewLeads && ids.has("interview")) return "interview";
  return ids.has("epic") ? "epic" : undefined;
}

function planningDisabledReason(
  props: TicketWorkspaceProps,
  technical: () => TechnicalDesignRevision | undefined,
  technicalDirty: () => boolean,
): string | undefined {
  if (props.pending) return t("tickets.actionReasonFinishing");
  if (props.planningBusy) return t("tickets.actionReasonPlanningBusy");
  if (technicalDirty()) return t("tickets.actionReasonTechnicalDirty");
  if (props.current.technicalDesignPresent && !props.canDevelop)
    return t("tickets.actionReasonTechnicalDevReview");
  if (technicalDesignStale(technical(), props.latestRevision?.id))
    return t("tickets.actionReasonTechnicalStale");
  return undefined;
}

function requirementDisabledReason(
  props: TicketWorkspaceProps,
  hasChanges: () => boolean,
  currentDocument: () => TicketDocumentRevisionView | undefined,
): string | undefined {
  if (hasChanges()) return t("tickets.actionReasonSavingReqs");
  const document = currentDocument();
  if (document && document.requirementRevisionId !== props.latestRevision?.id)
    return t("tickets.actionReasonCompleteReqs");
  if (!props.implementationAvailable) return t("tickets.actionReasonNoCodingModel");
  return undefined;
}

export function createTicketWorkspaceActions(options: {
  props: TicketWorkspaceProps;
  proposal: () => RequirementProposal | undefined;
  currentDocument: () => TicketDocumentRevisionView | undefined;
  hasChanges: () => boolean;
  saving: () => boolean;
  technical: () => TechnicalDesignRevision | undefined;
  technicalDirty: () => boolean;
  openReviewThreads: () => number | undefined;
  reviewActions: () => ReviewActions | undefined;
  onConfirmProposal: () => Promise<void>;
}) {
  const canEditSpecification = () => canEditTicketSpecification(options.props.current.ticket);
  const effectiveStatus = () =>
    ticketBoardStatus({
      ticketState: options.props.current.ticket.state,
      changeState: options.props.change?.state,
      verificationState: options.props.change?.verificationState,
      buildTurnState: options.props.buildInProgress
        ? "running"
        : options.props.change?.buildTurnState,
      buildTurnPurpose: options.props.change?.buildTurnPurpose,
      implementationState: options.props.change?.implementationState,
    });
  const implementationBusy = () =>
    options.props.buildInProgress ||
    isActiveTurnState(options.props.change?.buildTurnState) ||
    ["starting", "working"].includes(options.props.change?.implementationState ?? "");
  const implementationPreparing = () =>
    options.props.change?.buildTurnPurpose !== "review" &&
    options.props.change?.buildTurnState !== "running" &&
    options.props.change?.implementationState !== "working" &&
    (["branch-pending", "starting"].includes(options.props.change?.state ?? "") ||
      options.props.change?.buildTurnState === "pending" ||
      options.props.change?.implementationState === "starting");
  const hasBlockingReviewFindings = () =>
    (options.props.delivery?.reviewFindings ?? []).some(
      (finding) => finding.severity === "blocking",
    );
  const reviewPassedForDelivery = () => {
    const state = options.props.delivery?.reviewState;
    return state === "passed" || (state === "incomplete" && !hasBlockingReviewFindings());
  };
  const canDeliver = () =>
    !options.props.current.ticket.trashedAt &&
    options.props.canDevelop &&
    options.props.change?.state === "active" &&
    options.props.change.implementationState === "committed" &&
    !implementationBusy() &&
    options.props.delivery?.verificationState === "succeeded" &&
    reviewPassedForDelivery() &&
    !(
      effectiveOpenReviewThreads(
        options.openReviewThreads(),
        options.props.delivery?.openReviewThreads,
      ) ?? 0
    ) &&
    !options.props.delivery.approvedAt;

  const canImplement = () =>
    Boolean(
      !options.props.current.ticket.trashedAt &&
        !options.props.current.ticket.convertedToEpicId &&
        options.props.current.ticket.state === "ready" &&
        options.props.latestRevision &&
        !options.props.change &&
        !options.proposal(),
    );
  const implementationDisabledReason = () =>
    planningDisabledReason(options.props, options.technical, options.technicalDirty) ??
    requirementDisabledReason(options.props, options.hasChanges, options.currentDocument);
  const implementationDisabled = () => Boolean(implementationDisabledReason());
  // A Ticket is ready before its requirements are complete; saving creates the revision Implement needs.
  const requirementsIncomplete = () =>
    !options.props.current.ticket.trashedAt &&
    !options.props.current.ticket.convertedToEpicId &&
    options.props.current.ticket.state === "ready" &&
    !options.props.latestRevision &&
    !options.props.change &&
    !options.proposal();
  // Transient reasons already show elsewhere (pending command, unsaved edits); the rest need visible text.
  const visibleDisabledReason = () => {
    if (!canImplement() || options.props.codingOptionsOpen) return undefined;
    const reason = implementationDisabledReason();
    return reason === t("tickets.actionReasonFinishing") ||
      reason === t("tickets.actionReasonSavingReqs")
      ? undefined
      : reason;
  };
  const canInterview = () =>
    !options.props.current.ticket.trashedAt &&
    !options.props.current.ticket.convertedToEpicId &&
    options.props.current.ticket.state !== "cancelled" &&
    !options.props.latestRevision?.approvalId &&
    !options.props.change &&
    !options.proposal();

  const headerActions = createMemo(() => {
    const ticket = options.props.current.ticket;
    const continueTechnical =
      options.props.canDevelop && options.props.current.technicalPlanningPending
        ? options.props.onTechnicalPlanning
        : undefined;
    const actions = collectTicketHeaderActions({
      props: options.props,
      ticket,
      review: options.reviewActions(),
      proposal: options.proposal(),
      continueTechnical,
      hasChanges: options.hasChanges(),
      saving: options.saving(),
      technicalDirty: options.technicalDirty(),
      canInterview: canInterview(),
      implementationBusy: implementationBusy(),
      canDeliver: canDeliver(),
      requirementsIncomplete: requirementsIncomplete(),
      canImplement: canImplement(),
      implementationDisabled: implementationDisabled(),
      implementationDisabledReason: implementationDisabledReason(),
      visibleDisabledReason: visibleDisabledReason(),
      onConfirmProposal: options.onConfirmProposal,
    });
    const primaryId = selectPrimaryHeaderActionId(actions, {
      ticketState: ticket.state,
      continueTechnical: Boolean(continueTechnical),
      technicalPlanningPending: Boolean(options.props.current.technicalPlanningPending),
    });
    return primaryId
      ? actions.map((action) => (action.id === primaryId ? { ...action, primary: true } : action))
      : actions;
  });

  const compactActions = createMemo(() => {
    const actions = headerActions();
    const primary = actions.find((action) => action.primary)?.id;
    return primary
      ? actions.filter(
          (action) => action.id !== primary && !action.persistent && action.id !== "stop",
        )
      : [];
  });

  return {
    canEditSpecification,
    effectiveStatus,
    implementationBusy,
    implementationPreparing,
    canDeliver,
    canImplement,
    implementationDisabled,
    requirementsIncomplete,
    get incompleteReason() {
      return t("tickets.incompleteRequirementsReason");
    },
    visibleDisabledReason,
    canInterview,
    headerActions,
    compactActions,
  };
}

export type TicketWorkspaceActionsController = ReturnType<typeof createTicketWorkspaceActions>;
