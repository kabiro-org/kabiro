import { createMemo } from "solid-js";
import { ticketBoardStatus } from "#domain/interface/ticket-board";
import type { RequirementProposal, TechnicalDesignRevision } from "../change/contracts";
import { t } from "../i18n/client";
import type { ReviewActions } from "../review/panel";
import type { TicketHeaderAction } from "../ui/ticket-action-bar";
import {
  effectiveOpenReviewThreads,
  isActiveTurnState,
  technicalDesignStale,
} from "./ticket-state-helpers";
import { collectTicketHeaderActions } from "./ticket-workspace-action-builders";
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

const PRIMARY_ACTION_PRIORITY = [
  "restore",
  "confirm",
  "retry-promotion",
  "resume-coding",
  "resume-checks",
  "retry-review",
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
        options.props.current.implementationOrder?.state !== "waiting" &&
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
