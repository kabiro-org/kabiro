import { createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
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
import type { InboxItem } from "../inbox/contracts";
import { navigateKeyboardList, scopedSignal } from "../local-draft";
import type { Epic } from "../projects/contracts";
import type { Ticket } from "./contracts";
import { type EpicEdit, EpicEditor } from "./epic-controls";

const CARD_BASE =
  "ticket-card glass-card m-0 mb-2 grid w-full gap-1.5 px-3 py-2.5 text-left text-ink transition-[translate,scale,color,border-color,background,box-shadow,opacity] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-[var(--material-board-card-hover)] hover:shadow-card-hover active:scale-[0.985] focus-within:border-line-accent data-[dragging=true]:scale-[0.985] data-[dragging=true]:opacity-55 data-[needs-you=true]:border-[color-mix(in_srgb,var(--color-warning)_44%,var(--glass-border))]";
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
  const k = STATUS_KEYS[status as TicketBoardStatusCode];
  return k ? t(k) : status;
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
  canMoveToStage?(ticket: Ticket, target: BoardStage): boolean;
  onMoveToStage?(ticket: Ticket, target: BoardStage): void | Promise<void>;
  epicID: string;
  onEpic(id: string): void;
  onSaveEpic(input: EpicEdit, current?: Epic): Promise<boolean>;
  canCreateEpic?: boolean;
  ticketsIncomplete?: boolean;
  loadingMore?: boolean;
  onLoadMore?(): void;
  exitingTicketIDs?: ReadonlySet<string> | undefined;
};

