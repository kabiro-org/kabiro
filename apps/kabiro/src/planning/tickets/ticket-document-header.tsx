import { For, Match, Show, Switch } from "solid-js";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import type { ReviewActions } from "../../coding/review/panel";
import { DocumentTitle } from "../editor/document-title";
import {
  type BuildLogEntry,
  type BuildStatusView,
  effectiveOpenReviewThreads,
  type TicketRecoveryAction,
  type TicketStatusView,
} from "./ticket-section-state";
import type { TicketWorkspaceActionsController } from "./ticket-workspace-actions";
import type { TicketDraftController } from "./ticket-workspace-draft";
import type { RequirementRevisionView, TicketWorkspaceProps } from "./ticket-workspace-types";

const PROGRESS_BANNER_CLASS =
  "ticket-progress mt-2 mb-0 min-w-0 border-t border-line-subtle pt-2 text-xs leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere] data-[actionable=true]:text-ink";
const META_PILL_CLASS =
  "ticket-meta-accent inline-flex items-center whitespace-nowrap rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 py-0.5 text-[11px] font-medium leading-[1.35] text-ink-muted";
const RELATED_LINK_CLASS =
  "ticket-related-link m-0 block min-h-0 bg-transparent text-left text-xs text-ink-muted hover:bg-transparent hover:underline";
const TODO_ICON_CLASS: Record<string, string> = {
  completed: "text-ink-muted",
  in_progress: "text-ink",
};
const TODO_TEXT_CLASS: Record<string, string> = {
  completed: "text-ink-faint line-through",
  cancelled: "text-ink-faint line-through",
  in_progress: "font-medium text-ink",
};
const RETRY_KINDS = new Set(["retry-promotion", "resume-checks", "retry-review"]);
const LOG_ICON: Record<BuildLogEntry["kind"], "file" | "code" | "agent"> = {
  edit: "file",
  command: "code",
  milestone: "agent",
  tool: "agent",
};

