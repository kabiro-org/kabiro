import { For, Match, Show, Switch } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import type { BuildStatusView, TicketRecoveryAction } from "./ticket-section-state";

export function TicketBuildStatusCard(props: {
  status: BuildStatusView;
  pending: boolean;
  onStop: () => void;
}) {
  const hasLayer2 = () => Boolean(props.status.todos?.length || props.status.verificationSummary);

  return (
    <section
      class="ticket-build-status mt-3 grid gap-2.5 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-card)_84%,transparent)] px-3.5 py-3 shadow-xs backdrop-blur-sm"
      aria-label={t("tickets.buildStatusAria")}
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 flex-1 items-start gap-2">
          <span
            class="mt-1 size-2 flex-none rounded-full bg-river-deep [box-shadow:0_0_0_2px_var(--color-river-soft)] animate-[activity-pulse_1.8s_ease-in-out_infinite] motion-reduce:animate-none"
            aria-hidden="true"
          />
          <div class="grid min-w-0 flex-1 gap-0.5">
            <p
              class="m-0 min-w-0 text-xs font-medium leading-[1.4] text-ink [overflow-wrap:anywhere]"
              aria-live="polite"
            >
              {t(props.status.activityKey)}
            </p>
            <Show when={props.status.buildActivity}>
              {(activity) => (
                <p
                  class="m-0 truncate font-mono text-[11px] leading-[1.35] text-ink-muted"
                  title={activity()}
                >
                  {activity()}
                </p>
              )}
            </Show>
          </div>
        </div>
        <Button variant="danger" size="xs" disabled={props.pending} onClick={props.onStop}>
          <Icon name="stop" />
          <span>{t("tickets.stopImplementation")}</span>
        </Button>
      </div>

      <ol class="m-0 grid list-none grid-cols-2 gap-2 p-0 min-[420px]:grid-cols-4">
        <For each={props.status.phases} keyed={(phase) => phase.id}>
          {(phase) => (
            <li
              class="grid min-w-0 gap-1"
              data-phase={phase().id}
              data-state={phase().state}
              aria-current={phase().state === "active" ? "step" : undefined}
            >
              <span
                class={`h-1 w-full rounded-pill transition-[background-color,opacity] duration-[var(--duration-fast)] ease-standard ${
                  phase().state === "done" || phase().state === "active"
                    ? "bg-river-deep"
                    : "bg-line-subtle"
                }`}
                aria-hidden="true"
              />
              <span
                class={`inline-flex min-w-0 items-center gap-1 text-xs leading-[var(--leading-label)] ${
                  phase().state === "active"
                    ? "font-semibold text-river-deep"
                    : phase().state === "done"
                      ? "font-medium text-ink-muted"
                      : "font-normal text-ink-faint"
                }`}
              >
                <Switch>
                  <Match when={phase().state === "done"}>
                    <span
                      class="inline-flex size-3.5 flex-none items-center justify-center text-river-deep [&_svg]:size-3"
                      aria-hidden="true"
                    >
                      <Icon name="check" />
                    </span>
                  </Match>
                  <Match when={phase().state === "active"}>
                    <span
                      class="inline-block size-1.5 flex-none rounded-full bg-river-deep"
                      aria-hidden="true"
                    />
                  </Match>
                  <Match when={phase().state === "upcoming"}>
                    <span
                      class="inline-block size-1.5 flex-none rounded-full bg-line-strong"
                      aria-hidden="true"
                    />
                  </Match>
                </Switch>
                <span class="truncate">{t(phase().labelKey)}</span>
              </span>
            </li>
          )}
        </For>
      </ol>

      <Show when={hasLayer2()}>
        <div class="grid gap-1.5 border-t border-line-subtle pt-2">
          <Show when={props.status.todos?.length ? props.status.todos : undefined}>
            {(todos) => {
              const doneCount = () => todos().filter((item) => item.status === "completed").length;
              return (
                <div class="grid gap-1">
                  <span class="text-xs font-medium text-ink-muted">
                    {t("tickets.buildPlanProgress", {
                      done: doneCount(),
                      total: todos().length,
                    })}
                  </span>
                  <ul class="m-0 grid list-none gap-1 p-0">
                    <For each={todos()} keyed={(item) => item.id}>
                      {(item) => (
                        <li
                          class="flex min-w-0 items-start gap-1.5 text-xs leading-[1.4]"
                          data-todo-status={item().status}
                        >
                          <span
                            class={`mt-0.5 inline-flex size-3.5 flex-none items-center justify-center [&_svg]:size-3 ${
                              item().status === "completed"
                                ? "text-success"
                                : item().status === "in_progress"
                                  ? "text-river-deep"
                                  : "text-ink-faint"
                            }`}
                            aria-hidden="true"
                          >
                            <Switch
                              fallback={
                                <span class="inline-block size-1.5 rounded-full bg-current" />
                              }
                            >
                              <Match when={item().status === "completed"}>
                                <Icon name="check" />
                              </Match>
                              <Match when={item().status === "in_progress"}>
                                <span class="inline-block size-1.5 rounded-full bg-river-deep [box-shadow:0_0_0_2px_var(--color-river-soft)]" />
                              </Match>
                              <Match when={item().status === "cancelled"}>
                                <Icon name="minus-circle" />
                              </Match>
                            </Switch>
                          </span>
                          <span
                            class={`min-w-0 flex-1 [overflow-wrap:anywhere] ${
                              item().status === "completed"
                                ? "text-ink-faint line-through"
                                : item().status === "in_progress"
                                  ? "font-medium text-ink"
                                  : item().status === "cancelled"
                                    ? "text-ink-faint line-through"
                                    : "text-ink-muted"
                            }`}
                          >
                            {item().content}
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
              );
            }}
          </Show>
          <Show when={props.status.verificationSummary}>
            {(summary) => (
              <p class="m-0 text-xs leading-[1.45] text-ink-muted [overflow-wrap:anywhere]">
                {summary()}
              </p>
            )}
          </Show>
        </div>
      </Show>
    </section>
  );
}

export function TicketRecoveryAlert(props: { recovery: TicketRecoveryAction; pending: boolean }) {
  const isRetryAction = () =>
    props.recovery.kind === "retry-promotion" ||
    props.recovery.kind === "resume-checks" ||
    props.recovery.kind === "retry-review";

  return (
    <div
      class="ticket-recovery-alert mt-3 flex flex-wrap items-center justify-between gap-2.5 rounded-sm border border-line-danger/50 bg-danger-surface/60 px-3 py-2 text-xs text-ink"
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
              class="quiet-button inline-flex min-h-7 items-center gap-1 rounded-xs border border-line-subtle bg-card px-2 py-1 text-xs font-medium text-ink no-underline hover:border-line-strong hover:bg-chrome-hover"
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
              <Show when={isRetryAction()}>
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
