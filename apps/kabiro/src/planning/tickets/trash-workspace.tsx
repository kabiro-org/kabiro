import { For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Icon } from "../../app/ui/icon";
import { SettingsCardSkeleton } from "../../app/ui/settings-controls";
import type { Ticket } from "./contracts";

export function TrashWorkspace(props: {
  tickets: readonly Ticket[];
  embedded?: boolean | undefined;
  completedCount?: number | undefined;
  loading?: boolean | undefined;
  error?: string | undefined;
  onRetry?: (() => void) | undefined;
  pending: boolean;
  onOpen(id: string): void;
  onRestore(id: string): void;
  onOpenCompleted?: (() => void) | undefined;
  onReturnToBoard?: (() => void) | undefined;
  hasMore?: boolean;
  onShowMore?(): void;
}) {
  return (
    <section
      class={
        props.embedded
          ? "trash-workspace grid w-full gap-1 bg-transparent"
          : "trash-workspace flex min-h-0 flex-1 flex-col overflow-auto bg-transparent"
      }
      aria-label={t("common.trash")}
      aria-busy={props.loading ? "true" : "false"}
    >
      <div
        class={
          props.embedded
            ? "w-full px-2 py-1"
            : "mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--space-6))] px-6 py-5 max-[760px]:px-4"
        }
      >
        <Show when={!props.embedded && (props.onOpenCompleted || props.onReturnToBoard)}>
          <div class="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle pb-3">
            <Show when={props.onReturnToBoard}>
              {(go) => (
                <button
                  type="button"
                  class="inline-flex h-7 min-h-0 cursor-pointer items-center gap-1 rounded-xs border-0 bg-transparent px-1.5 text-xs font-medium text-ink-muted transition-colors hover:bg-row-hover hover:text-ink [&_svg]:size-3.5"
                  onClick={() => go()()}
                >
                  <Icon name="chevron-left" />
                  <span>{t("desktop.returnToActiveWork")}</span>
                </button>
              )}
            </Show>
            <nav
              class="inline-flex items-center gap-1 rounded-pill border border-line-subtle bg-subpane p-0.5"
              aria-label={t("tickets.boardArchiveAria")}
            >
              <Show when={props.onOpenCompleted}>
                {(openCompleted) => (
                  <button
                    type="button"
                    class="inline-flex h-6 min-h-0 cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-transparent px-2.5 text-xs font-medium text-ink-muted transition-colors hover:text-ink [&_svg]:size-3"
                    onClick={() => openCompleted()()}
                  >
                    <Icon name="check" />
                    <span>{t("tickets.boardArchive")}</span>
                    <Show when={props.completedCount !== undefined}>
                      <span class="font-mono text-[11px] tabular-nums text-ink-faint">
                        {props.completedCount}
                      </span>
                    </Show>
                  </button>
                )}
              </Show>
              <button
                type="button"
                aria-current="page"
                class="inline-flex h-6 min-h-0 cursor-pointer items-center gap-1.5 rounded-pill border-0 bg-segment-active px-2.5 text-xs font-medium text-ink shadow-segment-active [&_svg]:size-3"
              >
                <Icon name="trash" />
                <span>{t("common.trash")}</span>
              </button>
            </nav>
          </div>
        </Show>
        <h2 class="sr-only">{t("common.trash")}</h2>
        <p class="m-0 mb-4 text-xs text-ink-muted">{t("common.trashSubtitle")}</p>
        <Show when={props.error}>
          {(err) => (
            <div class="mb-4 flex flex-wrap items-center gap-3" role="alert">
              <p class="m-0 text-sm text-danger">{err()}</p>
              <Show when={props.onRetry}>
                {(retry) => (
                  <Button
                    variant="quiet"
                    size="sm"
                    class="h-7 min-h-7 px-2.5 py-0 text-xs"
                    onClick={() => retry()()}
                  >
                    {t("common.retry")}
                  </Button>
                )}
              </Show>
            </div>
          )}
        </Show>
        <Show
          when={!props.loading || props.tickets.length > 0}
          fallback={<SettingsCardSkeleton rows={3} label={t("common.loading")} />}
        >
          <Show
            when={props.tickets.length}
            fallback={
              <Show when={!props.error}>
                <p class="m-0 text-sm text-ink-muted">{t("common.trashEmpty")}</p>
              </Show>
            }
          >
            <div class="divide-y divide-line-subtle border-t border-line-subtle">
              <For each={props.tickets} keyed={(ticket) => ticket.id}>
                {(ticket) => (
                  <div class="trash-ticket-row flex items-center gap-3 px-2 py-3 transition-colors hover:bg-row-hover">
                    <button
                      type="button"
                      class="trash-ticket-title min-w-0 flex-1 bg-transparent text-left text-sm text-ink hover:bg-transparent hover:underline"
                      onClick={() => props.onOpen(ticket().id)}
                    >
                      {ticket().title}
                    </button>
                    <Button
                      variant="quiet"
                      size="sm"
                      class="h-7 min-h-7 px-2.5 py-0 text-xs"
                      disabled={props.pending}
                      onClick={() => props.onRestore(ticket().id)}
                    >
                      {t("common.restore")}
                    </Button>
                  </div>
                )}
              </For>
            </div>
            <Show when={props.hasMore && props.onShowMore}>
              <Button
                variant="quiet"
                size="md"
                class="trash-show-more mt-4"
                onClick={() => props.onShowMore?.()}
              >
                {t("common.trashShowMore")}
              </Button>
            </Show>
          </Show>
        </Show>
      </div>
    </section>
  );
}
