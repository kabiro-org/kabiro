import { createMemo, For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { localizeTicketActionLabel, type TicketHeaderAction } from "../../app/ui/ticket-action-bar";
import { useAttachmentPending } from "../../app/ui/workspace-actions";
import type { ReviewActions } from "../../coding/review/panel";
import { DocumentTitle } from "../editor/markdown-editor";
import { TicketRecoveryAlert } from "./ticket-build-status";
import { effectiveOpenReviewThreads, type TicketStatusView } from "./ticket-section-state";
import type { TicketWorkspaceActionsController } from "./ticket-workspace-actions";
import type { TicketDraftController } from "./ticket-workspace-draft";
import type { RequirementRevisionView, TicketWorkspaceProps } from "./ticket-workspace-types";

const PROGRESS_BANNER_CLASS =
  "ticket-progress mt-2.5 mb-0 min-w-0 border-0 border-s border-s-line-strong ps-3 py-1 text-xs leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere] data-[actionable=true]:border-s-ink data-[actionable=true]:text-ink";
const META_PILL_CLASS =
  "ticket-meta-accent inline-flex items-center whitespace-nowrap rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 py-0.5 text-[11px] font-medium leading-[1.35] text-ink-muted";
const RELATED_LINK_CLASS =
  "ticket-related-link m-0 block min-h-0 bg-transparent text-left text-xs text-ink-muted hover:bg-transparent hover:underline";

function DocumentLifecycleActions(props: { actions: readonly TicketHeaderAction[] }) {
  const uploading = useAttachmentPending();
  const ordered = createMemo(() => {
    const primary = props.actions.find((a) => a.primary);
    const rest = props.actions.filter((a) => a.id !== primary?.id);
    return [...rest, ...(primary ? [primary] : [])];
  });
  return (
    <Show when={props.actions.length > 0}>
      <div class="ticket-document-actions flex flex-none flex-wrap items-center gap-1.5 pt-0.5">
        <For each={ordered()} keyed={(a) => a.id}>
          {(action) => (
            <Button
              variant={action().primary ? "primary" : action().danger ? "danger" : "ghost"}
              size="sm"
              class={`ticket-header-action whitespace-nowrap${
                action().primary || action().danger ? "" : " rounded-pill"
              }`}
              data-primary={action().primary ? "true" : undefined}
              data-danger={action().danger ? "true" : undefined}
              disabled={action().disabled || uploading()}
              title={uploading() ? t("tickets.waitFilePreparation") : action().title}
              aria-describedby={action().describedBy}
              onClick={() => action().run()}
            >
              {localizeTicketActionLabel(action().label)}
            </Button>
          )}
        </For>
      </div>
    </Show>
  );
}

export function TicketDocumentHeader(props: {
  workspace: TicketWorkspaceProps;
  draft: TicketDraftController;
  actions: TicketWorkspaceActionsController;
  status: TicketStatusView;
  reviewActions: ReviewActions | undefined;
  openReviewThreads: number | undefined;
  compact?: boolean | undefined;
  documentNotice: boolean;
  implementationRevision: RequirementRevisionView | undefined;
  onEditTitle: (value: string) => void;
  onFocusBody: () => void;
  onEditorKeyDown: (event: KeyboardEvent) => void;
  onOpenCurrentHistory: () => void;
  onDismissDocumentNotice: () => void;
}) {
  const openThreads = () =>
    effectiveOpenReviewThreads(
      props.openReviewThreads,
      props.workspace.delivery?.openReviewThreads,
    );
  const assignedEpic = () =>
    props.workspace.epics.find((e) => e.id === props.workspace.current.ticket.epicId);
  const activeBlockers = () =>
    props.workspace.dependencies.prerequisites.filter((item) => !item.delivered);
  const hasInlinePills = () =>
    Boolean(
      !props.workspace.change &&
        (props.status.technicalBadge || props.draft.proposal() || props.status.clarificationStatus),
    );

  return (
    <header
      class={`ticket-document-heading grid gap-2 ${
        props.compact ? "mb-3 pb-1" : "mb-3 border-b border-line-subtle pb-4"
      }`}
    >
      <div class="ticket-status-row flex min-w-0 flex-col [&>.ticket-document-notice]:mt-2">
        <div class="ticket-title-row flex w-full min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div class="min-w-0 flex-1">
            <DocumentTitle
              value={props.draft.title()}
              label={t("tickets.ticketTitleLabel")}
              editable={props.actions.canEditSpecification()}
              placeholder={t("tickets.untitledTicket")}
              class="ticket-inline-title"
              onChange={props.onEditTitle}
              onEnter={props.onFocusBody}
              onKeyDown={props.onEditorKeyDown}
            />
          </div>
          <DocumentLifecycleActions actions={props.actions.documentActions()} />
        </div>

        <Show when={assignedEpic() || activeBlockers().length > 0 || hasInlinePills()}>
          <div class="ticket-property-pills mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
            <Show when={assignedEpic()}>
              {(epic) => (
                <Button
                  variant="pill"
                  size="xs"
                  class="max-w-full text-ink-muted"
                  onClick={() => props.workspace.onOpenEpic(epic().id)}
                >
                  <Icon name="epic" />
                  <span class="truncate">{t("tickets.propertyEpic", { title: epic().title })}</span>
                </Button>
              )}
            </Show>
            <For each={activeBlockers()} keyed={(blocker) => blocker.id}>
              {(blocker) => (
                <Button
                  variant="pill"
                  size="xs"
                  class="max-w-full text-ink-muted"
                  onClick={() => props.workspace.dependencies.onOpen(blocker().id)}
                >
                  <Icon name="link" />
                  <span class="truncate">
                    {t("tickets.propertyBlockedBy", { title: blocker().title })}
                  </span>
                </Button>
              )}
            </For>
            <Show when={props.status.technicalBadge}>
              {(badge) => (
                <span class={META_PILL_CLASS} role={badge().live ? "status" : undefined}>
                  {t(badge().labelKey)}
                </span>
              )}
            </Show>
            <Show when={props.draft.proposal()}>
              <span class={META_PILL_CLASS}>{t("tickets.reviewProposalPill")}</span>
            </Show>
            <Show when={props.status.clarificationStatus}>
              {(label) => (
                <span class={`clarification-status ${META_PILL_CLASS}`} role="status">
                  {localizeTicketActionLabel(label())}
                </span>
              )}
            </Show>
          </div>
        </Show>

        <Show when={props.status.recovery}>
          {(recovery) => (
            <TicketRecoveryAlert recovery={recovery()} pending={props.workspace.pending} />
          )}
        </Show>
        <Show when={props.status.banner}>
          {(banner) => (
            <p
              class={PROGRESS_BANNER_CLASS}
              data-actionable={banner().actionable ? "true" : undefined}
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
            !props.status.banner?.hasActionReasonId &&
            props.actions.canImplement() &&
            props.actions.visibleDisabledReason()
          }
        >
          {(reason) => (
            <p class={PROGRESS_BANNER_CLASS} id="ticket-action-reason" data-actionable="true">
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
          <p class={PROGRESS_BANNER_CLASS}>{t("tickets.revisionThreadsExcluded")}</p>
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
      <Show when={props.workspace.computeWait && !props.status.buildStatus}>
        <p class="agent-activity-notice m-0 py-1.5 px-0 text-xs text-ink-muted" role="status">
          {t("tickets.buildActivityComputeWait")}
        </p>
      </Show>
      <Show when={props.workspace.current.origin}>
        {(origin) => (
          <button
            type="button"
            class={RELATED_LINK_CLASS}
            onClick={() => props.workspace.onOpenTicket(origin().id)}
          >
            {t("tickets.followUpTo", { title: origin().title })}
          </button>
        )}
      </Show>
      <For each={props.workspace.current.followUps} keyed={(ticket) => ticket.id}>
        {(ticket) => (
          <button
            type="button"
            class={RELATED_LINK_CLASS}
            onClick={() => props.workspace.onOpenTicket(ticket().id)}
          >
            {ticket().title}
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
            onClick={() => props.onOpenCurrentHistory()}
          >
            {t("tickets.docUpdatedSinceImpl")}
          </button>
          <button
            type="button"
            class="bare-icon"
            aria-label={t("tickets.dismissDocUpdate")}
            title={t("tickets.dismissDocUpdate")}
            onClick={() => props.onDismissDocumentNotice()}
          >
            <Icon name="close" />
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
