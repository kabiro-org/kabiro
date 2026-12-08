import { createMemo, createSignal, For, Show } from "solid-js";
import { boardGroups } from "#domain/interface/board-groups";
import { type BoardStage, boardStages } from "#domain/interface/ticket-board";
import type { PrerequisiteView } from "#domain/ticket/dependency";
import { epicFamilyIds } from "#domain/ticket/epic";
import type { Ticket } from "../../coding/change/contracts";
import { formatNumber, formatPlural, t } from "../../app/i18n/client";
import { Icon } from "../../app/ui/icon";
import type { InboxItem } from "../inbox/contracts";
import type { Epic } from "../projects/contracts";
import { type EpicEdit, EpicEditor } from "./epic-controls";
import { EpicFolderCard, EpicFolderDialog, TicketBoardCard } from "./ticket-board-cards";
import {
  BOARD_STAGE_KEYS,
  createBoardKeyboardTriage,
  createStageImpactTracker,
  emptyRootEpics,
  formatLocalizedBoardStatus,
  indexNeedsYouByTicketID,
  sortStageTickets,
} from "./ticket-board-helpers";

export const localizeBoardStatus = (status: string): string => formatLocalizedBoardStatus(status);

function TicketBoardHistory(props: {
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

function BoardStageLane(props: {
  stageId: BoardStage;
  tickets: readonly Ticket[];
  allTicketsEmpty: boolean;
  epics: readonly Epic[];
  emptyRoots: readonly Epic[];
  pending: boolean;
  selectedTicketID: string | undefined;
  draggingTicketID: string | undefined;
  impactedTicketIDs: ReadonlySet<string>;
  exitingTicketIDs?: ReadonlySet<string> | undefined;
  needsYouByTicketID: ReadonlyMap<string, InboxItem>;
  ticketsIncomplete?: boolean | undefined;
  canCreateEpic?: boolean | undefined;
  reference: (ticketID: string) => string;
  status: (ticket: Ticket) => string;
  blockers: (ticketID: string) => readonly PrerequisiteView[];
  onCloseEpic: () => void;
  onSelectTicket: (ticketID: string) => void;
  onCreateTicket?: (() => void) | undefined;
  onCreateEpic: (opener: HTMLElement) => void;
  onOpenEpic: (id: string, element: HTMLElement) => void;
  onOpenInboxItem?: ((item: InboxItem, beside?: boolean) => void) | undefined;
  onCardContextMenu?: ((event: MouseEvent, ticket: Ticket) => void) | undefined;
  onCardDragStart?: ((event: DragEvent, ticket: Ticket) => void) | undefined;
  onDragStartState: (ticketID: string) => void;
  onDragEndState: () => void;
}) {
  return (
    <section
      class="lane flex min-h-0 min-w-0 flex-col overflow-visible rounded-lg border border-transparent bg-transparent p-1.5 shadow-none backdrop-blur-none transition-[background,border-color,box-shadow] duration-[var(--duration-fast)] ease-standard max-[760px]:snap-start max-[760px]:snap-always"
      aria-label={props.stageId}
      aria-describedby={`lane-count-${props.stageId}`}
    >
      <header class="lane-heading glass-chrome relative z-[2] mb-2 box-border inline-flex min-h-[26px] w-fit max-w-full flex-none items-center gap-1.5 rounded-pill px-2.5 py-1 text-[11px] font-semibold uppercase leading-[1.2] tracking-[0.06em] text-ink">
        <h2 class="m-0 inline-flex min-h-0 items-center rounded-none bg-transparent p-0 [font:inherit] leading-[inherit] tracking-[inherit] backdrop-blur-none">
          {t(BOARD_STAGE_KEYS[props.stageId])}
        </h2>
        <Show when={props.tickets.length > 0}>
          <span
            class="lane-count inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1 font-mono text-[10px] font-medium leading-none tracking-normal text-ink-muted"
            aria-hidden="true"
          >
            {props.tickets.length}
          </span>
        </Show>
        <Show when={props.stageId === "ideas" && props.onCreateTicket}>
          <button
            type="button"
            class="lane-add-ticket ml-0.5 inline-grid size-5 min-h-[20px] min-w-[20px] cursor-pointer place-items-center rounded-full border-0 bg-[color-mix(in_srgb,var(--color-river-deep)_12%,transparent)] p-0 text-river-deep transition-[background,color,transform] duration-[var(--duration-fast)] ease-standard hover:not-disabled:bg-river-deep hover:not-disabled:text-ink-inverse [&_svg]:size-3"
            aria-label={t("tickets.newTicket")}
            data-tip={t("tickets.newTicket")}
            data-tip-kbd="N"
            data-tip-speed="quick"
            disabled={props.pending}
            onClick={() => props.onCreateTicket?.()}
          >
            <Icon name="plus" />
          </button>
        </Show>
      </header>
      <span class="sr-only" id={`lane-count-${props.stageId}`}>
        {formatPlural(props.tickets.length, {
          one: "tickets.boardTicketCountOne",
          other: "tickets.boardTicketCountOther",
        })}
      </span>
      <div class="lane-tickets -mx-4 my-0 min-h-0 flex-1 overflow-y-auto [overscroll-behavior-block:contain] px-4 pt-1.5 pb-6">
        <For
          each={boardGroups(props.tickets, props.epics)}
          keyed={(group) =>
            group.kind === "epic" ? `epic:${group.epic.id}` : `ticket:${group.ticket.id}`
          }
        >
          {(group) => {
            const epic = () => {
              const value = group();
              return value.kind === "epic" ? value : undefined;
            };
            const ticket = () => {
              const value = group();
              return value.kind === "ticket" ? value.ticket : undefined;
            };
            return (
              <Show
                when={epic()}
                fallback={
                  <Show when={ticket()}>
                    {(value) => (
                      <TicketBoardCard
                        ticket={value()}
                        pending={props.pending}
                        selected={props.selectedTicketID === value().id}
                        dragging={props.draggingTicketID === value().id}
                        impacted={props.impactedTicketIDs.has(value().id)}
                        exiting={Boolean(props.exitingTicketIDs?.has(value().id))}
                        attentionItem={props.needsYouByTicketID.get(value().id)}
                        reference={props.reference}
                        status={props.status}
                        blockers={props.blockers}
                        onCloseEpic={props.onCloseEpic}
                        onSelect={props.onSelectTicket}
                        onOpenInboxItem={props.onOpenInboxItem}
                        onCardDragStart={props.onCardDragStart}
                        onDragStartState={props.onDragStartState}
                        onDragEndState={props.onDragEndState}
                        onCardContextMenu={props.onCardContextMenu}
                      />
                    )}
                  </Show>
                }
              >
                {(value) => (
                  <EpicFolderCard
                    epic={value().epic}
                    tickets={value().tickets}
                    ticketsIncomplete={props.ticketsIncomplete}
                    onOpen={props.onOpenEpic}
                  />
                )}
              </Show>
            );
          }}
        </For>
        <Show when={props.stageId === "ideas"}>
          <For each={props.emptyRoots} keyed={(epic) => epic.id}>
            {(epic) => (
              <EpicFolderCard
                epic={epic()}
                tickets={[]}
                ticketsIncomplete={props.ticketsIncomplete}
                onOpen={props.onOpenEpic}
              />
            )}
          </For>
        </Show>
        <Show
          when={
            props.stageId === "ideas" &&
            props.allTicketsEmpty &&
            !props.epics.length &&
            !props.ticketsIncomplete
          }
        >
          <p
            class="lane-empty m-0 border-0 bg-transparent px-1 py-2 text-sm leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere]"
            role="status"
          >
            {t("tickets.boardEmpty")}
          </p>
        </Show>
        <Show when={props.stageId === "ideas" && props.canCreateEpic !== false}>
          <button
            type="button"
            class="workspace-action board-new-epic mt-1 gap-1.5 border border-dashed border-line-default bg-chrome px-3 text-ink [backdrop-filter:var(--backdrop-chrome)] [&_svg]:size-4 [&_svg]:flex-none [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]"
            disabled={props.pending}
            onClick={(event) => props.onCreateEpic(event.currentTarget)}
          >
            <Icon name="plus" />
            <span>{t("tickets.epicEditorNewTitle")}</span>
          </button>
        </Show>
      </div>
    </section>
  );
}

export function TicketBoardContents(props: {
  tickets: readonly Ticket[];
  epics: readonly Epic[];
  archivedTickets: readonly Ticket[];
  historyOpen: boolean;
  pending: boolean;
  selectedTicketID: string | undefined;
  stage: (ticket: Ticket) => BoardStage | "history";
  status: (ticket: Ticket) => string;
  blockers: (ticketID: string) => readonly PrerequisiteView[];
  reference: (ticketID: string) => string;
  onSelect(ticketID: string): void;
  onCreateTicket?(): void;
  needsYouItems?: readonly InboxItem[];
  onOpenInboxItem?(item: InboxItem, beside?: boolean): void;
  onCardContextMenu?(event: MouseEvent, ticket: Ticket): void;
  onCardDragStart?(event: DragEvent, ticket: Ticket): void;
  epicID: string;
  onEpic(id: string): void;
  onSaveEpic(input: EpicEdit, current?: Epic): Promise<boolean>;
  canCreateEpic?: boolean;
  ticketsIncomplete?: boolean;
  loadingMore?: boolean;
  onLoadMore?(): void;
  exitingTicketIDs?: ReadonlySet<string> | undefined;
}) {
  const [editing, setEditing] = createSignal(false);
  const [creatingEpic, setCreatingEpic] = createSignal(false);
  const [draggingTicketID, setDraggingTicketID] = createSignal<string | undefined>(undefined);
  let board: HTMLDivElement | undefined;
  let opener: HTMLElement | undefined;
  let openerEpicID = "";
  let newEpicOpener: HTMLElement | undefined;

  const impactedTicketIDs = createStageImpactTracker({
    tickets: () => props.tickets,
    stage: (ticket) => props.stage(ticket),
    incomplete: () => Boolean(props.ticketsIncomplete),
  });
  createBoardKeyboardTriage({
    historyOpen: () => props.historyOpen,
    board: () => board,
  });

  const selected = () => props.epics.find((epic) => epic.id === props.epicID);
  const family = () => epicFamilyIds(props.epics, props.epicID);
  const members = () =>
    props.tickets.filter((ticket) => ticket.epicId && family().has(ticket.epicId));
  const needsYouByTicketID = createMemo(() => indexNeedsYouByTicketID(props.needsYouItems));
  const emptyRoots = () => emptyRootEpics(props.epics, props.tickets);

  const closeEpic = () => props.onEpic("");
  const openEpic = (id: string, element: HTMLElement) => {
    if (!selected()) {
      opener = element;
      openerEpicID = id;
    }
    props.onEpic(id);
  };
  const ensureOpener = (id: string) => {
    openerEpicID ||= id;
    opener ??= document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  };
  const consumeOpener = () => {
    const result = { element: opener, epicID: openerEpicID };
    opener = undefined;
    openerEpicID = "";
    return result;
  };

  return (
    <>
      <Show
        when={!props.historyOpen}
        fallback={
          <TicketBoardHistory
            archivedTickets={props.archivedTickets}
            pending={props.pending}
            reference={(ticketID) => props.reference(ticketID)}
            status={(ticket) => props.status(ticket)}
            onSelect={(ticketID) => props.onSelect(ticketID)}
          />
        }
      >
        <div
          ref={board}
          class="board board-enter mx-auto grid min-h-0 w-[min(1240px,100%)] flex-1 grid-cols-[repeat(var(--board-stage-count),minmax(0,1fr))] gap-3 border-0 px-6 pt-4 pb-20 transition-opacity duration-[var(--duration-normal)] ease-standard animate-[board-enter_var(--duration-normal)_var(--ease-enter)] max-[960px]:gap-2 max-[960px]:px-4 max-[960px]:pt-2.5 max-[960px]:pb-4 max-[760px]:grid-cols-[repeat(var(--board-stage-count),min(320px,calc(100vw-44px)))] max-[760px]:gap-2 max-[760px]:overflow-x-auto max-[760px]:[overscroll-behavior-inline:contain] max-[760px]:px-3 max-[760px]:pt-2 max-[760px]:pb-4 max-[760px]:snap-x max-[760px]:snap-mandatory max-[760px]:[scrollbar-width:none] max-[760px]:[&::-webkit-scrollbar]:hidden"
          data-drag-active={draggingTicketID() ? "true" : undefined}
          // An empty board still scrolls sideways on a phone, so keyboard users must reach it.
          {...(props.tickets.length || props.epics.length
            ? {}
            : { tabindex: 0, role: "group" as const, "aria-label": t("tickets.boardStagesAria") })}
          style={{ "--board-stage-count": boardStages.length }}
        >
          <For each={boardStages}>
            {(stage) => (
              <BoardStageLane
                stageId={stage.id}
                tickets={sortStageTickets(
                  props.tickets,
                  stage.id,
                  (ticket) => props.stage(ticket),
                  needsYouByTicketID(),
                )}
                allTicketsEmpty={!props.tickets.length}
                epics={props.epics}
                emptyRoots={emptyRoots()}
                pending={props.pending}
                selectedTicketID={props.selectedTicketID}
                draggingTicketID={draggingTicketID()}
                impactedTicketIDs={impactedTicketIDs()}
                exitingTicketIDs={props.exitingTicketIDs}
                needsYouByTicketID={needsYouByTicketID()}
                ticketsIncomplete={props.ticketsIncomplete}
                canCreateEpic={props.canCreateEpic}
                reference={(ticketID) => props.reference(ticketID)}
                status={(ticket) => props.status(ticket)}
                blockers={(ticketID) => props.blockers(ticketID)}
                onCloseEpic={closeEpic}
                onSelectTicket={(ticketID) => props.onSelect(ticketID)}
                onCreateTicket={props.onCreateTicket}
                onCreateEpic={(element) => {
                  newEpicOpener = element;
                  setCreatingEpic(true);
                }}
                onOpenEpic={openEpic}
                onOpenInboxItem={props.onOpenInboxItem}
                onCardContextMenu={props.onCardContextMenu}
                onCardDragStart={props.onCardDragStart}
                onDragStartState={setDraggingTicketID}
                onDragEndState={() => setDraggingTicketID(undefined)}
              />
            )}
          </For>
        </div>
      </Show>
      <EpicFolderDialog
        selected={selected()}
        epics={props.epics}
        members={members()}
        pending={props.pending}
        selectedTicketID={props.selectedTicketID}
        draggingTicketID={draggingTicketID()}
        impactedTicketIDs={impactedTicketIDs()}
        exitingTicketIDs={props.exitingTicketIDs}
        needsYouByTicketID={needsYouByTicketID()}
        ticketsIncomplete={props.ticketsIncomplete}
        loadingMore={props.loadingMore}
        stage={(ticket) => props.stage(ticket)}
        status={(ticket) => props.status(ticket)}
        blockers={(ticketID) => props.blockers(ticketID)}
        reference={(ticketID) => props.reference(ticketID)}
        onSelectTicket={(ticketID) => props.onSelect(ticketID)}
        onOpenInboxItem={props.onOpenInboxItem}
        onCardContextMenu={props.onCardContextMenu}
        onCardDragStart={props.onCardDragStart}
        onDragStartState={setDraggingTicketID}
        onDragEndState={() => setDraggingTicketID(undefined)}
        onOpenEpic={openEpic}
        onSelectEpic={(id) => props.onEpic(id)}
        onClose={closeEpic}
        onEditEpic={() => setEditing(true)}
        onSelectedEpicChanged={() => setEditing(false)}
        onSaveEpic={(input, current) => props.onSaveEpic(input, current)}
        onLoadMore={props.onLoadMore}
        boardElement={() => board}
        consumeOpener={consumeOpener}
        ensureOpener={ensureOpener}
      />
      <Show when={creatingEpic() || (editing() && selected())}>
        <EpicEditor
          current={creatingEpic() ? undefined : selected()}
          epics={props.epics}
          pending={props.pending}
          onClose={() => {
            if (creatingEpic()) {
              setCreatingEpic(false);
              const target = newEpicOpener;
              newEpicOpener = undefined;
              queueMicrotask(() => target?.focus({ preventScroll: true }));
            } else {
              setEditing(false);
            }
          }}
          onSave={async (input) => {
            const current = creatingEpic() ? undefined : selected();
            if (await props.onSaveEpic(input, current)) {
              setCreatingEpic(false);
              setEditing(false);
              newEpicOpener = undefined;
            }
          }}
        />
      </Show>
    </>
  );
}
