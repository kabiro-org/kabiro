import { For } from "solid-js";
import type { Ticket } from "../change/contracts";
import { formatNumber, t } from "../i18n/client";
import { formatLocalizedBoardStatus } from "./ticket-board-helpers";

export function TicketBoardHistory(props: {
  archivedTickets: readonly Ticket[];
  pending: boolean;
  reference: (ticketID: string) => string;
  status: (ticket: Ticket) => string;
  onSelect: (ticketID: string) => void;
}) {
  return (
    <div class="board board-history board-enter mx-auto block min-h-0 w-[min(1240px,100%)] flex-1 overflow-auto overscroll-contain snap-none border-0 px-6 pt-3 pb-20 transition-opacity duration-[var(--duration-normal)] ease-standard animate-[board-enter_var(--duration-normal)_var(--ease-enter)] max-[960px]:px-4 max-[960px]:pt-1.5 max-[960px]:pb-4 max-[760px]:px-3 max-[760px]:pt-1 max-[760px]:pb-4">
      <section
        class="ticket-archive glass-window grid w-full gap-0.5 rounded-lg p-3"
        aria-label={t("tickets.boardHistoryAria")}
      >
        <header class="ticket-archive-heading mb-1 flex justify-between gap-3 border-b border-line-subtle px-2 pt-1 pb-2 text-sm font-medium text-ink [&>span:last-child]:whitespace-nowrap [&>span:last-child]:text-ink-muted">
          <span>{t("tickets.boardCompletedAndCancelled")}</span>
          <span>
            {t("tickets.boardArchivedCount", {
              count: formatNumber(props.archivedTickets.length),
            })}
          </span>
        </header>
        <For
          each={props.archivedTickets}
          keyed={(ticket) => ticket.id}
          fallback={
            <p class="ticket-archive-empty m-0 px-2 py-4 text-sm text-ink-muted" role="status">
              {t("tickets.boardNoArchivedTickets")}
            </p>
          }
        >
          {(ticket) => (
            <button
              type="button"
              class="ticket-archive-row grid w-full grid-cols-[6.5rem_minmax(0,1fr)_auto] items-center gap-3 rounded-xs border-0 bg-transparent p-2 text-left hover:bg-accent max-[600px]:grid-cols-[auto_minmax(0,1fr)] max-[600px]:gap-2"
              disabled={props.pending}
              onClick={() => props.onSelect(ticket().id)}
            >
              <small class="ticket-archive-reference font-mono text-xs font-normal text-ink-muted">
                {props.reference(ticket().id)}
              </small>
              <strong class="ticket-archive-title min-w-0 text-md font-normal leading-[var(--leading-label)] [overflow-wrap:anywhere]">
                {ticket().title}
              </strong>
              <span class="ticket-archive-status whitespace-nowrap rounded-xs bg-code px-2 py-1 font-mono text-xs font-normal text-ink-muted max-[600px]:col-start-2 max-[600px]:justify-self-start">
                {formatLocalizedBoardStatus(props.status(ticket()))}
              </span>
            </button>
          )}
        </For>
      </section>
    </div>
  );
}
