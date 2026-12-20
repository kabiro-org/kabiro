import { createMemo } from "solid-js";
import { t } from "../../app/i18n/client";
import type { TicketHeaderAction } from "../../app/ui/ticket-action-bar";
import type { RequirementProposal, TechnicalDesignRevision } from "../../coding/change/contracts";
import type { ReviewActions } from "../../coding/review/panel";
import {
  effectiveOpenReviewThreads,
  resolveTicketPhase,
  type TicketPhaseModel,
  technicalDesignStale,
} from "./ticket-section-state";
import {
  canEditTicketSpecification,
  type TicketDocumentRevisionView,
  type TicketView,
  type TicketWorkspaceProps,
} from "./ticket-workspace-types";

export const canShowReviewFeedback = (o: {
  change: TicketWorkspaceProps["change"];
  delivery?: TicketWorkspaceProps["delivery"];
  feedbackID?: string | undefined;
  openReviewThreads?: number | undefined;
  hasRevisionThreads?: boolean | undefined;
}): boolean =>
  Boolean(
    o.change &&
      (o.change.headSha ||
        o.feedbackID ||
        o.hasRevisionThreads ||
        (effectiveOpenReviewThreads(o.openReviewThreads, o.delivery?.openReviewThreads) ?? 0) > 0 ||
        o.delivery?.reviewState),
  );

const PRIMARY_PRIORITY = [
  "restore",
  "confirm",
  "revision",
  "deliver",
  "follow-up",
  "implement",
] as const;

export function selectPrimaryHeaderActionId(
  actions: readonly Pick<TicketHeaderAction, "id">[],
  context: { ticketState: TicketView["state"]; continueTechnical: boolean },
): string | undefined {
  const ids = new Set(actions.map((a) => a.id));
  const hit = PRIMARY_PRIORITY.find((id) => ids.has(id));
  if (hit) return hit;
  if (
    (context.continueTechnical ||
      context.ticketState === "inbox" ||
      context.ticketState === "backlog") &&
    ids.has("interview")
  )
    return "interview";
  return ids.has("epic") ? "epic" : undefined;
}

const markPrimary = (
  list: TicketHeaderAction[],
  primaryId: string | undefined,
): TicketHeaderAction[] => {
  const marked = list.map((a) => (a.id === primaryId ? { ...a, primary: true } : a));
  const p = marked.find((a) => a.primary);
  return p ? [...marked.filter((a) => a.id !== p.id), p] : marked;
};

type TicketActionOptions = {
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
};

function buildRevisionAction(
  pending: boolean,
  rev: ReviewActions["revision"] | undefined,
): TicketHeaderAction | undefined {
  if (!rev) return undefined;
  const title =
    rev.disabledReason ??
    (rev.disabled && !rev.sending
      ? t("tickets.actionTipRevisionBusy")
      : pending
        ? t("tickets.actionReasonFinishing")
        : t(rev.count === 1 ? "common.requestChangesTipOne" : "common.requestChangesTipOther", {
            count: rev.count,
          }));
  return {
    id: "revision",
    label: t(rev.sending ? "common.requestingChangesCount" : "common.requestChangesCount", {
      count: rev.count,
    }),
    disabled: pending || rev.disabled,
    title,
    run: rev.request,
  };
}

function buildInterviewAction(
  options: TicketActionOptions,
  continueTechnical: (() => void) | undefined,
): TicketHeaderAction {
  const p = options.props;
  const fullPlanning = p.canDevelop ? p.onFullPlanning : undefined;
  const dirty = options.hasChanges() || options.technicalDirty();
  return {
    id: "interview",
    label: continueTechnical
      ? t("tickets.actionContinueTechnicalPlanning")
      : p.clarificationAction.label,
    title: dirty
      ? t("tickets.saveBeforeAction")
      : continueTechnical
        ? t("tickets.actionTipContinueTechnical")
        : fullPlanning
          ? t("tickets.actionTipClarifyAndDesign")
          : undefined,
    disabled: dirty || p.planningBusy || p.pending,
    run: continueTechnical ?? fullPlanning ?? p.onInterview,
  };
}

function buildPlanActions(
  options: TicketActionOptions,
  cur: TicketPhaseModel,
  continueTechnical: (() => void) | undefined,
): TicketHeaderAction[] {
  const p = options.props;
  const tk = p.current.ticket;
  const list: TicketHeaderAction[] = [];
  if (cur.canInterview && !p.clarificationAction.status)
    list.push(buildInterviewAction(options, continueTechnical));
  if (tk.convertedToEpicId)
    list.push({
      id: "epic",
      label: t("tickets.actionOpenEpic"),
      run: () => tk.convertedToEpicId && p.onOpenEpic(tk.convertedToEpicId),
    });
  if (cur.trashed)
    list.push({ id: "restore", label: t("common.restore"), disabled: p.pending, run: p.onRestore });
  const proposal = options.proposal();
  if (proposal) {
    const isFull = Boolean(proposal.fullPlanning);
    const stale = proposal.base.version !== tk.version;
    list.push({
      id: "confirm",
      label: t(isFull ? "tickets.actionConfirmProductSpec" : "tickets.actionConfirmAnswers"),
      title: stale
        ? t("tickets.proposalStaleNotice")
        : t(isFull ? "tickets.actionTipConfirmProductSpec" : "tickets.actionTipConfirmAnswers"),
      disabled: p.pending || options.saving() || stale,
      run: () => void options.onConfirmProposal(),
    });
  }
  return list;
}

