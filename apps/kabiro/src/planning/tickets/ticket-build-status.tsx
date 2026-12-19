import { createSignal, createUniqueId, For, Match, Show, Switch } from "solid-js";
import { formatPlural, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import type { BuildLogEntry, BuildStatusView, TicketRecoveryAction } from "./ticket-section-state";

const TODO_ICON_CLASS: Record<string, string> = {
  completed: "text-success",
  in_progress: "text-river-deep",
};
const TODO_TEXT_CLASS: Record<string, string> = {
  completed: "text-ink-faint line-through",
  cancelled: "text-ink-faint line-through",
  in_progress: "font-medium text-ink",
};
const RETRY_KINDS = new Set(["retry-promotion", "resume-checks", "retry-review"]);

function logEntryIcon(kind: BuildLogEntry["kind"]) {
  if (kind === "edit") return "file" as const;
  if (kind === "command") return "code" as const;
  return "agent" as const;
}

export function TicketBuildStatusCard(props: {
  status: BuildStatusView;
  chatSplitOpen?: boolean | undefined;
  pending: boolean;
  onStop: () => void;
}) {
  const logPanelID = createUniqueId();
  const [logOpen, setLogOpen] = createSignal(false);
  const [todosExpanded, setTodosExpanded] = createSignal(false);

  const todos = () => props.status.todos ?? [];
  const doneCount = () => todos().filter((item) => item.status === "completed").length;
  const activeTodo = () =>
    todos().find((item) => item.status === "in_progress") ??
    todos().find((item) => item.status === "pending");
  const compactTodos = () => Boolean(props.chatSplitOpen && todos().length > 3 && !todosExpanded());
  const visibleTodos = () => {
    if (!compactTodos()) return todos();
    const active = activeTodo();
    return active ? [active] : todos().slice(-1);
  };
  const hasLog = () => props.status.logEntries.length > 0;

  return (
    <section
      class="ticket-build-status mt-3 grid gap-2 rounded-sm border border-line-subtle bg-[color-mix(in_srgb,var(--material-panel)_72%,transparent)] px-3 py-2.5"
      aria-label={t("tickets.buildStatusAria")}
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <span
            class="size-2 flex-none rounded-full bg-river-deep [box-shadow:0_0_0_2px_var(--color-river-soft)] animate-[activity-pulse_1.8s_ease-in-out_infinite] motion-reduce:animate-none"
            aria-hidden="true"
          />
          <div class="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <p
              class="m-0 min-w-0 text-xs font-medium leading-[1.4] text-ink [overflow-wrap:anywhere]"
              aria-live="polite"
            >
              {t(props.status.activityKey)}
            </p>
            <Show when={props.status.buildActivity}>
              {(activity) => (
                <span
                  class="min-w-0 max-w-full truncate font-mono text-[11px] leading-[1.35] text-ink-muted"
                  title={activity()}
                >
                  · {activity()}
                </span>
              )}
            </Show>
          </div>
        </div>
        <div class="flex flex-none flex-wrap items-center gap-1.5">
          <Show when={props.status.editedFilesCount > 0}>
            <span class="inline-flex items-center rounded-pill bg-metadata px-2 py-0.5 font-mono text-[11px] leading-[1.3] text-ink-muted tabular-nums">
              {formatPlural(props.status.editedFilesCount, {
                one: "tickets.buildFilesEditedOne",
                other: "tickets.buildFilesEditedOther",
              })}
            </span>
          </Show>
          <Show when={props.status.actionRunUrl}>
            {(url) => (
              <a
                class="inline-flex min-h-6 items-center gap-1 rounded-xs px-1.5 py-0.5 font-mono text-[11px] font-medium text-ink-muted no-underline hover:bg-accent hover:text-river-deep"
                href={url()}
                target="_blank"
                rel="noopener noreferrer"
              >
                <span>{t("common.viewCiLogs")}</span>
                <span aria-hidden="true">↗</span>
              </a>
            )}
          </Show>
          <Show when={hasLog()}>
            <button
              type="button"
              class="group/log inline-flex h-6 cursor-pointer items-center gap-1 rounded-xs border border-line-subtle bg-card/70 px-2 font-sans text-[11px] font-medium text-ink-muted transition-colors hover:border-line-default hover:text-ink"
              aria-expanded={logOpen() ? "true" : "false"}
              aria-controls={logPanelID}
              data-open={logOpen() ? "" : undefined}
              onClick={() => setLogOpen((open) => !open)}
            >
              <span>{t("tickets.buildLogToggle")}</span>
              <span
                class="inline-flex size-3 items-center justify-center transition-transform duration-[var(--duration-fast)] group-data-[open]/log:rotate-180 [&>svg]:size-3"
                aria-hidden="true"
              >
                <Icon name="chevron" />
              </span>
            </button>
          </Show>
          <Button
            variant="quiet"
            size="xs"
            class="text-ink-muted hover:border-line-danger hover:bg-danger-surface hover:text-danger"
            disabled={props.pending}
            onClick={props.onStop}
          >
            <Icon name="stop" />
            <span>{t("tickets.stopImplementation")}</span>
          </Button>
        </div>
      </div>

      <Show when={todos().length > 0 || props.status.verificationSummary}>
        <div class="grid gap-1.5 border-t border-line-subtle/80 pt-2">
          <Show when={todos().length > 0}>
            <div class="grid gap-1">
              <div class="flex items-center justify-between gap-2">
                <span class="font-mono text-[11px] font-medium text-ink-muted tabular-nums">
                  {t("tickets.buildPlanProgress", { done: doneCount(), total: todos().length })}
                </span>
                <Show when={props.chatSplitOpen && todos().length > 3}>
                  <button
                    type="button"
                    class="cursor-pointer border-0 bg-transparent p-0 font-sans text-[11px] font-medium text-ink-muted hover:text-ink"
                    aria-expanded={todosExpanded() ? "true" : "false"}
                    onClick={() => setTodosExpanded((open) => !open)}
                  >
                    {t(todosExpanded() ? "tickets.buildPlanCollapse" : "tickets.buildPlanShowAll")}
                  </button>
                </Show>
              </div>
              <ul class="m-0 grid list-none gap-1 p-0">
                <For each={visibleTodos()} keyed={(item) => item.id}>
                  {(item) => (
                    <li
                      class="flex min-w-0 items-start gap-1.5 text-xs leading-[1.4]"
                      data-todo-status={item().status}
                    >
                      <span
                        class={`mt-0.5 inline-flex size-3.5 flex-none items-center justify-center [&_svg]:size-3 ${TODO_ICON_CLASS[item().status] ?? "text-ink-faint"}`}
                        aria-hidden="true"
                      >
                        <Switch
                          fallback={<span class="inline-block size-1.5 rounded-full bg-current" />}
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
              <p class="m-0 text-xs leading-[1.45] text-ink-muted [overflow-wrap:anywhere]">
                {summary()}
              </p>
            )}
          </Show>
        </div>
      </Show>

      <Show when={hasLog() && logOpen()}>
        <div id={logPanelID} class="border-t border-line-subtle/80 pt-2">
          <ul class="m-0 grid list-none gap-1 p-0" aria-label={t("tickets.buildLogAria")}>
            <For each={props.status.logEntries} keyed={(entry) => entry.id}>
              {(entry) => (
                <li class="flex min-w-0 items-center gap-2 text-xs leading-[1.35]">
                  <span
                    class="inline-flex size-3.5 flex-none items-center justify-center text-ink-faint [&_svg]:size-3"
                    aria-hidden="true"
                  >
                    <Icon name={logEntryIcon(entry().kind)} />
                  </span>
                  <span
                    class={`min-w-0 truncate ${entry().kind === "milestone" ? "text-ink-soft" : "font-mono text-[11px] text-ink"}`}
                    title={entry().detail ? `${entry().detail}/${entry().label}` : entry().label}
                  >
                    {entry().label}
                  </span>
                  <Show when={entry().detail}>
                    {(detail) => (
                      <span class="min-w-0 flex-1 truncate font-mono text-[10.5px] text-ink-faint">
                        {detail()}
                      </span>
                    )}
                  </Show>
                  <span
                    class={`ms-auto flex-none text-[11px] ${
                      entry().status === "error"
                        ? "text-danger"
                        : entry().status === "running"
                          ? "text-river-deep"
                          : "text-success"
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

export function TicketRecoveryAlert(props: { recovery: TicketRecoveryAction; pending: boolean }) {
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
