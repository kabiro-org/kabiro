import { createMemo, createSignal, For, onSettled, Show } from "solid-js";
import {
  type BoardStage,
  boardGroups,
  boardStages,
  type TicketBoardStatusCode,
} from "#domain/interface";
import { epicFamilyIds, type PrerequisiteView } from "#domain/ticket";
import { formatNumber, formatPlural, type TranslationKey, t } from "../../app/i18n/client";
import { Dialog, DialogBackdrop, DialogContent } from "../../app/ui/dialog";
import { Icon } from "../../app/ui/icon";
import type { Ticket } from "../../coding/change/contracts";
import type { InboxItem } from "../inbox/contracts";
import { navigateKeyboardList, scopedSignal } from "../local-draft";
import type { Epic } from "../projects/contracts";
import { type EpicEdit, EpicEditor } from "./epic-controls";

const CARD_BASE =
  "ticket-card glass-card m-0 mb-2 grid w-full gap-1.5 px-3 py-2.5 text-left text-ink transition-[translate,scale,color,border-color,background,box-shadow,opacity] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-[var(--material-board-card-hover)] hover:shadow-card-hover focus-within:border-line-accent data-[dragging=true]:scale-[0.985] data-[dragging=true]:opacity-55 data-[needs-you=true]:border-[color-mix(in_srgb,var(--color-warning)_44%,var(--glass-border))]";
const CARD_SELECTED =
  " selected border-line-accent bg-[var(--material-board-card-hover)] shadow-card-hover";
const HIDDEN_STATUSES = new Set(["Idea", "Requirements", "Implementation"]);
const STAGE_KEYS: Readonly<Record<BoardStage, TranslationKey>> = {
  ideas: "common.ideas",
  requirements: "common.specs",
  implementation: "common.building",
  review: "common.review",
};
const STATUS_KEYS: Readonly<Record<TicketBoardStatusCode, TranslationKey>> = {
  delivered: "common.published",
  cancelled: "common.cancelled",
  completed: "tickets.statusCompleted",
  delivering: "common.publishing",
  cancelling: "tickets.statusCancelling",
  "review-needs-attention": "tickets.statusReviewNeedsAttention",
  "preparing-review": "tickets.statusPreparingReview",
  "independent-review": "tickets.statusIndependentReview",
  "change-starting": "tickets.statusChangeStarting",
  "change-failed": "tickets.statusChangeFailed",
  implementation: "common.building",
  "implementation-paused": "tickets.statusImplementationPaused",
  stopped: "common.stopped",
  verified: "tickets.statusVerified",
  "verification-failed": "tickets.statusVerificationFailed",
  "verification-running": "tickets.statusVerificationRunning",
  "verification-starting": "tickets.statusVerificationStarting",
  "verification-pending": "tickets.statusVerificationPending",
  requirements: "tickets.statusRequirements",
  idea: "tickets.statusIdea",
};

export const localizeBoardStatus = (status: string): string => {
  const key = STATUS_KEYS[status as TicketBoardStatusCode];
  return key ? t(key) : status;
};

const needsYouCta = (item: InboxItem) =>
  t(
    item.target === "review" || item.target === "ticket"
      ? "common.ctaReview"
      : item.target === "coding"
        ? "common.ctaCheckBuild"
        : "common.ctaReply",
  );

type TicketBoardProps = {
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
  onPrefetchTicket?(ticketID: string): void;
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
};

