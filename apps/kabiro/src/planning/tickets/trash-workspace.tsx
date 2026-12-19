import { For, Show } from "solid-js";
import { t } from "../../app/i18n/client";
import type { Ticket } from "../../coding/change/contracts";

export function TrashWorkspace(props: {
  tickets: readonly Ticket[];
  pending: boolean;
  onOpen(id: string): void;
  onRestore(id: string): void;
  onRetry(id: string): void;
  hasMore?: boolean;
  onShowMore?(): void;
}) {
  return (
    <section
      class="trash-workspace col-span-full min-h-0 overflow-auto bg-transparent"
      aria-label={t("common.trash")}
    >
      <header class="model-settings-heading flex items-start justify-between border-b border-line-subtle px-6 py-5">
        <div>
          <h2 class="sr-only">{t("common.trash")}</h2>
          <small class="text-xs text-ink-muted">{t("common.trashSubtitle")}</small>
        </div>
      </header>
      <Show
        when={props.tickets.length}
        fallback={
          <p class="model-settings-body m-0 px-7 pt-4 pb-6 text-sm text-ink-muted">
            {t("common.trashEmpty")}
          </p>
        }
      >
        <div class="model-settings-body px-7 pt-4 pb-6">
          <For each={props.tickets} keyed={(ticket) => ticket.id}>
            {(ticket) => (
              <div class="trash-ticket-row flex items-center gap-3 border-b border-line-subtle py-3">
                <button
                  type="button"
                  class="trash-ticket-title min-w-0 flex-1 bg-transparent text-left hover:bg-transparent hover:underline"
                  onClick={() => props.onOpen(ticket().id)}
                >
                  {ticket().title}
                </button>
                <Show when={ticket().trashStopPending}>
                  <small role="status" class="text-xs text-ink-muted">
                    {t("common.trashStoppingWork")}
                  </small>
                </Show>
                <Show when={ticket().trashError}>
                  <button
                    type="button"
                    class="quiet-button"
                    disabled={props.pending}
                    onClick={() => props.onRetry(ticket().id)}
                  >
                    {t("common.trashRetryStop")}
                  </button>
                </Show>
                <button
                  type="button"
                  class="quiet-button"
                  disabled={props.pending || Boolean(ticket().trashStopPending)}
                  onClick={() => props.onRestore(ticket().id)}
                >
                  {t("common.restore")}
                </button>
              </div>
            )}
          </For>
          <Show when={props.hasMore && props.onShowMore}>
            <button
              type="button"
              class="quiet-button trash-show-more mt-3"
              onClick={() => props.onShowMore?.()}
            >
              {t("common.trashShowMore")}
            </button>
          </Show>
        </div>
      </Show>
    </section>
  );
}
