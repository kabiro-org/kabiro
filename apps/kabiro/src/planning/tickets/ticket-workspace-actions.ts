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

export function canShowReviewFeedback(o: {
  change: TicketWorkspaceProps["change"];
  delivery?: TicketWorkspaceProps["delivery"];
  feedbackID?: string | undefined;
  openReviewThreads?: number | undefined;
  hasRevisionThreads?: boolean | undefined;
}): boolean {
  return Boolean(
    o.change &&
      (o.change.headSha ||
        o.feedbackID ||
        o.hasRevisionThreads ||
        (effectiveOpenReviewThreads(o.openReviewThreads, o.delivery?.openReviewThreads) ?? 0) > 0 ||
        o.delivery?.reviewState),
  );
}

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
  const prioritized = PRIMARY_PRIORITY.find((id) => ids.has(id));
  if (prioritized) return prioritized;
  if (
    (context.continueTechnical ||
      context.ticketState === "inbox" ||
      context.ticketState === "backlog") &&
    ids.has("interview")
  )
    return "interview";
  return ids.has("epic") ? "epic" : undefined;
}

const markPrimaryAction = (
  list: TicketHeaderAction[],
  primaryId: string | undefined,
): TicketHeaderAction[] => {
  const marked = list.map((a) => (a.id === primaryId ? { ...a, primary: true } : a));
  const pItem = marked.find((a) => a.primary);
  return pItem ? [...marked.filter((a) => a.id !== pItem.id), pItem] : marked;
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

function buildImplementAction(
  p: TicketWorkspaceProps,
  cur: TicketPhaseModel,
  disabledReason: () => string | undefined,
  visibleReason: () => string | undefined,
): TicketHeaderAction | undefined {
  if (!cur.canImplement) return undefined;
  const reason = disabledReason();
  return {
    id: "implement",
    label: t("tickets.actionImplement"),
    disabled: Boolean(reason),
    title: reason,
    describedBy: visibleReason() ? "ticket-action-reason" : undefined,
    run: () => p.latestRevision && p.onImplement(p.latestRevision.id),
  };
}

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

function buildInterviewAction(
  options: TicketActionOptions,
  continueTechnical: (() => void) | undefined,
): TicketHeaderAction {
  const p = options.props;
  const fullPlanning = p.canDevelop ? p.onFullPlanning : undefined;
  return {
    id: "interview",
    label: continueTechnical
      ? t("tickets.actionContinueTechnicalPlanning")
      : p.clarificationAction.label,
    title:
      options.hasChanges() || options.technicalDirty()
        ? t("tickets.saveBeforeAction")
        : continueTechnical
          ? t("tickets.actionTipContinueTechnical")
          : fullPlanning
            ? t("tickets.actionTipClarifyAndDesign")
            : undefined,
    disabled: options.hasChanges() || options.technicalDirty() || p.planningBusy || p.pending,
    run: continueTechnical ?? fullPlanning ?? p.onInterview,
  };
}

function buildDocumentActions(
  options: TicketActionOptions,
  cur: TicketPhaseModel,
  continueTechnical: (() => void) | undefined,
  disabledReason: () => string | undefined,
  visibleReason: () => string | undefined,
): TicketHeaderAction[] {
  const p = options.props;
  const tk = p.current.ticket;
  const proposal = options.proposal();
  const doc: TicketHeaderAction[] = [];
  if (cur.canInterview && !p.clarificationAction.status)
    doc.push(buildInterviewAction(options, continueTechnical));
  if (tk.convertedToEpicId)
    doc.push({
      id: "epic",
      label: t("tickets.actionOpenEpic"),
      run: () => tk.convertedToEpicId && p.onOpenEpic(tk.convertedToEpicId),
    });
  if (cur.trashed)
    doc.push({ id: "restore", label: t("common.restore"), disabled: p.pending, run: p.onRestore });
  if (proposal) {
    const isFull = Boolean(proposal.fullPlanning);
    const staleVersion = proposal.base.version !== tk.version;
    doc.push({
      id: "confirm",
      label: t(isFull ? "tickets.actionConfirmProductSpec" : "tickets.actionConfirmAnswers"),
      title: staleVersion
        ? t("tickets.proposalStaleNotice")
        : t(isFull ? "tickets.actionTipConfirmProductSpec" : "tickets.actionTipConfirmAnswers"),
      disabled: p.pending || options.saving() || staleVersion,
      run: () => void options.onConfirmProposal(),
    });
  }
  if (!cur.trashed && cur.canDeliver)
    doc.push({
      id: "deliver",
      label: t("tickets.actionDeliver"),
      disabled: p.pending,
      run: () => p.change && p.onApproveDelivery(p.change.id),
    });
  const impl = buildImplementAction(p, cur, disabledReason, visibleReason);
  if (impl) doc.push(impl);
  if (!cur.trashed && p.change?.state === "delivered")
    doc.push({
      id: "follow-up",
      label: t("tickets.actionCreateFollowUp"),
      title: options.hasChanges() ? t("tickets.saveBeforeAction") : undefined,
      disabled: p.pending || options.hasChanges(),
      run: p.onFollowUp,
    });
  return doc;
}

function isWaitingForDeveloperPublish(
  p: TicketWorkspaceProps,
  cur: TicketPhaseModel,
  openThreads: number | undefined,
  hasRevisionAction: boolean,
): boolean {
  if (cur.trashed || p.canDevelop || cur.implementationBusy || hasRevisionAction) return false;
  const d = p.delivery;
  if (
    p.change?.state !== "active" ||
    p.change.implementationState !== "committed" ||
    d?.verificationState !== "succeeded" ||
    d.approvedAt ||
    (effectiveOpenReviewThreads(openThreads, d.openReviewThreads) ?? 0) > 0
  )
    return false;
  return (
    d.reviewState === "passed" ||
    (d.reviewState === "incomplete" &&
      !(d.reviewFindings ?? []).some((f) => f.severity === "blocking"))
  );
}

export function createTicketWorkspaceActions(options: TicketActionOptions) {
  const p = options.props;
  const ticket = () => p.current.ticket;
  const canEditSpecification = () => canEditTicketSpecification(ticket());
  const phase = createMemo(() =>
    resolveTicketPhase(p, {
      hasProposal: Boolean(options.proposal()),
      openReviewThreads: options.openReviewThreads(),
    }),
  );

  const implementationDisabledReason = (): string | undefined => {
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
    const reason = implementationDisabledReason();
    return reason === t("tickets.actionReasonFinishing") ||
      reason === t("tickets.actionReasonSavingReqs")
      ? undefined
      : reason;
  };

  const actionGroups = createMemo(() => {
    const tk = ticket();
    const cur = phase();
    const continueTechnical =
      p.canDevelop && p.current.technicalPlanningPending ? p.onTechnicalPlanning : undefined;
    const showFeedback = canShowReviewFeedback({
      change: p.change,
      delivery: p.delivery,
      feedbackID: p.feedbackID,
      openReviewThreads: options.openReviewThreads(),
      hasRevisionThreads: Boolean(options.reviewActions()?.revision),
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
    const doc = buildDocumentActions(
      options,
      cur,
      continueTechnical,
      implementationDisabledReason,
      visibleDisabledReason,
    );
    const revAction = buildRevisionAction(
      Boolean(p.pending),
      cur.trashed ? undefined : options.reviewActions()?.revision,
    );
    const all = [...utilities, ...doc, ...(revAction ? [revAction] : [])];
    const primaryId = selectPrimaryHeaderActionId(all, {
      ticketState: tk.state,
      continueTechnical: Boolean(continueTechnical),
    });
    const markedAll = markPrimaryAction(all, primaryId);
    const stepActions = markPrimaryAction([...doc, ...(revAction ? [revAction] : [])], primaryId);
    const primaryAction = stepActions.find((a) => a.primary) ?? stepActions[0];
    const secondaryMenuActions = stepActions.filter((a) => a.id !== primaryAction?.id);
    const waitingForDeveloperPublish = isWaitingForDeveloperPublish(
      p,
      cur,
      options.openReviewThreads(),
      Boolean(revAction),
    );
    return {
      headerActions: markedAll,
      chromeUtilityActions: utilities,
      chromePrimaryAction: primaryAction,
      secondaryMenuActions,
      waitingForDeveloperPublish,
    };
  });

  return {
    phase,
    canEditSpecification,
    canDeliver: () => phase().canDeliver,
    canImplement: () => phase().canImplement,
    visibleDisabledReason,
    headerActions: () => actionGroups().headerActions,
    chromeUtilityActions: () => actionGroups().chromeUtilityActions,
    chromePrimaryAction: () => actionGroups().chromePrimaryAction,
    secondaryMenuActions: () => actionGroups().secondaryMenuActions,
    waitingForDeveloperPublish: () => actionGroups().waitingForDeveloperPublish,
  };
}

export type TicketWorkspaceActionsController = ReturnType<typeof createTicketWorkspaceActions>;
