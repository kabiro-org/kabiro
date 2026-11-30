import { For, Show } from "solid-js";
import type { PrerequisiteView } from "#ticket-domain/dependency";
import { t } from "../i18n/client";
import { Icon } from "../icon";

export type TicketDependenciesProps = {
  prerequisites: readonly PrerequisiteView[];
  pending: boolean;
  onOpen(ticketId: string): void;
  onRemove(ticketId: string): void;
};

export type TicketDependencyPickerProps = {
  candidates: readonly { id: string; title: string }[];
  admitted: boolean;
  onAdd(ticketId: string): Promise<boolean>;
};

export type TicketWorkspaceDependencies = Omit<TicketDependenciesProps, "pending"> &
  TicketDependencyPickerProps & {
    pending?: boolean | undefined;
  };

export function TicketDependencies(props: TicketDependenciesProps) {
  const blockers = () => props.prerequisites.filter((prerequisite) => !prerequisite.delivered);
  return (
    <Show when={props.prerequisites.length}>
      <section
        class="ticket-dependencies grid gap-1.5 border-b border-line-subtle py-2 text-sm"
        aria-label={t("tickets.blockedBy")}
      >
        <header class="flex flex-wrap justify-between gap-2">
          <span>{t("tickets.blockedBy")}</span>
          <Show when={blockers().length}>
            <small class="text-xs text-ink-muted" role="status">
              {t("tickets.depsAwaitingLinked")}
            </small>
          </Show>
        </header>
        <ul class="m-0 grid list-none gap-1.5 p-0">
          <For each={props.prerequisites}>
            {(prerequisite) => (
              <li class="flex items-center justify-between gap-2">
                <div class="grid min-w-0 gap-1">
                  <button
                    type="button"
                    class="dependency-link min-h-0 min-w-0 border-0 bg-transparent p-0 text-left text-ink [overflow-wrap:anywhere] hover:bg-transparent hover:underline"
                    onClick={() => props.onOpen(prerequisite.id)}
                  >
                    {prerequisite.title}
                  </button>
                  <small class="text-xs text-ink-muted">
                    {prerequisite.delivered
                      ? t("tickets.statusDelivered")
                      : prerequisite.state === "cancelled"
                        ? t("tickets.depsCancelledBlocking")
                        : t("tickets.depsAwaitingDelivery")}
                  </small>
                </div>
                <button
                  type="button"
                  class="bare-icon"
                  aria-label={t("tickets.depsRemoveAria", { title: prerequisite.title })}
                  disabled={props.pending}
                  onClick={() => props.onRemove(prerequisite.id)}
                >
                  <Icon name="close" />
                </button>
              </li>
            )}
          </For>
        </ul>
      </section>
    </Show>
  );
}