function buildChangeActions(
  options: TicketActionOptions,
  cur: TicketPhaseModel,
  implReason: () => string | undefined,
  visibleReason: () => string | undefined,
): TicketHeaderAction[] {
  const p = options.props;
  const list: TicketHeaderAction[] = [];
  if (!cur.trashed && cur.canDeliver)
    list.push({
      id: "deliver",
      label: t("tickets.actionDeliver"),
      disabled: p.pending,
      run: () => p.change && p.onApproveDelivery(p.change.id),
    });
  if (cur.canImplement) {
    const reason = implReason();
    list.push({
      id: "implement",
      label: t("tickets.actionImplement"),
      disabled: Boolean(reason),
      title: reason,
      describedBy: visibleReason() ? "ticket-action-reason" : undefined,
      run: () => p.latestRevision && p.onImplement(p.latestRevision.id),
    });
  }
  if (!cur.trashed && p.change?.state === "delivered")
    list.push({
      id: "follow-up",
      label: t("tickets.actionCreateFollowUp"),
      title: options.hasChanges() ? t("tickets.saveBeforeAction") : undefined,
      disabled: p.pending || options.hasChanges(),
      run: p.onFollowUp,
    });
  return list;
}

export function createTicketWorkspaceActions(options: TicketActionOptions) {
  const p = options.props;
  const canEditSpecification = () => canEditTicketSpecification(p.current.ticket);
  const phase = createMemo(() =>
    resolveTicketPhase(p, {
      hasProposal: Boolean(options.proposal()),
      openReviewThreads: options.openReviewThreads(),
    }),
  );

  const implReason = (): string | undefined => {
    if (p.pending) return t("tickets.actionReasonFinishing");
    if (p.planningBusy) return t("tickets.actionReasonPlanningBusy");
    if (options.technicalDirty()) return t("tickets.actionReasonTechnicalDirty");
    if (p.current.technicalDesignPresent && !p.canDevelop)
      return t("tickets.actionReasonTechnicalDevReview");
    if (technicalDesignStale(options.technical(), p.latestRevision?.id))
      return t("tickets.actionReasonTechnicalStale");
    if (options.hasChanges()) return t("tickets.actionReasonSavingReqs");
    const doc = options.currentDocument();
    if (doc && doc.requirementRevisionId !== p.latestRevision?.id)
      return t("tickets.actionReasonCompleteReqs");
    return p.implementationAvailable ? undefined : t("tickets.actionReasonNoCodingModel");
  };

  const visibleDisabledReason = () => {
    if (!phase().canImplement) return undefined;
    const reason = implReason();
    return reason === t("tickets.actionReasonFinishing") ||
      reason === t("tickets.actionReasonSavingReqs")
      ? undefined
      : reason;
  };

  const actionGroups = createMemo(() => {
    const cur = phase();
    const continueTechnical =
      p.canDevelop && p.current.technicalPlanningPending ? p.onTechnicalPlanning : undefined;
    const revAction = buildRevisionAction(
      Boolean(p.pending),
      cur.trashed ? undefined : options.reviewActions()?.revision,
    );
    const showFeedback = canShowReviewFeedback({
      change: p.change,
      delivery: p.delivery,
      feedbackID: p.feedbackID,
      openReviewThreads: options.openReviewThreads(),
      hasRevisionThreads: Boolean(revAction),
    });
    const utilities: TicketHeaderAction[] = [];
    if (!cur.trashed && p.change) {
      if (p.onOpenPreview && !showFeedback)
        utilities.push({
          id: "preview",
          label: t("tickets.actionOpenLivePreview"),
          persistent: true,
          run: p.onOpenPreview,
        });
      if (p.canDevelop && p.onOpenIDE && !cur.terminal)
        utilities.push({
          id: "ide",
          label: t("tickets.actionOpenIDE"),
          persistent: true,
          run: p.onOpenIDE,
        });
    }
    const steps = [
      ...buildPlanActions(options, cur, continueTechnical),
      ...buildChangeActions(options, cur, implReason, visibleDisabledReason),
      ...(revAction ? [revAction] : []),
    ];
    const primaryId = selectPrimaryHeaderActionId([...utilities, ...steps], {
      ticketState: p.current.ticket.state,
      continueTechnical: Boolean(continueTechnical),
    });
    const stepActions = markPrimary(steps, primaryId);
    const primaryAction = stepActions.find((a) => a.primary) ?? stepActions[0];
    const openThreads =
      effectiveOpenReviewThreads(options.openReviewThreads(), p.delivery?.openReviewThreads) ?? 0;
    return {
      chromeUtilityActions: utilities,
      chromePrimaryAction: primaryAction,
      secondaryMenuActions: stepActions.filter((a) => a.id !== primaryAction?.id),
      waitingForDeveloperPublish: Boolean(
        !cur.trashed &&
          !p.canDevelop &&
          !cur.implementationBusy &&
          !revAction &&
          p.change?.state === "active" &&
          p.change.implementationState === "committed" &&
          p.delivery?.verificationState === "succeeded" &&
          !p.delivery.approvedAt &&
          openThreads === 0 &&
          cur.reviewReady,
      ),
    };
  });

  return {
    phase,
    canEditSpecification,
    canDeliver: () => phase().canDeliver,
    canImplement: () => phase().canImplement,
    visibleDisabledReason,
    chromeUtilityActions: () => actionGroups().chromeUtilityActions,
    chromePrimaryAction: () => actionGroups().chromePrimaryAction,
    secondaryMenuActions: () => actionGroups().secondaryMenuActions,
    waitingForDeveloperPublish: () => actionGroups().waitingForDeveloperPublish,
  };
}

export type TicketWorkspaceActionsController = ReturnType<typeof createTicketWorkspaceActions>;
