import { For, Show } from "solid-js";
import type { PrerequisiteView } from "#domain/ticket/dependency";
import type { Ticket } from "../change/contracts";
import { t } from "../i18n/client";
import { Icon } from "../icon";
import type { InboxItem } from "../inbox/contracts";
import { formatLocalizedBoardStatus, needsYouCta } from "./ticket-board-helpers";

const TICKET_CARD_BASE_CLASS = [
  "ticket-card glass-card m-0 mb-2 grid w-full gap-1.5 px-3 py-2.5 text-left text-ink",
  "transition-[translate,scale,color,border-color,background,box-shadow,opacity]",
  "duration-[var(--duration-fast)] ease-standard",
  "hover:border-line-accent hover:bg-card-hover hover:shadow-card-hover",
  "focus-within:border-line-accent focus-within:bg-card-hover focus-within:shadow-card-hover",
  "data-[dragging=true]:scale-[0.985] data-[dragging=true]:opacity-55",
  "data-[needs-you=true]:border-[color-mix(in_srgb,var(--color-warning)_44%,var(--glass-border))]",
  "data-[needs-you=true]:[box-shadow:var(--shadow-card),0_0_0_1px_color-mix(in_srgb,var(--color-warning)_18%,transparent)]",
  "data-[needs-you=true]:hover:border-[color-mix(in_srgb,var(--color-warning)_56%,var(--line-accent))]",
  "data-[needs-you=true]:hover:[box-shadow:var(--shadow-card-hover),0_0_0_2px_color-mix(in_srgb,var(--color-warning)_22%,transparent)]",
  "data-[needs-you=true]:focus-within:border-[color-mix(in_srgb,var(--color-warning)_56%,var(--line-accent))]",
  "data-[needs-you=true]:focus-within:[box-shadow:var(--shadow-card-hover),0_0_0_2px_color-mix(in_srgb,var(--color-warning)_22%,transparent)]",
  "has-[.ticket-card-body:focus-visible]:border-focus",
  "has-[.ticket-card-body:focus-visible]:[box-shadow:0_0_0_2px_color-mix(in_srgb,var(--color-focus)_36%,transparent),0_6px_18px_rgb(20_26_22/14%)]",
].join(" ");

const TICKET_CARD_SELECTED_CLASS =
  " selected border-line-accent bg-card-hover shadow-card-hover data-[needs-you=true]:border-[color-mix(in_srgb,var(--color-warning)_56%,var(--line-accent))] data-[needs-you=true]:[box-shadow:var(--shadow-card-hover),0_0_0_2px_color-mix(in_srgb,var(--color-warning)_22%,transparent)]";

const DEFAULT_HIDDEN_STATUSES = new Set(["Idea", "Requirements", "Implementation"]);

