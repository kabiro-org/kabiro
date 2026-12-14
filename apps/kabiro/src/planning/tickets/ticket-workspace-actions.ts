import { createMemo } from "solid-js";
import { ticketBoardStatusCode } from "#domain/interface";
import { t } from "../../app/i18n/client";
import type { TicketHeaderAction } from "../../app/ui/ticket-action-bar";
import type { RequirementProposal, TechnicalDesignRevision } from "../../coding/change/contracts";
import type { ReviewActions } from "../../coding/review/panel";
import {
  effectiveOpenReviewThreads,
  isImplementationBusy,
  isImplementationPreparing,
  isTerminalChangeState,
  technicalDesignStale,
} from "./ticket-section-state";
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

export function canShowReviewFeedback(options: {
  change: TicketWorkspaceProps["change"];
  delivery?: TicketWorkspaceProps["delivery"];
  feedbackID?: string | undefined;
  openReviewThreads?: number | undefined;
  hasRevisionThreads?: boolean | undefined;
}): boolean {
  if (!options.change) return false;
  return Boolean(
    options.change.headSha ||
      options.feedbackID ||
      options.hasRevisionThreads ||
      (effectiveOpenReviewThreads(options.openReviewThreads, options.delivery?.openReviewThreads) ??
        0) > 0 ||
      options.delivery?.reviewState,
  );
}

