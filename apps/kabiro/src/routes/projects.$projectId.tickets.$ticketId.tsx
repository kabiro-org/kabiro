import { createFileRoute } from "@tanstack/solid-router";
import { Match, Show, Switch } from "solid-js";
import { useDesktopShell } from "../app/desktop/desktop-space-state";
import { t } from "../app/i18n/client";
import { isUuid } from "../app/navigation/params";
import { definePanel } from "../app/ui/feedback";
import { ticketReference } from "../planning/projects/contracts";
import { UnavailableRouteView } from "./$";

const TicketWorkspace = definePanel(
  async () => (await import("../planning/tickets/ticket-workspace")).TicketWorkspace,
);

function TicketRouteView() {
  const params = Route.useParams();
  const { board, ticketDetailQuery } = useDesktopShell();
  const valid = () => isUuid(params().projectId) && isUuid(params().ticketId);
  const currentDetail = () => {
    const cur = ticketDetailQuery.data();
    return cur?.ticket.id === params().ticketId ? cur : undefined;
  };
  const optimistic = () =>
    !currentDetail() ? board.scopedTickets().find((c) => c.id === params().ticketId) : undefined;

  return (
    <Switch
      fallback={
        <Show
          when={!valid() || (!ticketDetailQuery.loading() && Boolean(ticketDetailQuery.error()))}
        >
          <UnavailableRouteView />
        </Show>
      }
    >
      <Match when={currentDetail()}>{(current) => <TicketWorkspace current={current()} />}</Match>
      <Match when={optimistic()}>
        {(cached) => (
          <section
            class="ticket-workspace ticket-optimistic-shell"
            aria-label={t("desktop.ticketPreviewAria")}
            aria-busy="true"
          >
            <div class="ticket-editor-frame">
              <article class="ticket-document" aria-label={t("common.ticketDocument")}>
                <header class="ticket-document-heading workspace-heading">
                  <div class="ticket-eyebrow">
                    <span class="ticket-reference-pill">{ticketReference(cached().id)}</span>
                  </div>
                  <h1 class="ticket-title workspace-heading-title font-sans text-xl font-medium leading-[1.3] tracking-[var(--tracking-tight)] text-ink">
                    {cached().title}
                  </h1>
                </header>
                <Show when={cached().description.trim()}>
                  <p class="ticket-description m-0 mt-3 text-sm leading-[var(--leading-body)] text-ink-muted">
                    {cached().description}
                  </p>
                </Show>
              </article>
            </div>
          </section>
        )}
      </Match>
    </Switch>
  );
}

export const Route = createFileRoute("/projects/$projectId/tickets/$ticketId")({
  staticData: { view: "ticket" },
  component: TicketRouteView,
});
