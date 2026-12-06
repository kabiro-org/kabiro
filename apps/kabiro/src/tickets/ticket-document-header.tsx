import { createEffect, createSignal, For, Match, Show, Switch } from "solid-js";
import type { ProjectAgentEvalSummary } from "#domain/project/agents";
import type { TechnicalDesignRevision } from "../change/contracts";
import { type TranslationKey, t } from "../i18n/client";
import { type ReviewActions, ReviewThreadStatus } from "../review/panel";
import { getProjectAgentEvalSummary } from "../server-functions/project-agents";
import { serverCall } from "../server-functions/result";
import { sourceReviewURL } from "../source-review";
import { Feedback, SaveFeedback } from "../ui/feedback";
import { localizeTicketActionLabel, TicketActionBar } from "./ticket-action-bar";
import { TicketChecks } from "./ticket-checks";
import { resolveHeaderPlanningBadges } from "./ticket-header-planning-badges";
import { TicketSecondaryActions } from "./ticket-secondary-actions";
import {
  hasSuppressedTicketCheckAlert,
  resolveTicketActivityNotice,
  resolveTicketChecksFlags,
  resolveTicketProgressBanner,
  resolveTicketSaveFeedback,
  resolveTicketTechnicalBadge,
} from "./ticket-section-state";
import { effectiveOpenReviewThreads } from "./ticket-state-helpers";
import type { TicketWorkspaceActionsController } from "./ticket-workspace-actions";
import type { TicketDraftController } from "./ticket-workspace-draft";
import { RichTextSurface } from "./ticket-workspace-slash";
import type {
  RequirementRevisionView,
  RichTextHandlerOptions,
  RichTextHandlers,
  TicketWorkspaceProps,
} from "./ticket-workspace-types";

type WorkflowStepState = "done" | "current" | "upcoming";
type WorkflowStep = {
  id: "plan" | "build" | "review" | "delivered";
  labelKey: TranslationKey;
  state: WorkflowStepState;
  complete?: boolean;
};

const WORKFLOW_STEPS = [
  { id: "plan", labelKey: "tickets.workflowPlan" },
  { id: "build", labelKey: "tickets.workflowBuild" },
  { id: "review", labelKey: "tickets.workflowReview" },
  { id: "delivered", labelKey: "tickets.workflowDelivered" },
] as const satisfies ReadonlyArray<{ id: WorkflowStep["id"]; labelKey: TranslationKey }>;

const TECHNICAL_BADGE_KEYS: Readonly<Record<string, TranslationKey>> = {
  "Editing technical design": "tickets.badgeEditingDesign",
  "Technical design pending": "tickets.badgeDesignPending",
  "Technical design out of date": "tickets.badgeDesignStale",
  "Developer review required": "tickets.badgeDevReviewRequired",
  "Technical planning in progress": "tickets.badgeTechPlanningInProgress",
};

const STATUS_KEYS: Readonly<Record<string, TranslationKey>> = {
  Delivered: "tickets.statusDelivered",
  Cancelled: "tickets.statusCancelled",
  Completed: "tickets.statusCompleted",
  Delivering: "tickets.statusDelivering",
  Cancelling: "tickets.statusCancelling",
  "Review needs attention": "tickets.statusReviewNeedsAttention",
  "Preparing independent review": "tickets.statusPreparingReview",
  "Independent review": "tickets.statusIndependentReview",
  "Change starting": "tickets.statusChangeStarting",
  "Change failed": "tickets.statusChangeFailed",
  "Needs attention": "tickets.statusNeedsAttention",
  Implementation: "tickets.statusImplementation",
  "Implementation paused": "tickets.statusImplementationPaused",
  Stopped: "tickets.statusStopped",
  Verified: "tickets.statusVerified",
  "Verification failed": "tickets.statusVerificationFailed",
  "Verification running": "tickets.statusVerificationRunning",
  "Verification starting": "tickets.statusVerificationStarting",
  "Verification pending": "tickets.statusVerificationPending",
  Requirements: "tickets.statusRequirements",
  Idea: "tickets.statusIdea",
};

function localizeLabel(value: string, map: Readonly<Record<string, TranslationKey>>): string {
  const key = map[value];
  return key ? t(key) : value;
}