export function TicketBoardContents(props: TicketBoardProps) {
  const [editing, setEditing] = scopedSignal(
    () => props.epicID,
    () => false,
  );
  const [creatingEpic, setCreatingEpic] = createSignal(false);
  const [draggingTicket, setDraggingTicket] = createSignal<Ticket | undefined>();
  const [hoverStage, setHoverStage] = createSignal<BoardStage | undefined>();
  let board: HTMLDivElement | undefined;
  let historyEl: HTMLDivElement | undefined;

  const BOARD_CARD_MIME = "application/x-kabiro-board-card";
  const canDragTicket = (tk: Ticket) =>
    Boolean(
      props.onMoveToStage &&
        boardStages.some((s) => props.stage(tk) !== s.id && props.canMoveToStage?.(tk, s.id)),
    );
  const isValidDropStage = (stage: BoardStage) => {
    const tk = draggingTicket();
    return Boolean(tk && props.stage(tk) !== stage && props.canMoveToStage?.(tk, stage));
  };

  onSettled(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const el = props.historyOpen ? historyEl : board;
      if (
        !el?.isConnected ||
        el.offsetParent === null ||
        document.querySelector('dialog[open], [role="dialog"], [role="menu"]')
      )
        return;
      const sel = props.historyOpen
        ? ".ticket-archive-row:not(:disabled)"
        : ".ticket-card-body:not(:disabled), .epic-stack-open:not(:disabled)";
      navigateKeyboardList(event, {
        elements: () => [...el.querySelectorAll<HTMLElement>(sel)],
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
    for (const i of props.needsYouItems ?? [])
      if (
        i.ticketId &&
        (!map.has(i.ticketId) ||
          (map.get(i.ticketId)?.target !== "review" && i.target === "review"))
      )
        map.set(i.ticketId, i);
    return map;
  });
  const emptyRoots = createMemo(() => {
    const parents = new Map(props.epics.map((e) => [e.id, e.parentId]));
    const nonEmpty = new Set<string>();
    for (const tk of props.tickets)
      for (let c = tk.epicId; c && !nonEmpty.has(c) && parents.has(c); c = parents.get(c) ?? null)
        nonEmpty.add(c);
    return props.epics.filter(
      (e) => !(e.parentId && parents.has(e.parentId)) && !nonEmpty.has(e.id),
    );
  });
  const ticketsByStage = createMemo(() => {
    const b: Record<BoardStage, Ticket[]> = {
      ideas: [],
      requirements: [],
      implementation: [],
      review: [],
    };
    for (const tk of props.tickets) {
      const s = props.stage(tk);
      if (s !== "history") b[s].push(tk);
    }
    if (needsYou().size)
      for (const s of boardStages)
        b[s.id].sort((x, y) => Number(needsYou().has(y.id)) - Number(needsYou().has(x.id)));
    return b;
  });
  const openTicket = (id: string, item?: InboxItem) => {
    props.onEpic("");
    if (item && props.onOpenInboxItem) props.onOpenInboxItem(item);
    else props.onSelect(id);
  };
  const closeEditor = () => {
    setCreatingEpic(false);
    setEditing(false);
  };

  const TicketCard = (p: { ticket: Ticket; showStatus?: boolean }) => {
    const status = createMemo(() => props.status(p.ticket));
    const blockers = createMemo(() => props.blockers(p.ticket.id));
    const attention = () => needsYou().get(p.ticket.id);
    const draggable = () => canDragTicket(p.ticket);
    return (
      <article
        class={[
          CARD_BASE,
          props.selectedTicketID === p.ticket.id ? CARD_SELECTED : "",
          draggable() ? "cursor-grab active:cursor-grabbing" : "",
        ]}
        data-ticket-id={p.ticket.id}
        data-needs-you={attention() ? "true" : undefined}
        data-dragging={draggingTicket()?.id === p.ticket.id ? "true" : undefined}
        data-exiting={props.exitingTicketIDs?.has(p.ticket.id) ? "true" : undefined}
        draggable={draggable() ? "true" : "false"}
        onDragStart={(e) => {
          if (!draggable()) return;
          e.stopPropagation();
          e.dataTransfer?.setData(BOARD_CARD_MIME, p.ticket.id);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
          setDraggingTicket(p.ticket);
        }}
        onDragEnd={() => {
          setDraggingTicket(undefined);
          setHoverStage(undefined);
        }}
        onContextMenu={(e) => props.onCardContextMenu?.(e, p.ticket)}
      >
        <button
          type="button"
          class="ticket-card-body grid w-full min-w-0 gap-1 border-0 bg-transparent p-0 text-left text-inherit [overflow-wrap:anywhere] focus-visible:outline-none"
          disabled={props.pending}
          onPointerEnter={() => props.onPrefetchTicket?.(p.ticket.id)}
          onFocus={() => props.onPrefetchTicket?.(p.ticket.id)}
          onClick={() => openTicket(p.ticket.id, attention())}
        >
          <div class="ticket-card-meta flex min-w-0 items-center justify-between gap-1.5">
            <small class="font-mono text-xs text-ink-muted">{props.reference(p.ticket.id)}</small>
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
            {p.ticket.title}
          </strong>
          <Show when={p.showStatus || !HIDDEN_STATUSES.has(status())}>
            <span class="font-mono text-xs text-ink-muted">{localizeBoardStatus(status())}</span>
          </Show>
        </button>
        <Show when={blockers().length}>
          <div class="ticket-card-blockers grid gap-1 border-t border-line-subtle pt-1.5 text-xs">
            <small class="font-mono text-xs text-ink-muted">{t("tickets.blockedBy")}</small>
            <For each={blockers()} keyed={(x) => x.id}>
              {(pre) => (
                <button
                  type="button"
                  class="dependency-link min-h-0 border-0 bg-transparent p-0 text-left text-ink hover:underline"
                  disabled={props.pending}
                  onClick={() => openTicket(pre().id)}
                >
                  {pre().title}
                </button>
              )}
            </For>
          </div>
        </Show>
      </article>
    );
  };

  const EpicCard = (p: { epic: { id: string; title: string }; tickets: readonly Ticket[] }) => {
    const count = () =>
      props.ticketsIncomplete
        ? t("tickets.boardLoadedCount", { count: p.tickets.length })
        : String(p.tickets.length);
    return (
      <article class="epic-stack relative m-0 mb-2 rounded-md border border-glass-border bg-[var(--material-board-card)] [background-image:var(--glass-sheen)] [box-shadow:var(--shadow-card),0_var(--space-1)_0_calc(-1*var(--space-0-5))_var(--material-chrome),var(--glass-edge)]">
        <button
          type="button"
          class="epic-stack-open flex w-full items-start justify-between gap-2 rounded-[inherit] border-0 bg-transparent px-3 py-2 text-left text-sm text-inherit [&>span]:flex-1 [&>svg]:size-4 [&>svg]:flex-none"
          data-epic-id={p.epic.id}
          aria-label={
            p.tickets[0]
              ? t("tickets.boardOpenEpicPreviewAria", {
                  title: p.epic.title,
                  preview: p.tickets[0].title,
                  count: count(),
                })
              : t("tickets.boardOpenEpicAria", { title: p.epic.title, count: count() })
          }
          aria-haspopup="dialog"
          onClick={() => props.onEpic(p.epic.id)}
        >
          <Icon name="folder" />
          <span class="epic-stack-label grid min-w-0 gap-1 [overflow-wrap:anywhere]">
            <strong class="font-medium">{p.epic.title}</strong>
            <Show when={p.tickets[0]}>
              <span class="epic-stack-preview text-sm text-ink-muted">{p.tickets[0]?.title}</span>
            </Show>
          </span>
          <small class="text-xs text-ink-muted">{count()}</small>
        </button>
      </article>
    );
  };

  return (
    <>
      <Show
        when={!props.historyOpen}
        fallback={
          <div
            ref={historyEl}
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
                keyed={(tk) => tk.id}
                fallback={
                  <p
                    class="ticket-archive-empty m-0 px-2 py-4 text-sm text-ink-muted"
                    role="status"
                  >
                    {t("tickets.boardNoArchivedTickets")}
                  </p>
                }
              >
                {(tk) => (
                  <button
                    type="button"
                    class="ticket-archive-row grid w-full grid-cols-[6.5rem_minmax(0,1fr)_auto] items-center gap-3 rounded-xs border-0 bg-transparent p-2 text-left hover:bg-accent"
                    disabled={props.pending}
                    onClick={() => props.onSelect(tk().id)}
                  >
                    <small class="font-mono text-xs text-ink-muted">
                      {props.reference(tk().id)}
                    </small>
                    <strong class="min-w-0 text-md font-normal [overflow-wrap:anywhere]">
                      {tk().title}
                    </strong>
                    <span class="whitespace-nowrap rounded-xs bg-code px-2 py-1 font-mono text-xs text-ink-muted">
                      {localizeBoardStatus(props.status(tk()))}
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
          class="board board-enter mx-auto grid min-h-0 w-[min(1240px,100%)] flex-1 grid-cols-[repeat(var(--board-stage-count),minmax(0,1fr))] gap-3 border-0 px-6 pt-3 pb-2 @max-[900px]/board:grid-cols-2 @max-[540px]/board:grid-cols-1 max-[760px]:grid-cols-[repeat(var(--board-stage-count),min(320px,calc(100vw-44px)))] max-[760px]:overflow-x-auto max-[760px]:px-3 max-[760px]:snap-x max-[760px]:snap-mandatory"
          data-drag-active={draggingTicket() ? "true" : undefined}
          {...(props.tickets.length || props.epics.length
            ? {}
            : { tabindex: 0, role: "group" as const, "aria-label": t("desktop.boardStagesAria") })}
          style={{ "--board-stage-count": boardStages.length }}
        >
          <For each={boardStages}>
            {(stage) => {
              const stageTickets = () => ticketsByStage()[stage.id];
              const groups = createMemo(() => boardGroups(stageTickets(), props.epics));
              const validTarget = () => isValidDropStage(stage.id);
              const hovered = () => validTarget() && hoverStage() === stage.id;
              return (
                <section
                  class={[
                    "lane flex min-h-0 min-w-0 flex-col rounded-lg border border-transparent p-1.5 transition-[background-color,border-color,box-shadow] duration-[var(--duration-fast)] ease-standard max-[760px]:snap-start",
                    hovered()
                      ? "border-river-deep bg-[color-mix(in_srgb,var(--color-river-deep)_14%,var(--material-chrome))] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-river-deep)_28%,transparent)] [backdrop-filter:blur(12px)]"
                      : validTarget()
                        ? "border-dashed border-glass-border-strong bg-[color-mix(in_srgb,var(--material-chrome)_22%,transparent)] [backdrop-filter:blur(6px)]"
                        : "",
                  ]}
                  aria-label={t(STAGE_KEYS[stage.id])}
                  aria-describedby={`lane-count-${stage.id}`}
                  data-drop-target={validTarget() ? "true" : undefined}
                  data-drop-hover={hovered() ? "true" : undefined}
                  onDragOver={(e) => {
                    if (!validTarget()) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                    if (hoverStage() !== stage.id) setHoverStage(stage.id);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      if (hoverStage() === stage.id) setHoverStage(undefined);
                    }
                  }}
                  onDrop={(e) => {
                    const tk = draggingTicket();
                    setDraggingTicket(undefined);
                    setHoverStage(undefined);
                    if (!tk || !props.canMoveToStage?.(tk, stage.id)) return;
                    e.preventDefault();
                    e.stopPropagation();
                    void props.onMoveToStage?.(tk, stage.id);
                  }}
                >
                  <header class="lane-heading glass-chrome relative z-[2] mb-2 inline-flex min-h-7 w-fit max-w-full flex-none items-center gap-1.5 rounded-pill px-2.5 py-1 text-xs font-semibold uppercase tracking-[0.06em] text-ink shadow-control">
                    <h2 class="m-0 inline-flex items-center [font:inherit]">
                      {t(STAGE_KEYS[stage.id])}
                    </h2>
                    <span
                      class="lane-count inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1 font-mono text-xs text-ink-muted"
                      aria-hidden="true"
                    >
                      {stageTickets().length}
                    </span>
                    <Show when={stage.id === "ideas" && props.onCreateTicket}>
                      <button
                        type="button"
                        class="lane-add-ticket glass-lift ml-0.5 inline-grid size-5 min-h-0 min-w-0 cursor-pointer place-items-center rounded-full border border-line-accent/40 bg-accent p-0 text-river-deep hover:not-disabled:bg-river-deep hover:not-disabled:text-ink-inverse [&_svg]:size-3"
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
                  <div class="lane-tickets -mx-4 my-0 min-h-0 flex-1 overflow-y-auto px-4 pt-1.5 pb-24 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-36px),transparent)]">
                    <For
                      each={groups()}
                      keyed={(g) =>
                        g.kind === "epic" ? `epic:${g.epic.id}` : `ticket:${g.ticket.id}`
                      }
                    >
                      {(group) =>
                        untrack(group).kind === "epic" ? (
                          <EpicCard
                            epic={
                              (group() as Extract<ReturnType<typeof group>, { kind: "epic" }>).epic
                            }
                            tickets={
                              (group() as Extract<ReturnType<typeof group>, { kind: "epic" }>)
                                .tickets
                            }
                          />
                        ) : (
                          <TicketCard
                            ticket={
                              (group() as Extract<ReturnType<typeof group>, { kind: "ticket" }>)
                                .ticket
                            }
                          />
                        )
                      }
                    </For>
                    <Show when={stage.id === "ideas"}>
                      <For each={emptyRoots()} keyed={(e) => e.id}>
                        {(e) => <EpicCard epic={e()} tickets={[]} />}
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
            {(epic) => {
              const children = () => props.epics.filter((c) => c.parentId === epic().id);
              const direct = () =>
                [...boardStages.map((s) => s.id), "history"].flatMap((st) =>
                  members().filter((tk) => tk.epicId === epic().id && props.stage(tk) === st),
                );
              return (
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
                    <For each={children()} keyed={(c) => c.id}>
                      {(child) => (
                        <EpicCard
                          epic={child()}
                          tickets={members().filter(
                            (tk) =>
                              tk.epicId && epicFamilyIds(props.epics, child().id).has(tk.epicId),
                          )}
                        />
                      )}
                    </For>
                    <For each={direct()} keyed={(tk) => tk.id}>
                      {(tk) => <TicketCard ticket={tk()} showStatus />}
                    </For>
                    <Show when={!members().length && !children().length}>
                      <p class="m-0 text-center text-sm text-ink-muted">{t("tickets.epicEmpty")}</p>
                    </Show>
                  </div>
                </>
              );
            }}
          </Show>
        </DialogContent>
      </Dialog>
      <Show when={creatingEpic() || (editing() && selected())}>
        <EpicEditor
          current={creatingEpic() ? undefined : selected()}
          epics={props.epics}
          pending={props.pending}
          onClose={closeEditor}
          onSave={async (input) => {
            if (await props.onSaveEpic(input, creatingEpic() ? undefined : selected()))
              closeEditor();
          }}
        />
      </Show>
    </>
  );
}