export function TicketBoardCard(props: {
  ticket: Ticket;
  showStatus?: boolean;
  pending: boolean;
  selected: boolean;
  dragging: boolean;
  impacted: boolean;
  exiting: boolean;
  attentionItem: InboxItem | undefined;
  reference: (ticketID: string) => string;
  status: (ticket: Ticket) => string;
  blockers: (ticketID: string) => readonly PrerequisiteView[];
  onCloseEpic: () => void;
  onSelect: (ticketID: string) => void;
  onOpenInboxItem?: ((item: InboxItem, beside?: boolean) => void) | undefined;
  onCardDragStart?: ((event: DragEvent, ticket: Ticket) => void) | undefined;
  onDragStartState: (ticketID: string) => void;
  onDragEndState: () => void;
  onCardContextMenu?: ((event: MouseEvent, ticket: Ticket) => void) | undefined;
}) {
  const openCard = () => {
    props.onCloseEpic();
    const attention = props.attentionItem;
    if (attention && props.onOpenInboxItem) {
      props.onOpenInboxItem(attention);
      return;
    }
    props.onSelect(props.ticket.id);
  };

  return (
    <article
      class={`${TICKET_CARD_BASE_CLASS}${props.selected ? TICKET_CARD_SELECTED_CLASS : ""}`}
      data-ticket-id={props.ticket.id}
      data-needs-you={props.attentionItem ? "true" : undefined}
      data-dragging={props.dragging ? "true" : undefined}
      data-impact={props.impacted ? "accent" : undefined}
      data-exiting={props.exiting ? "true" : undefined}
      draggable={props.onCardDragStart ? "true" : "false"}
      onDragStart={(event) => {
        props.onDragStartState(props.ticket.id);
        props.onCardDragStart?.(event, props.ticket);
      }}
      onDragEnd={() => {
        props.onDragEndState();
      }}
      onContextMenu={(event) => props.onCardContextMenu?.(event, props.ticket)}
    >
      <button
        type="button"
        class="ticket-card-body grid w-full min-w-0 gap-1 border-0 bg-transparent p-0 text-left text-inherit [overflow-wrap:anywhere] hover:not-disabled:bg-transparent focus-visible:outline-none"
        disabled={props.pending}
        onClick={openCard}
      >
        <div class="ticket-card-meta flex min-w-0 items-center justify-between gap-1.5">
          <small class="font-mono text-xs font-normal text-ink-muted">
            {props.reference(props.ticket.id)}
          </small>
          <Show when={props.attentionItem}>
            {(item) => (
              <span class="ticket-needs-you-badge inline-flex flex-none items-center gap-1 whitespace-nowrap rounded-pill border border-[color-mix(in_srgb,var(--color-warning)_28%,transparent)] bg-warning-soft px-1.5 py-0.5 font-sans text-xs font-semibold leading-[1.2] text-warning">
                <span
                  class="ticket-needs-you-dot size-1.5 flex-none rounded-full bg-[color-mix(in_srgb,var(--color-warning)_58%,#e59a2e)] [box-shadow:0_0_0_2px_color-mix(in_srgb,#e59a2e_24%,transparent)]"
                  aria-hidden="true"
                />
                <span class="ticket-needs-you-label font-[inherit] text-inherit">
                  {needsYouCta(item())}
                </span>
              </span>
            )}
          </Show>
        </div>
        <strong class="text-md font-medium leading-[var(--leading-label)]">
          {props.ticket.title}
        </strong>
        <Show when={props.showStatus || !DEFAULT_HIDDEN_STATUSES.has(props.status(props.ticket))}>
          <span class="font-mono text-xs font-normal text-ink-muted">
            {formatLocalizedBoardStatus(props.status(props.ticket))}
          </span>
        </Show>
      </button>
      <Show when={props.blockers(props.ticket.id).length}>
        <div class="ticket-card-blockers grid gap-1 border-t border-line-subtle pt-1.5 text-xs">
          <small class="font-mono text-xs font-normal text-ink-muted">
            {t("tickets.blockedBy")}
          </small>
          <For each={props.blockers(props.ticket.id)}>
            {(prerequisite) => (
              <button
                type="button"
                class="dependency-link min-h-0 min-w-0 border-0 bg-transparent p-0 text-left text-ink [overflow-wrap:anywhere] hover:bg-transparent hover:underline"
                disabled={props.pending}
                onClick={() => {
                  props.onCloseEpic();
                  props.onSelect(prerequisite.id);
                }}
              >
                {prerequisite.title}
              </button>
            )}
          </For>
        </div>
      </Show>
    </article>
  );
}

export function EpicFolderCard(props: {
  epic: { id: string; title: string };
  tickets: readonly Ticket[];
  ticketsIncomplete?: boolean | undefined;
  onOpen: (id: string, element: HTMLElement) => void;
}) {
  const countText = () =>
    props.ticketsIncomplete
      ? t("tickets.boardLoadedCount", { count: props.tickets.length })
      : String(props.tickets.length);

  return (
    <article class="epic-stack relative m-0 mb-2 rounded-md border border-[color-mix(in_srgb,var(--line-subtle)_90%,rgb(255_255_255/40%))] bg-card [background-image:var(--glass-sheen)] [backdrop-filter:var(--backdrop-card)] [box-shadow:0_4px_16px_rgb(20_26_22/10%),0_var(--space-1)_0_calc(-1*var(--space-0-5))_var(--material-chrome),inset_0_1px_rgb(255_255_255/72%)] focus-within:border-line-accent focus-within:bg-card-hover focus-within:shadow-card-hover has-[.epic-stack-open:hover]:border-line-accent has-[.epic-stack-open:hover]:bg-window has-[.epic-stack-open:hover]:[box-shadow:0_8px_22px_rgb(25_32_27/9%),0_var(--space-1)_0_calc(-1*var(--space-0-5))_var(--material-chrome),inset_0_1px_rgb(255_255_255/74%)]">
      <button
        type="button"
        class="epic-stack-open flex w-full items-start justify-between gap-2 rounded-[inherit] border-0 bg-transparent px-3 py-2 text-left text-sm text-inherit focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus [&>span]:flex-1 [&>svg]:size-4 [&>svg]:flex-none [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.5]"
        data-epic-id={props.epic.id}
        aria-label={
          props.tickets[0]
            ? t("tickets.boardOpenEpicPreviewAria", {
                title: props.epic.title,
                preview: props.tickets[0].title,
                count: countText(),
              })
            : t("tickets.boardOpenEpicAria", {
                title: props.epic.title,
                count: countText(),
              })
        }
        aria-haspopup="dialog"
        onClick={(event) => props.onOpen(props.epic.id, event.currentTarget)}
      >
        <Icon name="folder" />
        <span class="epic-stack-label grid min-w-0 gap-1 [overflow-wrap:anywhere]">
          <strong class="font-medium">{props.epic.title}</strong>{" "}
          <Show when={props.tickets[0]}>
            <span class="epic-stack-preview text-sm text-ink-muted">{props.tickets[0]?.title}</span>
          </Show>
        </span>{" "}
        <small class="text-xs text-ink-muted">{countText()}</small>
      </button>
    </article>
  );
}