function resolveTicketWorkflowSteps(options: {
  workspace: TicketWorkspaceProps;
  implementationBusy: boolean;
}): readonly WorkflowStep[] | undefined {
  const { workspace, implementationBusy } = options;
  const ticket = workspace.current.ticket;
  if (ticket.trashedAt || ticket.convertedToEpicId || ticket.state === "cancelled") {
    return undefined;
  }
  const change = workspace.change;
  if (change?.state === "cancelled") {
    return undefined;
  }
  if (change?.state === "delivered" || ticket.state === "done") {
    return WORKFLOW_STEPS.map((step, index) => ({
      ...step,
      state: index === 3 ? "current" : "done",
      complete: true,
    }));
  }
  let currentIndex = 0;
  if (change?.state === "delivering") {
    currentIndex = 3;
  } else if (change) {
    const correcting = ["pending", "dispatching", "running"].includes(
      workspace.delivery?.correctionState ?? "",
    );
    const inBuild =
      implementationBusy ||
      Boolean(workspace.codingPause) ||
      correcting ||
      change.implementationState !== "committed";
    currentIndex = inBuild ? 1 : 2;
  }
  return WORKFLOW_STEPS.map((step, index) => ({
    ...step,
    state: index < currentIndex ? "done" : index === currentIndex ? "current" : "upcoming",
  }));
}

