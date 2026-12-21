import { For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { SettingsCardSkeleton } from "../../app/ui/settings-controls";
import type { Ticket } from "./contracts";

export function TrashWorkspace(props: {
  tickets: readonly Ticket[];
  loading?: boolean | undefined;
  error?: string | undefined;
  onRetry?: (() => void) | undefined;
  pending: boolean;
  onOpen(id: string): void;
  onRestore(id: string): void;
  hasMore?: boolean;
  onShowMore?(): void;
}) {
  return (
    <section
      class="trash-workspace flex min-h-0 flex-1 flex-col overflow-auto bg-transparent"
      aria-label={t("common.trash")}
      aria-busy={props.loading ? "true" : "false"}
    >
      <div class="mx-auto w-full max-w-[calc(var(--settings-canvas-max,52rem)+2*var(--space-6))] px-6 py-5 max-[760px]:px-4">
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
                  <div class="trash-ticket-row flex items-center gap-3 py-3 transition-colors hover:bg-row-hover">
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
