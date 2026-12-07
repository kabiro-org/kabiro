import type { RequirementProposal } from "../change/contracts";
import { t } from "../i18n/client";
import type { ReviewActions } from "../review/panel";
import type { TicketHeaderAction } from "../ui/ticket-action-bar";
import type { TicketView, TicketWorkspaceProps } from "./ticket-workspace-types";

export type HeaderActionContext = {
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
const RESUME_CODING_BUSY_STATES = new Set(["dispatching", "running"]);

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
  const hasUndeliveredPrereqs = ctx.props.dependencies.prerequisites.some(
    (item) => !item.delivered,
  );
  return {
    id: "implement",
    label: hasUndeliveredPrereqs ? "Queue implementation" : "Implement",
    disabled: ctx.implementationDisabled,
    title: ctx.implementationDisabledReason,
    describedBy: ctx.visibleDisabledReason ? "ticket-action-reason" : undefined,
    run: () => ctx.props.latestRevision && ctx.props.onImplement(ctx.props.latestRevision.id),
  };
}

function buildCancelImplementationAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  const order = ctx.props.current.implementationOrder;
  if (order?.state !== "waiting" || !ctx.props.onCancelImplementation) return undefined;
  if (!(order.canCancel ?? ctx.props.canDevelop)) return undefined;
  return {
    id: "cancel-implementation",
    label: "Cancel queued implementation",
    disabled: ctx.props.pending,
    run: () => ctx.props.onCancelImplementation?.(),
  };
}

function buildResumeCodingAction(ctx: HeaderActionContext): TicketHeaderAction | undefined {
  if (ctx.ticket.trashedAt || !ctx.props.codingPause) return undefined;
  return {
    id: "resume-coding",
    label: "Resume implementation",
    disabled:
      ctx.props.pending || RESUME_CODING_BUSY_STATES.has(ctx.props.change?.buildTurnState ?? ""),
    run: () => ctx.props.onResumeCoding?.(),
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
  if (ctx.props.codingPause || !ctx.props.onRetryReview) return undefined;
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
    buildCancelImplementationAction,
    buildResumeCodingAction,
    buildResumeChecksAction,
    buildRetryReviewAction,
    buildRevisionAction,
    buildFollowUpAction,
  ];

export function collectTicketHeaderActions(ctx: HeaderActionContext): TicketHeaderAction[] {
  const actions: TicketHeaderAction[] = [];
  for (const build of ACTION_BUILDERS) {
    const action = build(ctx);
    if (action) actions.push(action);
  }
  return actions;
}