export function TicketBuildStatusCard(props: {
  status: BuildStatusView;
  pending: boolean;
  onStop?: (() => void) | undefined;
}) {
  const todos = () => props.status.todos ?? [];
  const doneCount = () => todos().filter((item) => item.status === "completed").length;

  return (
    <section class="ticket-build-status grid gap-5 py-1" aria-label={t("tickets.buildStatusAria")}>
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3">
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <span
            class="size-1.5 flex-none rounded-full bg-ink animate-[activity-pulse_1.8s_ease-in-out_infinite] motion-reduce:animate-none"
            aria-hidden="true"
          />
          <div class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <p
              class="m-0 min-w-0 text-sm font-medium leading-[1.4] text-ink [overflow-wrap:anywhere]"
              aria-live="polite"
            >
              {t(props.status.activityKey)}
            </p>
            <Show when={props.status.buildActivity}>
              {(activity) => (
                <span
                  class="min-w-0 max-w-full truncate font-mono text-xs leading-[1.35] text-ink-muted"
                  title={activity()}
                >
                  · {activity()}
                </span>
              )}
            </Show>
          </div>
        </div>
        <div class="flex flex-none flex-wrap items-center gap-2">
          <Show when={props.status.editedFilesCount > 0}>
            <span class="font-mono text-xs text-ink-faint tabular-nums">
              {formatPlural(props.status.editedFilesCount, {
                one: "tickets.buildFilesEditedOne",
                other: "tickets.buildFilesEditedOther",
              })}
            </span>
          </Show>
          <Show when={props.status.actionRunUrl}>
            {(url) => (
              <a
                class="inline-flex min-h-7 items-center gap-1 rounded-xs px-2 py-0.5 font-mono text-xs font-medium text-ink-muted no-underline transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
                href={url()}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>{t("common.viewCiLogs")}</span>
                <span aria-hidden="true">↗</span>
              </a>
            )}
          </Show>
          <Show when={props.onStop}>
            {(stop) => (
              <button
                type="button"
                class="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-xs border-0 bg-transparent px-2 font-sans text-xs font-medium text-ink-muted shadow-none transition-colors hover:bg-danger-surface hover:text-danger disabled:opacity-45 [&_svg]:size-3.5"
                disabled={props.pending}
                onClick={() => stop()()}
              >
                <Icon name="stop" />
                <span>{t("tickets.stopImplementation")}</span>
              </button>
            )}
          </Show>
        </div>
      </div>

      <Show when={todos().length > 0}>
        <div class="grid gap-2">
          <span class="font-mono text-[11px] font-medium text-ink-faint tabular-nums">
            {t("tickets.buildPlanProgress", { done: doneCount(), total: todos().length })}
          </span>
          <ul class="m-0 grid list-none gap-1.5 p-0">
            <For each={todos()} keyed={(item) => item.id}>
              {(item) => (
                <li
                  class="flex min-w-0 items-start gap-2 text-sm leading-[1.45]"
                  data-todo-status={item().status}
                >
                  <span
                    class={`mt-1 inline-flex size-3.5 flex-none items-center justify-center [&_svg]:size-3 ${TODO_ICON_CLASS[item().status] ?? "text-ink-faint"}`}
                    aria-hidden="true"
                  >
                    <Switch
                      fallback={
                        <span class="inline-block size-1.5 rounded-full bg-current opacity-55" />
                      }
                    >
                      <Match when={item().status === "completed"}>
                        <Icon name="check" />
                      </Match>
                      <Match when={item().status === "in_progress"}>
                        <span class="inline-block size-1.5 rounded-full bg-ink" />
                      </Match>
                      <Match when={item().status === "cancelled"}>
                        <Icon name="minus-circle" />
                      </Match>
                    </Switch>
                  </span>
                  <span
                    class={`min-w-0 flex-1 [overflow-wrap:anywhere] ${TODO_TEXT_CLASS[item().status] ?? "text-ink-muted"}`}
                  >
                    {item().content}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>

      <Show when={props.status.verificationSummary}>
        {(summary) => (
          <p class="m-0 border-t border-line-subtle pt-3 text-xs leading-[1.5] text-ink-muted [overflow-wrap:anywhere]">
            {summary()}
          </p>
        )}
      </Show>

      <Show when={props.status.logEntries.length > 0}>
        <div class="grid gap-2 border-t border-line-subtle pt-4">
          <span class="font-mono text-[11px] font-medium text-ink-faint">
            {t("tickets.buildLogHeading")}
          </span>
          <ul
            class="m-0 grid list-none divide-y divide-line-subtle/60 p-0"
            aria-label={t("tickets.buildLogAria")}
          >
            <For each={props.status.logEntries} keyed={(entry) => entry.id}>
              {(entry) => (
                <li class="flex min-w-0 items-center gap-2.5 py-1.5 first:pt-0 last:pb-0 text-xs leading-[1.4]">
                  <span
                    class="inline-flex size-3.5 flex-none items-center justify-center text-ink-faint [&_svg]:size-3"
                    aria-hidden="true"
                  >
                    <Icon name={LOG_ICON[entry().kind]} />
                  </span>
                  <span
                    class={`min-w-0 truncate ${entry().kind === "milestone" ? "text-ink-soft" : "font-mono text-xs text-ink"}`}
                    title={entry().detail ? `${entry().detail}/${entry().label}` : entry().label}
                  >
                    {entry().label}
                  </span>
                  <Show when={entry().detail}>
                    {(detail) => (
                      <span class="min-w-0 flex-1 truncate font-mono text-[11px] text-ink-faint">
                        {detail()}
                      </span>
                    )}
                  </Show>
                  <span
                    class={`ms-auto flex-none text-[11px] ${
                      entry().status === "error"
                        ? "text-danger"
                        : entry().status === "running"
                          ? "text-ink"
                          : "text-ink-muted"
                    }`}
                    aria-hidden="true"
                  >
                    {entry().status === "error" ? "!" : entry().status === "running" ? "●" : "✓"}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </div>
      </Show>
    </section>
  );
}

function TicketRecoveryAlert(props: { recovery: TicketRecoveryAction; pending: boolean }) {
  return (
    <div
      class="ticket-recovery-alert mt-3 flex flex-wrap items-center justify-between gap-2.5 border-t border-line-subtle bg-transparent pt-2.5 pb-0.5 text-xs text-ink"
      role="alert"
      data-recovery-kind={props.recovery.kind}
    >
      <div class="flex min-w-0 flex-1 items-start gap-2">
        <span
          class="mt-0.5 inline-flex size-4 flex-none items-center justify-center text-danger [&_svg]:size-3.5"
          aria-hidden="true"
        >
          <Icon name="alert-circle" />
        </span>
        <p class="m-0 min-w-0 leading-[1.45] [overflow-wrap:anywhere]">{props.recovery.message}</p>
      </div>
      <Show
        when={
          (props.recovery.actionLabel && (props.recovery.href || props.recovery.run)) ||
          (props.recovery.secondaryLabel && props.recovery.secondaryRun)
        }
      >
        <div class="flex flex-none flex-wrap items-center gap-1.5">
          <Show when={props.recovery.href && props.recovery.actionLabel}>
            <a
              class="inline-flex min-h-7 items-center gap-1 rounded-xs px-2 py-1 text-xs font-medium text-ink-muted no-underline transition-colors hover:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] hover:text-ink"
              href={props.recovery.href}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span>{props.recovery.actionLabel}</span>
              <span aria-hidden="true">↗</span>
            </a>
          </Show>
          <Show when={!props.recovery.href && props.recovery.run && props.recovery.actionLabel}>
            <Button
              variant="quiet"
              size="xs"
              disabled={props.pending}
              onClick={() => props.recovery.run?.()}
            >
              <Show when={RETRY_KINDS.has(props.recovery.kind)}>
                <Icon name="refresh" />
              </Show>
              <span>{props.recovery.actionLabel}</span>
            </Button>
          </Show>
          <Show when={props.recovery.secondaryRun && props.recovery.secondaryLabel}>
            <Button
              variant="quiet"
              size="xs"
              disabled={props.pending}
              onClick={() => props.recovery.secondaryRun?.()}
            >
              <span>{props.recovery.secondaryLabel}</span>
            </Button>
          </Show>
        </div>
      </Show>
    </div>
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
    Boolean(!props.workspace.change && (props.status.technicalBadge || props.draft.proposal()));

  return (
    <header
      class={`ticket-document-heading grid gap-2 ${props.compact ? "mb-2 border-b border-line-subtle pb-2.5" : "mb-3 border-b border-line-subtle pb-4"}`}
    >
      <div class="ticket-status-row flex min-w-0 flex-col [&>.ticket-document-notice]:mt-2">
        <Show
          when={!props.compact}
          fallback={
            <div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <h1 class="m-0 min-w-0 flex-1 truncate font-sans text-md font-semibold tracking-[-0.015em] text-ink">
                {props.draft.title().trim() || t("tickets.untitledTicket")}
              </h1>
              <Show when={assignedEpic() || activeBlockers().length > 0}>
                <div class="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Show when={assignedEpic()}>
                    {(epic) => (
                      <Button
                        variant="pill"
                        size="xs"
                        class="max-w-[14rem] text-ink-muted"
                        onClick={() => props.workspace.onOpenEpic(epic().id)}
                      >
                        <Icon name="epic" />
                        <span class="truncate">{epic().title}</span>
                      </Button>
                    )}
                  </Show>
                  <For each={activeBlockers()} keyed={(blocker) => blocker.id}>
                    {(blocker) => (
                      <Button
                        variant="pill"
                        size="xs"
                        class="max-w-[14rem] text-ink-muted"
                        onClick={() => props.workspace.dependencies.onOpen(blocker().id)}
                      >
                        <Icon name="link" />
                        <span class="truncate">
                          {t("tickets.propertyBlockedBy", { title: blocker().title })}
                        </span>
                      </Button>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          }
        >
          <div class="ticket-title-row flex w-full min-w-0 items-start">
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
                    <span class="truncate">
                      {t("tickets.propertyEpic", { title: epic().title })}
                    </span>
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
            </div>
          </Show>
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
            <span class="text-ink-faint" aria-hidden="true">
              ↳
            </span>{" "}
            {t("tickets.followUpLabel", { title: ticket().title })}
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
