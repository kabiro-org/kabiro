import { For, Show } from "solid-js";
import { type TicketDetail, useDesktopShell } from "../../app/desktop/desktop-space-state";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import type { ReviewActions } from "../../coding/review/panel";
import { DocumentTitle } from "../editor/document-title";
import {
  type BuildStatusView,
  canEditTicketSpecification,
  effectiveOpenReviewThreads,
  type TicketModel,
  type TicketRecoveryAction,
} from "./ticket-section-state";
import type { TicketDraftController } from "./ticket-workspace-draft";

const PROGRESS_BANNER =
  "ticket-progress mt-2 mb-0 min-w-0 border-t border-line-subtle pt-2 text-xs leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere] data-[actionable=true]:text-ink";
const META_PILL =
  "ticket-meta-accent inline-flex items-center whitespace-nowrap rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)] px-2 py-0.5 text-[11px] font-medium text-ink-muted";
const RELATED_LINK =
  "ticket-related-link m-0 block min-h-0 bg-transparent text-left text-xs text-ink-muted hover:underline";

export function TicketBuildStatusCard(props: { status: BuildStatusView }) {
  const todos = () => props.status.todos ?? [];
  return (
    <section class="ticket-build-status grid gap-4 py-1" aria-label={t("tickets.buildStatusAria")}>
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-line-subtle pb-3">
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <span
            class="size-1.5 flex-none rounded-full bg-ink animate-[activity-pulse_1.8s_ease-in-out_infinite]"
            aria-hidden="true"
          />
          <p class="m-0 min-w-0 text-sm font-medium text-ink" aria-live="polite">
            {t(props.status.activityKey)}
          </p>
          <Show when={props.status.buildActivity}>
            {(a) => (
              <span class="min-w-0 truncate font-mono text-xs text-ink-muted" title={a()}>
                · {a()}
              </span>
            )}
          </Show>
        </div>
        <Show when={props.status.actionRunUrl}>
          {(url) => (
            <a
              class="inline-flex min-h-7 items-center gap-1 rounded-xs px-2 py-0.5 font-mono text-xs font-medium text-ink-muted no-underline hover:text-ink"
              href={url()}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("common.viewCiLogs")} ↗
            </a>
          )}
        </Show>
      </div>
      <Show when={todos().length > 0}>
        <div class="grid gap-2">
          <span class="font-mono text-[11px] font-medium text-ink-faint tabular-nums">
            {t("tickets.buildPlanProgress", {
              done: todos().filter((i) => i.status === "completed").length,
              total: todos().length,
            })}
          </span>
          <ul class="m-0 grid list-none gap-1.5 p-0">
            <For each={todos()} keyed={(item) => item.id}>
              {(item) => (
                <li class="flex min-w-0 items-start gap-2 text-sm" data-todo-status={item().status}>
                  <span class="mt-0.5 flex-none text-xs text-ink-muted" aria-hidden="true">
                    {item().status === "completed"
                      ? "✓"
                      : item().status === "in_progress"
                        ? "●"
                        : "○"}
                  </span>
                  <span
                    class={
                      item().status === "completed" || item().status === "cancelled"
                        ? "text-ink-faint line-through"
                        : item().status === "in_progress"
                          ? "font-medium text-ink"
                          : "text-ink-muted"
                    }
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
        {(s) => (
          <p class="m-0 border-t border-line-subtle pt-3 text-xs text-ink-muted [overflow-wrap:anywhere]">
            {s()}
          </p>
        )}
      </Show>
    </section>
  );
}

function TicketRecoveryAlert(props: {
  recovery: TicketRecoveryAction;
  pending: boolean;
  onAction: (kind: NonNullable<TicketRecoveryAction["actionKind"]>) => void;
}) {
  const r = () => props.recovery;
  return (
    <div
      class="ticket-recovery-alert mt-3 flex flex-wrap items-center justify-between gap-2.5 border-t border-line-subtle pt-2.5 text-xs text-ink"
      role="alert"
      data-recovery-kind={r().kind}
    >
      <div class="flex min-w-0 flex-1 items-start gap-2">
        <span
          class="mt-0.5 inline-flex size-4 flex-none items-center justify-center text-danger [&_svg]:size-3.5"
          aria-hidden="true"
        >
          <Icon name="alert-circle" />
        </span>
        <p class="m-0 min-w-0 [overflow-wrap:anywhere]">{r().message}</p>
      </div>
      <div class="flex flex-none flex-wrap items-center gap-1.5 empty:hidden">
        <Show when={r().href && r().actionLabel}>
          <a
            class="inline-flex min-h-7 items-center gap-1 rounded-xs px-2 py-1 text-xs font-medium text-ink-muted no-underline hover:text-ink"
            href={r().href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {r().actionLabel} ↗
          </a>
        </Show>
        <Show when={!r().href && r().actionKind && r().actionLabel}>
          <Button
            variant="quiet"
            size="xs"
            disabled={props.pending}
            onClick={() => {
              const kind = r().actionKind;
              if (kind) props.onAction(kind);
            }}
          >
            <Show when={r().kind === "resume-checks" || r().kind === "retry-review"}>
              <Icon name="refresh" />
            </Show>
            <span>{r().actionLabel}</span>
          </Button>
        </Show>
        <Show when={r().secondaryLabel}>
          <Button
            variant="quiet"
            size="xs"
            disabled={props.pending}
            onClick={() => props.onAction("ide")}
          >
            {r().secondaryLabel}
          </Button>
        </Show>
      </div>
    </div>
  );
}

export function TicketDocumentHeader(props: {
  current: TicketDetail;
  draft: TicketDraftController;
  model: TicketModel;
  reviewActions: ReviewActions | undefined;
  openReviewThreads: number | undefined;
  compact?: boolean | undefined;
  onEditTitle: (value: string) => void;
  onFocusBody: () => void;
  onEditorKeyDown: (event: KeyboardEvent) => void;
  onRecoveryAction: (kind: NonNullable<TicketRecoveryAction["actionKind"]>) => void;
}) {
  const s = useDesktopShell();
  const tk = () => props.current.ticket;
  const change = () => s.presentation.selectedChange();
  const pillClass = () => `${props.compact ? "max-w-[14rem]" : "max-w-full"} text-ink-muted`;
  const relationPills = () => (
    <>
      <Show when={s.board.epicList().find((e) => e.id === tk().epicId)}>
        {(epic) => (
          <Button
            variant="pill"
            size="xs"
            class={pillClass()}
            onClick={() => {
              s.planning.setSelectedEpicID(epic().id);
              s.nav.openBoard();
            }}
          >
            <Icon name="epic" />
            <span class="truncate">
              {props.compact ? epic().title : t("tickets.propertyEpic", { title: epic().title })}
            </span>
          </Button>
        )}
      </Show>
      <For each={s.board.prerequisitesFor(tk().id).filter((i) => !i.delivered)} keyed={(b) => b.id}>
        {(b) => (
          <Button
            variant="pill"
            size="xs"
            class={pillClass()}
            onClick={() => s.nav.selectTicket(b().id)}
          >
            <Icon name="link" />
            <span class="truncate">{t("tickets.propertyBlockedBy", { title: b().title })}</span>
          </Button>
        )}
      </For>
    </>
  );

  const notices = () => {
    const { status, canImplement, visibleDisabledReason } = props.model;
    const threads =
      effectiveOpenReviewThreads(props.openReviewThreads, s.delivery()?.openReviewThreads) ?? 0;
    const out: Array<{ id?: string; text: string; actionable?: boolean; status?: boolean }> = [];
    if (status.banner)
      out.push({
        ...(status.banner.hasActionReasonId ? { id: "ticket-action-reason" } : {}),
        text: status.banner.message,
        actionable: status.banner.actionable,
        status: true,
      });
    else if (canImplement && visibleDisabledReason)
      out.push({ id: "ticket-action-reason", text: visibleDisabledReason, actionable: true });
    if (
      !tk().trashedAt &&
      props.reviewActions?.revision &&
      threads > props.reviewActions.revision.count
    )
      out.push({ text: t("tickets.revisionThreadsExcluded") });
    return out;
  };

  return (
    <header
      class={`ticket-document-heading grid gap-2 border-b border-line-subtle ${props.compact ? "mb-2 pb-2.5" : "mb-3 pb-4"}`}
    >
      <div class="ticket-status-row flex min-w-0 flex-col">
        <Show
          when={!props.compact}
          fallback={
            <div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <h1 class="m-0 min-w-0 flex-1 truncate font-sans text-md font-semibold text-ink">
                {props.draft.fields().title.trim() || t("tickets.untitledTicket")}
              </h1>
              <div class="flex min-w-0 flex-wrap items-center gap-1.5 empty:hidden">
                {relationPills()}
              </div>
            </div>
          }
        >
          <DocumentTitle
            value={props.draft.fields().title}
            label={t("tickets.ticketTitleLabel")}
            editable={canEditTicketSpecification(tk())}
            placeholder={t("tickets.untitledTicket")}
            class="ticket-inline-title"
            onChange={props.onEditTitle}
            onEnter={props.onFocusBody}
            onKeyDown={props.onEditorKeyDown}
          />
          <div class="ticket-property-pills mt-2 flex min-w-0 flex-wrap items-center gap-1.5 empty:hidden">
            {relationPills()}
            <Show when={!change() && props.model.status.technicalBadge}>
              {(b) => (
                <span class={META_PILL} role={b().live ? "status" : undefined}>
                  {t(b().labelKey)}
                </span>
              )}
            </Show>
          </div>
        </Show>
        <Show when={props.model.status.recovery}>
          {(r) => (
            <TicketRecoveryAlert
              recovery={r()}
              pending={s.pending()}
              onAction={props.onRecoveryAction}
            />
          )}
        </Show>
        <For each={notices()} keyed={(n) => n.id ?? n.text}>
          {(n) => (
            <p
              class={PROGRESS_BANNER}
              id={n().id}
              data-actionable={n().actionable ? "true" : undefined}
              role="status"
              aria-label={n().status ? t("tickets.ticketProgressAria") : undefined}
            >
              {n().text}
            </p>
          )}
        </For>
      </div>
      <Show when={props.current.origin}>
        {(origin) => (
          <button
            type="button"
            class={RELATED_LINK}
            onClick={() => s.nav.selectTicket(origin().id)}
          >
            {t("tickets.followUpTo", { title: origin().title })}
          </button>
        )}
      </Show>
      <For each={props.current.followUps} keyed={(item) => item.id}>
        {(item) => (
          <button type="button" class={RELATED_LINK} onClick={() => s.nav.selectTicket(item().id)}>
            ↳ {t("tickets.followUpLabel", { title: item().title })}
          </button>
        )}
      </For>
    </header>
  );
}