const PRIMARY_ACTION_PRIORITY = [
  "restore",
  "confirm",
  "revision",
  "deliver",
  "follow-up",
  "implement",
] as const;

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
  const p = options.props;
  const ticket = () => p.current.ticket;
  const canEditSpecification = () => canEditTicketSpecification(ticket());
  const effectiveStatus = () =>
    ticketBoardStatusCode({
      ticketState: ticket().state,
      changeState: p.change?.state,
      verificationState: p.change?.verificationState,
      buildTurnState: p.buildInProgress ? "running" : p.change?.buildTurnState,
      buildTurnPurpose: p.change?.buildTurnPurpose,
      implementationState: p.change?.implementationState,
    });
  const implementationBusy = () => isImplementationBusy(p.change, p.buildInProgress);
  const implementationPreparing = () => isImplementationPreparing(p.change);
  const canDeliver = () => {
    const revState = p.delivery?.reviewState;
    const reviewOk =
      revState === "passed" ||
      (revState === "incomplete" &&
        !(p.delivery?.reviewFindings ?? []).some((f) => f.severity === "blocking"));
    return (
      !ticket().trashedAt &&
      p.canDevelop &&
      p.change?.state === "active" &&
      p.change.implementationState === "committed" &&
      !implementationBusy() &&
      p.delivery?.verificationState === "succeeded" &&
      reviewOk &&
      !(
        effectiveOpenReviewThreads(options.openReviewThreads(), p.delivery?.openReviewThreads) ?? 0
      ) &&
      !p.delivery.approvedAt
    );
  };
  const readyWithoutChange = () =>
    !ticket().trashedAt &&
    !ticket().convertedToEpicId &&
    ticket().state === "ready" &&
    !p.change &&
    !options.proposal();
  const canImplement = () => Boolean(readyWithoutChange() && p.latestRevision);
  const requirementsIncomplete = () => Boolean(readyWithoutChange() && !p.latestRevision);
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
    if (!p.implementationAvailable) return t("tickets.actionReasonNoCodingModel");
    return undefined;
  };
  const implementationDisabled = () => Boolean(implementationDisabledReason());
  const visibleDisabledReason = () => {
    if (!canImplement() || p.codingOptionsOpen) return undefined;
    const reason = implementationDisabledReason();
    return reason === t("tickets.actionReasonFinishing") ||
      reason === t("tickets.actionReasonSavingReqs")
      ? undefined
      : reason;
  };
  const canInterview = () =>
    !ticket().trashedAt &&
    !ticket().convertedToEpicId &&
    ticket().state !== "cancelled" &&
    !p.latestRevision?.approvedAt &&
    !p.change &&
    !options.proposal();
  const canShowFeedback = () =>
    canShowReviewFeedback({
      change: p.change,
      delivery: p.delivery,
      feedbackID: p.feedbackID,
      openReviewThreads: options.openReviewThreads(),
      hasRevisionThreads: Boolean(options.reviewActions()?.revision),
    });

  const planningActions = (
    tk: TicketView,
    continueTechnical: (() => void) | undefined,
  ): Array<TicketHeaderAction | false | undefined> => {
    const proposal = options.proposal();
    const fullPlanning = p.canDevelop ? p.onFullPlanning : undefined;
    return [
      canInterview() &&
        !p.clarificationAction.status && {
          id: "interview",
          label: continueTechnical
            ? t("tickets.actionContinueTechnicalPlanning")
            : p.clarificationAction.label,
          title: continueTechnical
            ? t("tickets.actionTipContinueTechnical")
            : fullPlanning
              ? t("tickets.actionTipClarifyAndDesign")
              : undefined,
          disabled: options.hasChanges() || options.technicalDirty() || p.planningBusy || p.pending,
          run: continueTechnical ?? fullPlanning ?? p.onInterview,
        },
      Boolean(tk.convertedToEpicId) && {
        id: "epic",
        label: t("tickets.actionOpenEpic"),
        run: () => tk.convertedToEpicId && p.onOpenEpic(tk.convertedToEpicId),
      },
      Boolean(tk.trashedAt) && {
        id: "restore",
        label: t("common.restore"),
        disabled: p.pending || Boolean(tk.trashStopPending),
        run: p.onRestore,
      },
      proposal && {
        id: "confirm",
        label: proposal.fullPlanning
          ? t("tickets.actionConfirmProductSpec")
          : t("tickets.actionConfirmAnswers"),
        title: proposal.fullPlanning
          ? t("tickets.actionTipConfirmProductSpec")
          : t("tickets.actionTipConfirmAnswers"),
        disabled: p.pending || options.saving() || proposal.base.version !== tk.version,
        run: () => void options.onConfirmProposal(),
      },
      requirementsIncomplete() && {
        id: "implement",
        label: t("tickets.actionImplement"),
        disabled: true,
        title: t("tickets.incompleteRequirementsReason"),
        describedBy: "ticket-action-reason",
        run: () => {},
      },
      canImplement() &&
        !p.codingOptionsOpen && {
          id: "implement",
          label: t("tickets.actionImplement"),
          disabled: implementationDisabled(),
          title: implementationDisabledReason(),
          describedBy: visibleDisabledReason() ? "ticket-action-reason" : undefined,
          run: () => p.latestRevision && p.onImplement(p.latestRevision.id),
        },
    ];
  };

  const deliveryActions = (tk: TicketView): Array<TicketHeaderAction | false | undefined> => {
    if (tk.trashedAt) return [];
    const review = options.reviewActions();
    const rev = review?.revision;
    const revTitle =
      rev &&
      (rev.disabledReason ||
        (rev.disabled && !rev.sending
          ? t("tickets.actionTipRevisionBusy")
          : p.pending
            ? t("tickets.actionReasonFinishing")
            : t(rev.count === 1 ? "common.requestChangesTipOne" : "common.requestChangesTipOther", {
                count: rev.count,
              })));
    return [
      p.change &&
        p.onOpenPreview &&
        !(canShowFeedback() && p.livePreview) && {
          id: "preview",
          label: t("tickets.actionOpenLivePreview"),
          persistent: true,
          run: p.onOpenPreview,
        },
      p.change &&
        p.canDevelop &&
        p.onOpenIDE &&
        !isTerminalChangeState(p.change.state) && {
          id: "ide",
          label: t("tickets.actionOpenIDE"),
          persistent: true,
          run: p.onOpenIDE,
        },
      canShowFeedback() &&
        review?.addFeedback && {
          id: "feedback",
          label: t("common.addFeedback"),
          title: t("workspace.reviewFeedbackCtaTip"),
          run: review.addFeedback,
        },
      canDeliver() && {
        id: "deliver",
        label: t("tickets.actionDeliver"),
        disabled: p.pending,
        run: () => p.change && p.onApproveDelivery(p.change.id),
      },
      rev && {
        id: "revision",
        label: t(rev.sending ? "common.requestingChangesCount" : "common.requestChangesCount", {
          count: rev.count,
        }),
        disabled: p.pending || rev.disabled,
        title: revTitle,
        run: rev.request,
      },
      p.change?.state === "delivered" && {
        id: "follow-up",
        label: t("tickets.actionCreateFollowUp"),
        disabled: p.pending || options.hasChanges(),
        run: p.onFollowUp,
      },
    ];
  };

  const headerActions = createMemo(() => {
    const tk = ticket();
    const continueTechnical =
      p.canDevelop && p.current.technicalPlanningPending ? p.onTechnicalPlanning : undefined;
    const [interview, epic, restore, confirm, incompleteImpl, impl] = planningActions(
      tk,
      continueTechnical,
    );
    const [preview, ide, feedback, deliver, revision, followUp] = deliveryActions(tk);
    const actions = [
      interview,
      epic,
      preview,
      ide,
      feedback,
      restore,
      confirm,
      deliver,
      incompleteImpl,
      impl,
      revision,
      followUp,
    ].filter((a): a is TicketHeaderAction => Boolean(a));
    const primaryId = selectPrimaryHeaderActionId(actions, {
      ticketState: tk.state,
      continueTechnical: Boolean(continueTechnical),
      technicalPlanningPending: Boolean(p.current.technicalPlanningPending),
    });
    return primaryId
      ? actions.map((action) => (action.id === primaryId ? { ...action, primary: true } : action))
      : actions;
  });

  const compactActions = createMemo(() => {
    const actions = headerActions();
    const primary = actions.find((a) => a.primary)?.id;
    return primary ? actions.filter((a) => a.id !== primary && !a.persistent) : [];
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
