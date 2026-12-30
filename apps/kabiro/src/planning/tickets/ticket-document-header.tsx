import { createSignal, For, Show } from "solid-js";
import { formatRunReceipt, type RunReceipt } from "#domain/usage";
import { type TicketDetail, useDesktopShell } from "../../app/desktop/desktop-space-state";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { notify } from "../../app/ui/toast";
import type { ReviewActions } from "../../coding/review/panel";
import { rpc } from "../../platform/rpc/client";
import { plainErrorMessage } from "../../shared/command-error";
import { downloadJsonFile } from "../../shared/download-json";
import { DocumentTitle } from "../editor/document-title";
import {
  type BuildStatusView,
  effectiveOpenReviewThreads,
  type TicketBanner,
  type TicketEditLock,
  type TicketRecoveryAction,
  ticketEditLock,
} from "./ticket-section-state";
import type { TicketDraftController } from "./ticket-workspace-draft";

const PROGRESS_BANNER =
  "ticket-progress mt-2 mb-0 min-w-0 border-t border-line-subtle pt-2 text-xs leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere] data-[actionable=true]:text-ink";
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
  canImplement: boolean;
  visibleDisabledReason: string | undefined;
  banner: TicketBanner | undefined;
  recovery: TicketRecoveryAction | undefined;
  specSyncNotice?:
    | {
        readonly sending: boolean;
        readonly onSend: () => void;
        readonly onDismiss: () => void;
      }
    | undefined;
  reviewActions: ReviewActions | undefined;
  openReviewThreads: number | undefined;
  runReceipt?: RunReceipt | null | undefined;
  carriedApprovalActive?: boolean | undefined;
  compact?: boolean | undefined;
  onEditTitle: (value: string) => void;
  onFocusBody: () => void;
  onEditorKeyDown: (event: KeyboardEvent) => void;
  onRecoveryAction: (kind: NonNullable<TicketRecoveryAction["actionKind"]>) => void;
}) {
  const s = useDesktopShell();
  const tk = () => props.current.ticket;
  const editLock = (): TicketEditLock | undefined =>
    ticketEditLock(tk(), {
      changeState: s.presentation.selectedChange()?.state,
      inReview: s.board.lane(tk()) === "review",
    });
  const [exportingProvenance, setExportingProvenance] = createSignal(false);
  const exportTicketProvenance = () => {
    if (exportingProvenance()) return;
    setExportingProvenance(true);
    void rpc
      .exportTicketProvenance(tk().id)
      .then((out) => downloadJsonFile(out.filename, out.record))
      .catch((cause) => {
        notify.error(t("tickets.exportProvenanceFailed"), {
          description:
            cause instanceof Error ? plainErrorMessage(cause.message) : t("common.unexpectedError"),
        });
      })
      .finally(() => setExportingProvenance(false));
  };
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
      <Show when={editLock()}>
        {(lock) => (
          <span
            class="ticket-readonly-badge inline-flex h-6 flex-none items-center gap-1 rounded-pill border border-line-subtle bg-subpane px-2.5 text-[11px] font-medium text-ink-muted whitespace-nowrap [&_svg]:size-3"
            role="status"
          >
            <Icon name="lock" />
            <span>
              {t(
                lock() === "trashed"
                  ? "tickets.readOnlyTrashed"
                  : lock() === "cancelled"
                    ? "tickets.readOnlyCancelled"
                    : lock() === "review"
                      ? "tickets.readOnlyReview"
                      : lock() === "publishing"
                        ? "tickets.readOnlyPublishing"
                        : "tickets.readOnlyDone",
              )}
            </span>
          </span>
        )}
      </Show>
      <Show when={s.presentation.selectedChange()?.state === "delivered"}>
        <Button
          variant="pill"
          size="xs"
          class={pillClass()}
          disabled={exportingProvenance()}
          onClick={exportTicketProvenance}
        >
          <span class="truncate">
            {t(
              exportingProvenance()
                ? "tickets.exportProvenanceBusy"
                : "tickets.exportProvenanceBtn",
            )}
          </span>
        </Button>
      </Show>
    </>
  );

  const notices = () => {
    const threads =
      effectiveOpenReviewThreads(props.openReviewThreads, s.delivery()?.openReviewThreads) ?? 0;
    const out: Array<{ id?: string; text: string; actionable?: boolean; status?: boolean }> = [];
    if (props.banner)
      out.push({
        ...(props.banner.hasActionReasonId ? { id: "ticket-action-reason" } : {}),
        text: props.banner.message,
        actionable: props.banner.actionable,
        status: true,
      });
    else if (props.canImplement && props.visibleDisabledReason)
      out.push({ id: "ticket-action-reason", text: props.visibleDisabledReason, actionable: true });
    if (
      !tk().trashedAt &&
      props.reviewActions?.revision &&
      threads > props.reviewActions.revision.count
    )
      out.push({ text: t("tickets.revisionThreadsExcluded") });
    return out;
  };

  const receiptLabel = () => formatRunReceipt(props.runReceipt);
  const receiptPills = () => (
    <>
      <Show when={props.carriedApprovalActive}>
        <span
          class="inline-flex h-5 flex-none items-center rounded-pill bg-river-soft/70 px-2 text-[11px] font-medium text-river-deep"
          role="status"
        >
          {t("tickets.carriedApprovalActive")}
        </span>
      </Show>
      <Show when={receiptLabel()}>
        {(text) => (
          <span
            class="ticket-run-receipt flex-none font-mono text-[11px] tabular-nums text-ink-faint"
            title={t("tickets.runReceiptTitle")}
          >
            {text()}
          </span>
        )}
      </Show>
    </>
  );

  return (
    <header
      class={`ticket-document-heading grid gap-2 border-b border-line-subtle ${props.compact ? "mb-1 pb-2" : "mb-3 pb-4"}`}
    >
      <div class="ticket-status-row flex min-w-0 flex-col">
        <Show
          when={!props.compact}
          fallback={
            <div class="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div class="flex min-w-0 flex-1 items-center gap-2">
                <h1 class="m-0 min-w-0 truncate font-sans text-md font-semibold text-ink">
                  {props.draft.fields().title.trim() || t("tickets.untitledTicket")}
                </h1>
                <div class="flex min-w-0 flex-wrap items-center gap-1.5 empty:hidden">
                  {relationPills()}
                </div>
              </div>
              <div class="flex flex-none items-center gap-2 empty:hidden">{receiptPills()}</div>
            </div>
          }
        >
          <DocumentTitle
            value={props.draft.fields().title}
            label={t("tickets.ticketTitleLabel")}
            editable={!editLock()}
            placeholder={t("tickets.untitledTicket")}
            class="ticket-inline-title"
            onChange={props.onEditTitle}
            onEnter={props.onFocusBody}
            onKeyDown={props.onEditorKeyDown}
          />
          <div class="ticket-property-pills mt-2 flex min-w-0 flex-wrap items-center justify-between gap-2 empty:hidden">
            <div class="flex min-w-0 flex-wrap items-center gap-1.5 empty:hidden">
              {relationPills()}
            </div>
            <div class="flex flex-none items-center gap-2 empty:hidden">{receiptPills()}</div>
          </div>
        </Show>
        <Show when={props.specSyncNotice}>
          {(notice) => (
            <div
              class="ticket-spec-sync-notice mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line-subtle bg-subpane px-3 py-1.5 text-xs text-ink-muted animate-[board-bar-in_var(--duration-fast)_var(--ease-enter)]"
              role="status"
            >
              <span class="inline-flex min-w-0 items-center gap-1.5 [&_svg]:size-3.5 [&_svg]:flex-none [&_svg]:text-river-deep">
                <Icon name="agent" />
                <span class="truncate">{t("tickets.specUpdatedNotice")}</span>
              </span>
              <div class="inline-flex flex-none items-center gap-1">
                <Button
                  variant="quiet"
                  size="xs"
                  disabled={notice().sending}
                  onClick={() => notice().onSend()}
                >
                  {t(notice().sending ? "tickets.sendingSpecToAgent" : "tickets.sendSpecToAgent")}
                </Button>
                <Button
                  variant="icon"
                  size="xs"
                  class="size-6 min-h-0 text-ink-faint hover:text-ink [&_svg]:size-3"
                  aria-label={t("common.dismiss")}
                  onClick={() => notice().onDismiss()}
                >
                  <Icon name="close" />
                </Button>
              </div>
            </div>
          )}
        </Show>
        <Show when={props.recovery}>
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