function TicketBoardCard(props: {
  ticket: Ticket;
  showStatus?: boolean;
  board: TicketBoardProps;
  draggingID: () => string | undefined;
  needsYou: () => ReadonlyMap<string, InboxItem>;
  setDraggingID: (id: string | undefined) => void;
}) {
  const status = createMemo(() => props.board.status(props.ticket));
  const blockers = createMemo(() => props.board.blockers(props.ticket.id));
  const attention = () => props.needsYou().get(props.ticket.id);
  return (
    <article
      class={[CARD_BASE, props.board.selectedTicketID === props.ticket.id ? CARD_SELECTED : ""]}
      data-ticket-id={props.ticket.id}
      data-needs-you={attention() ? "true" : undefined}
      data-dragging={props.draggingID() === props.ticket.id ? "true" : undefined}
      data-exiting={props.board.exitingTicketIDs?.has(props.ticket.id) ? "true" : undefined}
      draggable={props.board.onCardDragStart ? "true" : "false"}
      onDragStart={(e) => {
        props.setDraggingID(props.ticket.id);
        props.board.onCardDragStart?.(e, props.ticket);
      }}
      onDragEnd={() => props.setDraggingID(undefined)}
      onContextMenu={(e) => props.board.onCardContextMenu?.(e, props.ticket)}
    >
      <button
        type="button"
        class="ticket-card-body grid w-full min-w-0 gap-1 border-0 bg-transparent p-0 text-left text-inherit [overflow-wrap:anywhere] focus-visible:outline-none"
        disabled={props.board.pending}
        onPointerEnter={() => props.board.onPrefetchTicket?.(props.ticket.id)}
        onFocus={() => props.board.onPrefetchTicket?.(props.ticket.id)}
        onClick={() => {
          props.board.onEpic("");
          const item = attention();
          if (item && props.board.onOpenInboxItem) props.board.onOpenInboxItem(item);
          else props.board.onSelect(props.ticket.id);
        }}
      >
        <div class="ticket-card-meta flex min-w-0 items-center justify-between gap-1.5">
          <small class="font-mono text-xs text-ink-muted">
            {props.board.reference(props.ticket.id)}
          </small>
          <Show when={attention()}>
            {(item) => (
              <span class="ticket-needs-you-badge inline-flex flex-none items-center gap-1 whitespace-nowrap rounded-pill bg-warning-soft px-1.5 py-0.5 text-xs font-semibold text-warning">
                <span class="size-1.5 rounded-full bg-warning" aria-hidden="true" />
                <span>{needsYouCta(item())}</span>
              </span>
            )}
          </Show>
        </div>
        <strong class="text-md font-medium leading-[var(--leading-label)]">
          {props.ticket.title}
        </strong>
        <Show when={props.showStatus || !HIDDEN_STATUSES.has(status())}>
          <span class="font-mono text-xs text-ink-muted">{localizeBoardStatus(status())}</span>
        </Show>
      </button>
      <Show when={blockers().length}>
        <div class="ticket-card-blockers grid gap-1 border-t border-line-subtle pt-1.5 text-xs">
          <small class="font-mono text-xs text-ink-muted">{t("tickets.blockedBy")}</small>
          <For each={blockers()} keyed={(p) => p.id}>
            {(pre) => (
              <button
                type="button"
                class="dependency-link min-h-0 border-0 bg-transparent p-0 text-left text-ink hover:underline"
                disabled={props.board.pending}
                onClick={() => {
                  props.board.onEpic("");
                  props.board.onSelect(pre().id);
                }}
              >
                {pre().title}
              </button>
            )}
          </For>
        </div>
      </Show>
    </article>
  );
}

function EpicFolderCard(props: {
  epic: { id: string; title: string };
  tickets: readonly Ticket[];
  ticketsIncomplete?: boolean | undefined;
  onOpen: (id: string) => void;
}) {
  const count = () =>
    props.ticketsIncomplete
      ? t("tickets.boardLoadedCount", { count: props.tickets.length })
      : String(props.tickets.length);
  return (
    <article class="epic-stack relative m-0 mb-2 rounded-md border border-glass-border bg-[var(--material-board-card)] [background-image:var(--glass-sheen)] [box-shadow:var(--shadow-card),0_var(--space-1)_0_calc(-1*var(--space-0-5))_var(--material-chrome),var(--glass-edge)]">
      <button
        type="button"
        class="epic-stack-open flex w-full items-start justify-between gap-2 rounded-[inherit] border-0 bg-transparent px-3 py-2 text-left text-sm text-inherit [&>span]:flex-1 [&>svg]:size-4 [&>svg]:flex-none"
        data-epic-id={props.epic.id}
        aria-label={
          props.tickets[0]
            ? t("tickets.boardOpenEpicPreviewAria", {
                title: props.epic.title,
                preview: props.tickets[0].title,
                count: count(),
              })
            : t("tickets.boardOpenEpicAria", { title: props.epic.title, count: count() })
        }
        aria-haspopup="dialog"
        onClick={() => props.onOpen(props.epic.id)}
      >
        <Icon name="folder" />
        <span class="epic-stack-label grid min-w-0 gap-1 [overflow-wrap:anywhere]">
          <strong class="font-medium">{props.epic.title}</strong>
          <Show when={props.tickets[0]}>
            <span class="epic-stack-preview text-sm text-ink-muted">{props.tickets[0]?.title}</span>
          </Show>
        </span>
        <small class="text-xs text-ink-muted">{count()}</small>
      </button>
    </article>
  );
}