export function TicketDocumentHeader(props: {
  workspace: TicketWorkspaceProps;
  draft: TicketDraftController;
  actions: TicketWorkspaceActionsController;
  reviewActions: ReviewActions | undefined;
  openReviewThreads: number | undefined;
  technical: TechnicalDesignRevision | undefined;
  technicalDirty: boolean;
  historyOpen: boolean;
  technicalOpen: boolean;
  documentNotice: boolean;
  implementationRevision: RequirementRevisionView | undefined;
  richTextHandlers: (options: RichTextHandlerOptions) => RichTextHandlers;
  onToggleHistory: () => void;
  onToggleTechnical: () => void;
  onOpenCurrentHistory: () => void;
  onDismissDocumentNotice: () => void;
}) {
  const openThreads = () =>
    effectiveOpenReviewThreads(
      props.openReviewThreads,
      props.workspace.delivery?.openReviewThreads,
    );
  const technicalBadge = () =>
    resolveTicketTechnicalBadge({
      workspace: props.workspace,
      hasProposal: Boolean(props.draft.proposal()),
      technical: props.technical,
      technicalDirty: props.technicalDirty,
    });
  const saveFeedback = () =>
    resolveTicketSaveFeedback({
      hasProposal: Boolean(props.draft.proposal()),
      editing: props.draft.editing(),
      hasChanges: props.draft.hasChanges(),
      saving: props.draft.saving(),
      editorError: props.draft.editorError(),
      savedDocument: props.draft.savedDocument(),
    });
  const activityNotice = () => resolveTicketActivityNotice(props.workspace);
  const progressBanner = () =>
    resolveTicketProgressBanner({
      workspace: props.workspace,
      hasProposal: Boolean(props.draft.proposal()),
      technicalDirty: props.technicalDirty,
      requirementsIncomplete: props.actions.requirementsIncomplete(),
      incompleteReason: props.actions.incompleteReason,
      description: props.draft.description(),
      summary: props.draft.summary(),
      implementationBusy: props.actions.implementationBusy(),
      implementationPreparing: props.actions.implementationPreparing(),
      openThreads: openThreads(),
    });
  const [agentEvalSummary, setAgentEvalSummary] = createSignal<ProjectAgentEvalSummary | undefined>(
    undefined,
  );

  createEffect(
    () => (props.workspace.change ? props.workspace.projectID : undefined),
    (projectID) => {
      if (!projectID) {
        setAgentEvalSummary(undefined);
        return;
      }
      let active = true;
      void serverCall(getProjectAgentEvalSummary({ data: [projectID] }))
        .then((summary) => {
          if (active) setAgentEvalSummary(summary);
        })
        .catch(() => {
          if (active) setAgentEvalSummary(undefined);
        });
      return () => {
        active = false;
      };
    },
  );

  const checksFlags = () =>
    resolveTicketChecksFlags({
      workspace: props.workspace,
      implementationBusy: props.actions.implementationBusy(),
      implementationPreparing: props.actions.implementationPreparing(),
    });
  const planningBadges = () =>
    resolveHeaderPlanningBadges({
      technicalBadge: technicalBadge(),
      hasChange: Boolean(props.workspace.change),
      hasProposal: Boolean(props.draft.proposal()),
      technicalPlanningPending: Boolean(props.workspace.current.technicalPlanningPending),
      planningBusy: Boolean(props.workspace.planningBusy),
      canInterview: props.actions.canInterview(),
      clarificationAction: props.workspace.clarificationAction,
    });
  const visibleTechnicalBadge = () => planningBadges().technicalBadge;
  const visibleClarificationStatus = () => planningBadges().clarificationStatus;
  const standardSaveFeedback = () => {
    const feedback = saveFeedback();
    return feedback.kind === "standard" ? feedback.state : undefined;
  };
  const visibleProgressBanner = () => {
    const banner = progressBanner();
    return banner.kind === "hidden" ? undefined : banner;
  };
  const codingPausedMessage = () => {
    const notice = activityNotice();
    if (notice.kind !== "coding-paused") return undefined;
    return notice.reason === "accounting-incomplete"
      ? t("tickets.codingPausedAccounting")
      : t("tickets.codingPausedAllowance");
  };
  const progressBannerActionable = (kind: string) =>
    kind === "blocked" ||
    kind === "technical-dirty" ||
    kind === "proposal-review" ||
    kind === "incomplete";
  const actionableProgressBanner = () => {
    const banner = visibleProgressBanner();
    if (!banner) return undefined;
    if (progressBannerActionable(banner.kind)) return banner;
    if (banner.hasActionReasonId && !props.actions.visibleDisabledReason()) return banner;
    return undefined;
  };
  const workflowSteps = () =>
    resolveTicketWorkflowSteps({
      workspace: props.workspace,
      implementationBusy: props.actions.implementationBusy(),
    });
  const hasSecondaryMenu = () =>
    Boolean(
      !props.workspace.current.ticket.convertedToEpicId ||
        props.workspace.current.revisions.length ||
        props.workspace.current.documentRevisions.length,
    );
  const hasActions = () => props.actions.headerActions().length > 0;
  const hasFlowStatus = () =>
    Boolean(
      props.workspace.change ||
        visibleTechnicalBadge() ||
        props.draft.proposal() ||
        visibleClarificationStatus(),
    );

  return (
    <header class="ticket-document-heading mb-3 grid gap-2 border-b border-line-subtle pb-4">
      <div class="ticket-status-row flex min-h-[var(--control-height)] min-w-0 flex-col [&>.ticket-document-notice]:mt-2">
        <div class="ticket-eyebrow-bar flex min-h-[var(--control-height)] min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <div class="ticket-eyebrow-left flex min-w-0 flex-auto flex-wrap items-center gap-x-2 gap-y-1">
            <span class="ticket-meta-ref inline-flex items-center whitespace-nowrap rounded-xs border border-line-subtle bg-metadata px-1.5 py-0.5 font-mono text-xs font-medium leading-[1.3] text-ink-muted [.workspace-window-ticket_&]:hidden">
              {props.workspace.ticketReference}
            </span>
            <span
              class="ticket-eyebrow-sep select-none text-xs leading-none text-ink-faint [.workspace-window-ticket_&]:hidden"
              aria-hidden="true"
            >
              ·
            </span>
            <Show
              when={workflowSteps()}
              fallback={
                <span class="ticket-eyebrow-status whitespace-nowrap text-xs font-medium leading-[var(--leading-label)] text-ink-muted">
                  {localizeLabel(props.actions.effectiveStatus(), STATUS_KEYS)}
                </span>
              }
            >
              {(steps) => (
                <ol
                  class="ticket-workflow-steps m-0 inline-flex min-w-0 list-none flex-wrap items-center gap-x-1.5 gap-y-1 p-0"
                  aria-label={t("tickets.workflowAria")}
                >
                  <For each={steps()} keyed={(step) => step.id}>
                    {(step) => (
                      <li
                        class="ticket-workflow-step inline-flex items-center gap-1 whitespace-nowrap text-xs font-normal leading-[var(--leading-label)] text-ink-faint not-first:before:me-0.5 not-first:before:font-normal not-first:before:text-line-strong not-first:before:content-['›'] data-[state=done]:font-medium data-[state=done]:text-ink-muted data-[state=current]:font-semibold data-[state=current]:text-river-deep"
                        data-state={step().state}
                        data-complete={step().complete ? "true" : undefined}
                        aria-current={step().state === "current" ? "step" : undefined}
                      >
                        <span
                          class={`ticket-workflow-mark inline-flex flex-none items-center justify-center rounded-full text-[10px] leading-none ${
                            step().state === "done" || step().complete
                              ? "size-auto border-0 bg-transparent text-river-deep opacity-78 shadow-none"
                              : step().state === "current"
                                ? "size-[6px] border border-river-deep bg-river-deep [box-shadow:0_0_0_2px_var(--color-river-soft)]"
                                : "size-[5px] border border-line-default"
                          }`}
                          aria-hidden="true"
                        >
                          {step().state === "done" || step().complete ? "✓" : ""}
                        </span>
                        <span>{t(step().labelKey)}</span>
                      </li>
                    )}
                  </For>
                </ol>
              )}
            </Show>
          </div>
          <div class="ticket-eyebrow-right ms-auto flex min-w-0 flex-none items-center justify-end gap-2 [&_.save-feedback]:min-w-0 [&_.save-feedback]:bg-transparent [&_.save-feedback]:p-0 [&_.save-feedback]:text-xs [&_.save-feedback]:font-normal [&_.save-feedback]:leading-[var(--leading-label)] [&_.save-feedback]:text-ink-faint [&>.save-feedback:has(>span:last-child:empty)]:hidden [&_.workspace-menu-trigger]:size-[28px] [&_.workspace-menu-trigger]:min-h-[28px] [&_.workspace-menu-trigger]:rounded-xs [&_.workspace-menu-trigger]:p-1 [&_.workspace-menu-trigger]:text-ink-muted pointer-coarse:[&_.workspace-menu-trigger]:size-[var(--touch-target)] pointer-coarse:[&_.workspace-menu-trigger]:min-h-[var(--touch-target)] pointer-coarse:[&_.workspace-menu-trigger]:min-w-[var(--touch-target)]">
            <Switch>
              <Match when={saveFeedback().kind === "proposal-private"}>
                <Feedback
                  class="save-feedback"
                  state="idle"
                  message={t("tickets.proposalEditsPrivate")}
                />
              </Match>
              <Match when={standardSaveFeedback()}>
                {(state) => <SaveFeedback state={state()} />}
              </Match>
            </Switch>
            <Show when={hasSecondaryMenu()}>
              <TicketSecondaryActions
                people={props.workspace.people}
                compactActions={props.actions.compactActions()}
                onReloadReview={props.reviewActions?.reload}
                requestDetails={
                  props.draft.separateSummary() ? (
                    <RichTextSurface
                      attachmentScopeKey={`ticket:${props.workspace.current.ticket.id}:description`}
                      value={props.draft.description()}
                      label={t("tickets.requestDetails")}
                      field="description"
                      editable={props.actions.canEditSpecification()}
                      placeholder={t("tickets.requestDetailsPlaceholder")}
                      class="ticket-inline-description markdown-body -mx-1.5 min-h-6 p-1.5 text-md leading-[var(--leading-body)] text-ink-muted [&>:first-child]:mt-0 [&>:last-child]:mb-0"
                      {...props.richTextHandlers({
                        slash: true,
                        update: props.draft.updateDescription,
                      })}
                    />
                  ) : undefined
                }
                reviewSourceURL={
                  props.workspace.canDevelop
                    ? sourceReviewURL(props.workspace.delivery?.pullRequestUrl)
                    : undefined
                }
                onRetryReview={
                  !props.workspace.current.ticket.trashedAt &&
                  props.workspace.change &&
                  props.workspace.onRetryReview &&
                  ["incomplete", "failed", "stopped", "passed", "changes-requested"].includes(
                    props.workspace.delivery?.reviewState ?? "",
                  )
                    ? () =>
                        props.workspace.change &&
                        props.workspace.onRetryReview?.(props.workspace.change.id)
                    : undefined
                }
                technicalAvailable={Boolean(props.workspace.canDevelop && props.technical)}
                technicalOpen={props.technicalOpen}
                onTechnicalNotes={props.onToggleTechnical}
                converted={Boolean(props.workspace.current.ticket.convertedToEpicId)}
                epics={props.workspace.epics}
                epicID={props.workspace.current.ticket.epicId}
                pending={props.workspace.pending || Boolean(props.workspace.dependencies.pending)}
                pullRequestUrl={props.workspace.delivery?.pullRequestUrl}
                failure={props.workspace.change?.failure}
                cleanupError={props.workspace.delivery?.cleanupError}
                canStop={props.actions.implementationBusy()}
                onAssignEpic={props.workspace.onAssignEpic}
                onStop={props.workspace.onStopImplementation}
                dependencies={{
                  candidates: props.workspace.dependencies.candidates,
                  admitted: props.workspace.dependencies.admitted,
                  onAdd: props.workspace.dependencies.onAdd,
                }}
                trashed={Boolean(props.workspace.current.ticket.trashedAt)}
                onTrash={props.workspace.onTrash}
                historyAvailable={Boolean(
                  props.workspace.current.revisions.length ||
                    props.workspace.current.documentRevisions.length,
                )}
                historyOpen={props.historyOpen}
                onHistory={props.onToggleHistory}
                onConnectLocalAgent={
                  props.workspace.canDevelop ? props.workspace.onOpenLocalConnect : undefined
                }
              />
            </Show>
          </div>
        </div>
        <div class="ticket-title-row mt-2.5 mb-3 w-full min-w-0">
          <RichTextSurface
            value={props.draft.title()}
            label={t("tickets.ticketTitleLabel")}
            field="title"
            editable={props.actions.canEditSpecification()}
            plain={true}
            placeholder={t("tickets.untitledTicket")}
            class="ticket-inline-title -mx-1 block min-h-8 min-w-0 px-1 py-0.5 font-sans text-[1.625rem] font-semibold leading-[1.25] tracking-[-0.02em] text-ink [overflow-wrap:anywhere] max-[520px]:text-[1.375rem]"
            {...props.richTextHandlers({ update: props.draft.setTitle })}
          />
        </div>
        <Show when={hasActions() || hasFlowStatus()}>
          <div class="ticket-flow-bar flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2.5 [&>.ticket-header-actions]:w-auto [&>.ticket-header-actions]:flex-[0_1_auto] [&>.ticket-header-actions]:justify-start [&>.ticket-header-actions]:gap-2 [&>.ticket-header-actions]:p-0">
            <Show when={hasActions()}>
              <TicketActionBar
                actions={props.actions.headerActions()}
                collapsible={hasSecondaryMenu()}
              />
            </Show>
            <Show when={hasFlowStatus()}>
              <div class="ticket-flow-status ticket-status-context mt-0 flex min-w-0 flex-[0_1_auto] flex-wrap items-center justify-end gap-1.5 text-xs leading-[var(--leading-label)] text-ink-muted max-[760px]:justify-start has-[.ticket-checks[open]]:flex-[1_0_100%] has-[.ticket-checks[open]]:justify-start [&_.ticket-checks]:m-0 [&_.ticket-checks]:min-w-0 [&_.ticket-checks]:text-[inherit] [&_.ticket-checks[open]]:w-full [&_.ticket-checks[open]]:flex-[1_0_100%] [&_.ticket-checks>summary]:inline-flex [&_.ticket-checks>summary]:min-h-[28px] [&_.ticket-checks>summary]:items-center [&_.ticket-checks>summary]:gap-1.5 [&_.ticket-checks>summary]:rounded-pill [&_.ticket-checks>summary]:border [&_.ticket-checks>summary]:border-line-subtle [&_.ticket-checks>summary]:bg-metadata [&_.ticket-checks>summary]:px-2 [&_.ticket-checks>summary]:py-1 [&_.ticket-checks>summary]:text-xs [&_.ticket-checks>summary]:font-medium [&_.ticket-checks>summary]:text-ink [&_.ticket-checks>summary]:transition-[background,border-color] [&_.ticket-checks>summary]:duration-[var(--duration-fast)] [&_.ticket-checks>summary]:ease-standard [&_.ticket-checks>summary:hover]:border-line-default [&_.ticket-checks>summary:hover]:bg-card-hover pointer-coarse:[&_.ticket-checks>summary]:min-h-[44px] pointer-coarse:[&_.ticket-checks>summary]:py-2 [&>.review-thread-count]:inline-flex [&>.review-thread-count]:min-h-[28px] [&>.review-thread-count]:items-center [&>.review-thread-count]:rounded-pill [&>.review-thread-count]:border [&>.review-thread-count]:border-[color-mix(in_srgb,var(--color-warning)_28%,transparent)] [&>.review-thread-count]:bg-warning-soft [&>.review-thread-count]:px-2 [&>.review-thread-count]:py-1 [&>.review-thread-count]:text-xs [&>.review-thread-count]:font-medium [&>.review-thread-count]:leading-[var(--leading-label)] [&>.review-thread-count]:text-warning [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:inline-flex [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:min-h-[28px] [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:items-center [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:whitespace-nowrap [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:rounded-pill [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:border [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:border-line-subtle [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:bg-metadata [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:px-2 [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:py-1 [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:text-xs [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:font-medium [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:leading-[var(--leading-label)] [&>span:not(.ticket-meta-accent,.clarification-status,.review-thread-count)]:text-ink-muted">
                <Show
                  when={
                    props.workspace.change &&
                    (!props.workspace.userID ||
                      hasSuppressedTicketCheckAlert(props.workspace.delivery, checksFlags()))
                  }
                >
                  <TicketChecks
                    details={props.workspace.delivery}
                    agentEvals={agentEvalSummary()}
                    fallback={localizeLabel(props.actions.effectiveStatus(), STATUS_KEYS)}
                    alertsOnly={Boolean(props.workspace.userID)}
                    {...checksFlags()}
                  />
                </Show>
                <Show when={props.workspace.change && (openThreads() ?? 0) > 0}>
                  <ReviewThreadStatus count={openThreads() ?? 0} />
                </Show>
                <Show when={!props.workspace.change && visibleTechnicalBadge()}>
                  {(badge) => (
                    <span
                      class="ticket-meta-accent inline-flex min-h-[28px] items-center whitespace-nowrap rounded-pill border border-line-accent bg-accent px-2 py-1 text-xs font-medium leading-[var(--leading-label)] text-river-deep"
                      role={badge().live ? "status" : undefined}
                    >
                      {localizeLabel(badge().label, TECHNICAL_BADGE_KEYS)}
                    </span>
                  )}
                </Show>
                <Show when={!props.workspace.change && props.draft.proposal()}>
                  <span class="ticket-meta-accent inline-flex min-h-[28px] items-center whitespace-nowrap rounded-pill border border-line-accent bg-accent px-2 py-1 text-xs font-medium leading-[var(--leading-label)] text-river-deep">
                    {t("tickets.reviewProposalPill")}
                  </span>
                </Show>
                <Show when={!props.workspace.change && visibleClarificationStatus()}>
                  {(label) => (
                    <span
                      class="clarification-status inline-flex min-h-[28px] min-w-0 items-center whitespace-normal rounded-pill border border-line-accent bg-accent px-2 py-1 text-xs font-medium leading-[var(--leading-label)] text-river-deep"
                      role="status"
                    >
                      {localizeTicketActionLabel(label())}
                    </span>
                  )}
                </Show>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={actionableProgressBanner()}>
          {(banner) => (
            <p
              class="ticket-progress mt-3 mb-0 min-w-0 rounded-e-sm border-0 border-s-2 border-s-river bg-metadata px-3 py-2 text-sm leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere] data-[actionable=true]:border-s-river-deep data-[actionable=true]:text-ink"
              data-actionable={progressBannerActionable(banner().kind) ? "true" : undefined}
              role="status"
              aria-label={t("tickets.ticketProgressAria")}
            >
              <span id={banner().hasActionReasonId ? "ticket-action-reason" : undefined}>
                {banner().message}
              </span>
            </p>
          )}
        </Show>
        <Show
          when={
            !actionableProgressBanner()?.hasActionReasonId &&
            props.actions.canImplement() &&
            !props.workspace.codingOptionsOpen &&
            props.actions.visibleDisabledReason()
          }
        >
          {(reason) => (
            <p
              class="ticket-progress mt-3 mb-0 min-w-0 rounded-e-sm border-0 border-s-2 border-s-river bg-metadata px-3 py-2 text-sm leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere] data-[actionable=true]:border-s-river-deep data-[actionable=true]:text-ink"
              id="ticket-action-reason"
              data-actionable="true"
            >
              {reason()}
            </p>
          )}
        </Show>
        <Show
          when={
            !props.workspace.current.ticket.trashedAt &&
            props.reviewActions?.revision &&
            (openThreads() ?? 0) > (props.reviewActions.revision.count ?? 0)
          }
        >
          <p class="ticket-progress mt-3 mb-0 min-w-0 rounded-e-sm border-0 border-s-2 border-s-river bg-metadata px-3 py-2 text-sm leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere]">
            {t("tickets.revisionThreadsExcluded")}
          </p>
        </Show>
        <Show when={props.workspace.current.proposal && !props.draft.proposal()}>
          <span
            class="ticket-document-notice m-0 flex items-center gap-2 text-xs text-ink-muted"
            role="status"
          >
            {t("tickets.proposalStaleNotice")}
          </span>
        </Show>
      </div>
      <Switch>
        <Match when={activityNotice().kind === "compute-wait"}>
          <p class="agent-activity-notice m-0 py-1.5 px-0 text-xs text-ink-muted" role="status">
            {t("tickets.computeWaitNotice")}
          </p>
        </Match>
        <Match when={codingPausedMessage()}>
          {(message) => (
            <div class="agent-activity-notice coding-pause-notice" role="status">
              <span>{t("tickets.codingPausedWithCode", { message: message() })}</span>
            </div>
          )}
        </Match>
      </Switch>
      <Show when={props.workspace.current.origin}>
        {(origin) => (
          <button
            type="button"
            class="ticket-related-link m-0 block min-h-0 bg-transparent text-left text-xs text-ink-muted hover:bg-transparent hover:underline"
            onClick={() => props.workspace.onOpenTicket(origin().id)}
          >
            {t("tickets.followUpTo", { title: origin().title })}
          </button>
        )}
      </Show>
      <For each={props.workspace.current.followUps}>
        {(ticket) => (
          <button
            type="button"
            class="ticket-related-link m-0 block min-h-0 bg-transparent text-left text-xs text-ink-muted hover:bg-transparent hover:underline"
            onClick={() => props.workspace.onOpenTicket(ticket.id)}
          >
            {ticket.title}
          </button>
        )}
      </For>
      <Show when={props.documentNotice}>
        <div
          class="ticket-document-notice m-0 flex items-center gap-2 text-xs text-ink-muted [&>button:first-child]:text-left [&>button:first-child:hover]:underline"
          role="status"
        >
          <button
            type="button"
            class="min-h-0 bg-transparent hover:bg-transparent"
            onClick={props.onOpenCurrentHistory}
          >
            {t("tickets.docUpdatedSinceImpl")}
          </button>
          <button
            type="button"
            class="bare-icon"
            aria-label={t("tickets.dismissDocUpdate")}
            title={t("tickets.dismissDocUpdate")}
            onClick={props.onDismissDocumentNotice}
          >
            ×
          </button>
        </div>
      </Show>
      <Show
        when={
          props.workspace.change &&
          props.implementationRevision?.approvedAt &&
          props.actions.canEditSpecification() &&
          props.draft.editing()
        }
      >
        <p class="ticket-document-revision-note m-0 text-xs text-ink-muted">
          {t("tickets.revisionSaveNote")}
        </p>
      </Show>
    </header>
  );
}