export function TicketBoardContents(props: TicketBoardProps) {
  const [editing, setEditing] = scopedSignal(
    () => props.epicID,
    () => false,
  );
  const [creatingEpic, setCreatingEpic] = createSignal(false);
  const [draggingID, setDraggingID] = createSignal<string | undefined>(undefined);
  let board: HTMLDivElement | undefined;
  let historyContainer: HTMLDivElement | undefined;

  onSettled(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      const container = props.historyOpen ? historyContainer : board;
      if (
        !container?.isConnected ||
        container.offsetParent === null ||
        document.querySelector('dialog[open], [role="dialog"], [role="menu"]')
      )
        return;
      const selector = props.historyOpen
        ? ".ticket-archive-row:not(:disabled)"
        : ".ticket-card-body:not(:disabled), .epic-stack-open:not(:disabled)";
      navigateKeyboardList(event, {
        elements: () => [...(container.querySelectorAll<HTMLElement>(selector) ?? [])],
        wrap: true,
        blurOnEscape: true,
      });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const selected = createMemo(() => props.epics.find((e) => e.id === props.epicID));
  const members = createMemo(() => {
    const fam = epicFamilyIds(props.epics, props.epicID);
    return props.tickets.filter((tk) => tk.epicId && fam.has(tk.epicId));
  });
  const needsYou = createMemo(() => {
    const map = new Map<string, InboxItem>();
    for (const item of props.needsYouItems ?? []) {
      if (!item.ticketId) continue;
      const prev = map.get(item.ticketId);
      if (!prev || (prev.target !== "review" && item.target === "review"))
        map.set(item.ticketId, item);
    }
    return map;
  });
  const emptyRoots = createMemo(() => {
    const parentById = new Map(props.epics.map((e) => [e.id, e.parentId]));
    const nonEmpty = new Set<string>();
    for (const tk of props.tickets)
      for (let cur = tk.epicId; cur && !nonEmpty.has(cur) && parentById.has(cur); ) {
        nonEmpty.add(cur);
        cur = parentById.get(cur) ?? null;
      }
    return props.epics.filter(
      (e) => !(e.parentId && parentById.has(e.parentId)) && !nonEmpty.has(e.id),
    );
  });
  const ticketsByStage = createMemo(() => {
    const buckets: Record<BoardStage, Ticket[]> = {
      ideas: [],
      requirements: [],
      implementation: [],
      review: [],
    };
    for (const tk of props.tickets) {
      const stage = props.stage(tk);
      if (stage !== "history") buckets[stage].push(tk);
    }
    if (needsYou().size > 0)
      for (const s of boardStages)
        buckets[s.id].sort((a, b) => Number(needsYou().has(b.id)) - Number(needsYou().has(a.id)));
    return buckets;
  });

  return (
    <>
      <Show
        when={!props.historyOpen}
        fallback={
          <div
            ref={historyContainer}
            class="board board-history board-enter mx-auto block min-h-0 w-[min(1240px,100%)] flex-1 overflow-auto px-6 pt-3 pb-20 max-[760px]:px-3"
          >
            <section
              class="ticket-archive glass-window grid w-full gap-0.5 rounded-lg p-3"
              aria-label={t("tickets.boardHistoryAria")}
            >
              <header class="ticket-archive-heading mb-1 flex justify-between gap-3 border-b border-line-subtle px-2 pt-1 pb-2 text-sm font-medium text-ink">
                <span>{t("tickets.boardCompletedAndCancelled")}</span>
                <span class="whitespace-nowrap text-ink-muted">
                  {t("tickets.boardTicketCountOther", {
                    count: formatNumber(props.archivedTickets.length),
                  })}
                </span>
              </header>
              <For
                each={props.archivedTickets}
                keyed={(ticket) => ticket.id}
                fallback={
                  <p
                    class="ticket-archive-empty m-0 px-2 py-4 text-sm text-ink-muted"
                    role="status"
                  >
                    {t("tickets.boardNoArchivedTickets")}
                  </p>
                }
              >
                {(ticket) => (
                  <button
                    type="button"
                    class="ticket-archive-row grid w-full grid-cols-[6.5rem_minmax(0,1fr)_auto] items-center gap-3 rounded-xs border-0 bg-transparent p-2 text-left hover:bg-accent"
                    disabled={props.pending}
                    onClick={() => props.onSelect(ticket().id)}
                  >
                    <small class="font-mono text-xs text-ink-muted">
                      {props.reference(ticket().id)}
                    </small>
                    <strong class="min-w-0 text-md font-normal [overflow-wrap:anywhere]">
                      {ticket().title}
                    </strong>
                    <span class="whitespace-nowrap rounded-xs bg-code px-2 py-1 font-mono text-xs text-ink-muted">
                      {localizeBoardStatus(props.status(ticket()))}
                    </span>
                  </button>
                )}
              </For>
            </section>
          </div>
        }
      >
        <div
          ref={board}
          class="board board-enter mx-auto grid min-h-0 w-[min(1240px,100%)] flex-1 grid-cols-[repeat(var(--board-stage-count),minmax(0,1fr))] gap-3 border-0 px-6 pt-4 pb-20 @max-[900px]/board:grid-cols-2 @max-[540px]/board:grid-cols-1 max-[760px]:grid-cols-[repeat(var(--board-stage-count),min(320px,calc(100vw-44px)))] max-[760px]:overflow-x-auto max-[760px]:px-3 max-[760px]:snap-x max-[760px]:snap-mandatory"
          data-drag-active={draggingID() ? "true" : undefined}
          {...(props.tickets.length || props.epics.length
            ? {}
            : { tabindex: 0, role: "group" as const, "aria-label": t("desktop.boardStagesAria") })}
          style={{ "--board-stage-count": boardStages.length }}
        >
          <For each={boardStages}>
            {(stage) => {
              const stageTickets = () => ticketsByStage()[stage.id];
              const groups = createMemo(() => boardGroups(stageTickets(), props.epics));
              return (
                <section
                  class="lane flex min-h-0 min-w-0 flex-col rounded-lg p-1.5 max-[760px]:snap-start"
                  aria-label={t(STAGE_KEYS[stage.id])}
                  aria-describedby={`lane-count-${stage.id}`}
                >
                  <header class="lane-heading glass-chrome relative z-[2] mb-2 inline-flex min-h-[26px] w-fit max-w-full flex-none items-center gap-1.5 rounded-pill px-2.5 py-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink">
                    <h2 class="m-0 inline-flex items-center [font:inherit]">
                      {t(STAGE_KEYS[stage.id])}
                    </h2>
                    <Show when={stageTickets().length > 0}>
                      <span
                        class="lane-count inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1 font-mono text-[10px] text-ink-muted"
                        aria-hidden="true"
                      >
                        {stageTickets().length}
                      </span>
                    </Show>
                    <Show when={stage.id === "ideas" && props.onCreateTicket}>
                      <button
                        type="button"
                        class="lane-add-ticket ml-0.5 inline-grid size-5 cursor-pointer place-items-center rounded-full border-0 bg-[color-mix(in_srgb,var(--color-river-deep)_12%,transparent)] p-0 text-river-deep hover:not-disabled:bg-river-deep hover:not-disabled:text-ink-inverse [&_svg]:size-3"
                        aria-label={t("common.newTicket")}
                        data-tip={t("common.newTicket")}
                        data-tip-kbd="N"
                        data-tip-speed="quick"
                        disabled={props.pending}
                        onClick={() => props.onCreateTicket?.()}
                      >
                        <Icon name="plus" />
                      </button>
                    </Show>
                  </header>
                  <span class="sr-only" id={`lane-count-${stage.id}`}>
                    {formatPlural(stageTickets().length, {
                      one: "tickets.boardTicketCountOne",
                      other: "tickets.boardTicketCountOther",
                    })}
                  </span>
                  <div class="lane-tickets -mx-4 my-0 min-h-0 flex-1 overflow-y-auto px-4 pt-1.5 pb-6">
                    <For
                      each={groups()}
                      keyed={(g) =>
                        g.kind === "epic" ? `epic:${g.epic.id}` : `ticket:${g.ticket.id}`
                      }
                    >
                      {(group) => (
                        <Show
                          when={
                            group().kind === "epic"
                              ? (group() as Extract<ReturnType<typeof group>, { kind: "epic" }>)
                              : undefined
                          }
                          fallback={
                            <TicketBoardCard
                              ticket={
                                (group() as Extract<ReturnType<typeof group>, { kind: "ticket" }>)
                                  .ticket
                              }
                              board={props}
                              draggingID={draggingID}
                              needsYou={needsYou}
                              setDraggingID={setDraggingID}
                            />
                          }
                        >
                          {(v) => (
                            <EpicFolderCard
                              epic={v().epic}
                              tickets={v().tickets}
                              ticketsIncomplete={props.ticketsIncomplete}
                              onOpen={props.onEpic}
                            />
                          )}
                        </Show>
                      )}
                    </For>
                    <Show when={stage.id === "ideas"}>
                      <For each={emptyRoots()} keyed={(e) => e.id}>
                        {(e) => (
                          <EpicFolderCard
                            epic={e()}
                            tickets={[]}
                            ticketsIncomplete={props.ticketsIncomplete}
                            onOpen={props.onEpic}
                          />
                        )}
                      </For>
                      <Show
                        when={
                          !props.tickets.length && !props.epics.length && !props.ticketsIncomplete
                        }
                      >
                        <p class="lane-empty m-0 px-1 py-2 text-sm text-ink-muted" role="status">
                          {t("tickets.boardEmpty")}
                        </p>
                      </Show>
                      <Show when={props.canCreateEpic !== false}>
                        <button
                          type="button"
                          class="workspace-action board-new-epic mt-1 gap-1.5 border border-dashed border-line-default bg-chrome px-3 text-ink [&_svg]:size-4"
                          disabled={props.pending}
                          onClick={() => setCreatingEpic(true)}
                        >
                          <Icon name="plus" />
                          <span>{t("tickets.epicEditorNewTitle")}</span>
                        </button>
                      </Show>
                    </Show>
                  </div>
                </section>
              );
            }}
          </For>
        </div>
      </Show>
      <Dialog open={Boolean(selected())} onOpenChange={(next) => !next && props.onEpic("")}>
        <DialogBackdrop />
        <DialogContent
          class="epic-folder glass-window box-border max-h-[min(80vh,720px)] w-[min(920px,calc(100vw-48px))] overflow-auto rounded-xl p-6 max-[760px]:p-4"
          aria-labelledby="epic-folder-title"
        >
          <Show when={selected()}>
            {(epic) => (
              <>
                <header class="epic-folder-heading flex flex-col items-start gap-1.5">
                  <Show when={props.epics.find((p) => p.id === epic().parentId)}>
                    {(parent) => (
                      <button
                        type="button"
                        class="epic-folder-breadcrumb inline-flex min-h-[24px] items-center gap-1 rounded-pill border border-line-subtle px-2.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink"
                        onClick={() => props.onEpic(parent().id)}
                      >
                        <span aria-hidden="true">↑</span>
                        <span>{parent().title}</span>
                      </button>
                    )}
                  </Show>
                  <div class="flex w-full flex-wrap items-start justify-between gap-2.5">
                    <div class="min-w-0 flex-1">
                      <h2
                        id="epic-folder-title"
                        class="m-0 mb-0.5 text-xl font-semibold [overflow-wrap:anywhere]"
                      >
                        {epic().title}
                      </h2>
                      <span class="epic-progress text-xs text-ink-muted">
                        {t("tickets.epicProgressDone", {
                          done: members().filter((tk) => tk.state === "done").length,
                          total: members().length,
                        })}
                      </span>
                    </div>
                    <div class="inline-flex flex-none items-center gap-1.5">
                      <button
                        type="button"
                        class="workspace-action h-[30px] rounded-pill border border-line-subtle px-2.5 text-xs font-medium text-ink-muted hover:text-ink"
                        aria-label={t("tickets.epicEditorEditTitle")}
                        disabled={props.pending}
                        onClick={() => setEditing(true)}
                      >
                        {t("common.edit")}
                      </button>
                      <button
                        type="button"
                        class="bare-icon inline-grid size-[30px] place-items-center rounded-full border border-line-subtle text-ink-muted hover:text-ink"
                        aria-label={t("tickets.epicCloseAria")}
                        title={t("tickets.epicCloseAria")}
                        onClick={() => props.onEpic("")}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  </div>
                </header>
                <Show when={epic().description}>
                  <p class="mt-2 mb-0 max-w-[65ch] text-sm text-ink-muted [overflow-wrap:anywhere]">
                    {epic().description}
                  </p>
                </Show>
                <div class="epic-folder-grid mt-4 flex flex-wrap justify-center gap-3 [&>.epic-stack]:m-0 [&>.epic-stack]:flex-[0_1_17rem] [&>.ticket-card]:m-0 [&>.ticket-card]:flex-[0_1_17rem]">
                  <For
                    each={props.epics.filter((c) => c.parentId === epic().id)}
                    keyed={(c) => c.id}
                  >
                    {(child) => (
                      <EpicFolderCard
                        epic={child()}
                        tickets={members().filter(
                          (tk) =>
                            tk.epicId && epicFamilyIds(props.epics, child().id).has(tk.epicId),
                        )}
                        ticketsIncomplete={props.ticketsIncomplete}
                        onOpen={props.onEpic}
                      />
                    )}
                  </For>
                  <For
                    each={[...boardStages.map((s) => s.id), "history"].flatMap((st) =>
                      members().filter((tk) => tk.epicId === epic().id && props.stage(tk) === st),
                    )}
                    keyed={(tk) => tk.id}
                  >
                    {(ticket) => (
                      <TicketBoardCard
                        ticket={ticket()}
                        showStatus
                        board={props}
                        draggingID={draggingID}
                        needsYou={needsYou}
                        setDraggingID={setDraggingID}
                      />
                    )}
                  </For>
                  <Show
                    when={!members().length && !props.epics.some((c) => c.parentId === epic().id)}
                  >
                    <p class="m-0 text-center text-sm text-ink-muted">{t("tickets.epicEmpty")}</p>
                  </Show>
                </div>
              </>
            )}
          </Show>
        </DialogContent>
      </Dialog>
      <Show when={creatingEpic() || (editing() && selected())}>
        <EpicEditor
          current={creatingEpic() ? undefined : selected()}
          epics={props.epics}
          pending={props.pending}
          onClose={() => {
            setCreatingEpic(false);
            setEditing(false);
          }}
          onSave={async (input) => {
            if (await props.onSaveEpic(input, creatingEpic() ? undefined : selected())) {
              setCreatingEpic(false);
              setEditing(false);
            }
          }}
        />
      </Show>
    </>
  );
}
