import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { boardGroups } from "#domain/interface/board-groups";
import { type BoardStage, boardStages } from "#domain/interface/ticket-board";
import type { PrerequisiteView } from "#domain/ticket/dependency";
import { epicFamilyIds } from "#domain/ticket/epic";
import type { Ticket } from "../change/contracts";
import { formatNumber, formatPlural, type TranslationKey, t } from "../i18n/client";
import { Icon } from "../icon";
import type { InboxItem } from "../inbox/contracts";
import type { Epic } from "../projects/contracts";
import { Dialog, DialogBackdrop, DialogContent } from "../ui/dialog";
import { type EpicEdit, EpicEditor } from "./epic-controls";

const BOARD_STAGE_KEYS: Readonly<Record<BoardStage, TranslationKey>> = {
  ideas: "tickets.stageIdeas",
  requirements: "tickets.stageRequirements",
  implementation: "tickets.stageImplementation",
  review: "tickets.stageReview",
};

const BOARD_STATUS_KEYS: Readonly<Record<string, TranslationKey>> = {
  Delivered: "tickets.statusDelivered",
  Cancelled: "tickets.statusCancelled",
  Completed: "tickets.statusCompleted",
  Delivering: "tickets.statusDelivering",
  Cancelling: "tickets.statusCancelling",
  "Review needs attention": "tickets.statusReviewNeedsAttention",
  "Preparing independent review": "tickets.statusPreparingReview",
  "Independent review": "tickets.statusIndependentReview",
  "Change starting": "tickets.statusChangeStarting",
  "Change failed": "tickets.statusChangeFailed",
  "Needs attention": "tickets.statusNeedsAttention",
  Implementation: "tickets.statusImplementation",
  "Implementation paused": "tickets.statusImplementationPaused",
  Stopped: "tickets.statusStopped",
  Verified: "tickets.statusVerified",
  "Verification failed": "tickets.statusVerificationFailed",
  "Verification running": "tickets.statusVerificationRunning",
  "Verification starting": "tickets.statusVerificationStarting",
  "Verification pending": "tickets.statusVerificationPending",
  Requirements: "tickets.statusRequirements",
  Idea: "tickets.statusIdea",
};

export function localizeBoardStatus(status: string): string {
  const key = BOARD_STATUS_KEYS[status];
  return key ? t(key) : status;
}

function needsYouCta(item: InboxItem): string {
  if (item.target === "review" || item.target === "ticket") return t("tickets.ctaReview");
  if (item.target === "coding") return t("tickets.ctaCheckBuild");
  return t("tickets.ctaReply");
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
  const [editingTitle, setEditingTitle] = createSignal(false);
  const [titleDraft, setTitleDraft] = createSignal("");
  const [creatingEpic, setCreatingEpic] = createSignal(false);
  const [draggingTicketID, setDraggingTicketID] = createSignal<string | undefined>(undefined);
  const [impactedTicketIDs, setImpactedTicketIDs] = createSignal<ReadonlySet<string>>(new Set());
  let stagesHydrated = false;
  const knownStages = new Map<string, BoardStage | "history">();
  const impactTimers = new Map<string, ReturnType<typeof setTimeout>>();
  onCleanup(() => {
    for (const timer of impactTimers.values()) clearTimeout(timer);
    impactTimers.clear();
  });
  function triggerCardImpact(ticketID: string) {
    const existingTimer = impactTimers.get(ticketID);
    if (existingTimer) clearTimeout(existingTimer);
    setImpactedTicketIDs((previous) => {
      if (previous.has(ticketID)) return previous;
      return new Set([...previous, ticketID]);
    });
    impactTimers.set(
      ticketID,
      setTimeout(() => {
        impactTimers.delete(ticketID);
        setImpactedTicketIDs((previous) => {
          if (!previous.has(ticketID)) return previous;
          const next = new Set(previous);
          next.delete(ticketID);
          return next;
        });
      }, 450),
    );
  }
  createEffect(
    () =>
      ({
        entries: props.tickets.map((ticket) => [ticket.id, props.stage(ticket)] as const),
        incomplete: Boolean(props.ticketsIncomplete),
      }) as const,
    ({ entries, incomplete }) => {
      if (!stagesHydrated) {
        if (entries.length === 0 && incomplete) return;
        for (const [id, stage] of entries) knownStages.set(id, stage);
        stagesHydrated = true;
        return;
      }
      // Treat a full disjoint replacement (e.g. switching projects) as a fresh baseline.
      if (
        knownStages.size > 0 &&
        entries.length > 1 &&
        entries.every(([id]) => !knownStages.has(id))
      ) {
        knownStages.clear();
        for (const [id, stage] of entries) knownStages.set(id, stage);
        return;
      }
      const nextIDs = new Set<string>();
      for (const [id, stage] of entries) {
        nextIDs.add(id);
        const previousStage = knownStages.get(id);
        if (previousStage === undefined || previousStage !== stage) {
          triggerCardImpact(id);
        }
        knownStages.set(id, stage);
      }
      for (const id of [...knownStages.keys()]) {
        if (!nextIDs.has(id)) knownStages.delete(id);
      }
    },
  );
  const selected = () => props.epics.find((epic) => epic.id === props.epicID);
  const family = () => epicFamilyIds(props.epics, props.epicID);
  const members = () =>
    props.tickets.filter((ticket) => ticket.epicId && family().has(ticket.epicId));
  const needsYouByTicketID = createMemo(() => {
    const map = new Map<string, InboxItem>();
    for (const item of props.needsYouItems ?? []) {
      if (!item.ticketId) continue;
      const existing = map.get(item.ticketId);
      // Prioritize review CTA for review items so cards in REVIEW show "Review →".
      if (!existing || (existing.target !== "review" && item.target === "review")) {
        map.set(item.ticketId, item);
      }
    }
    return map;
  });
  let board: HTMLDivElement | undefined;
  let dialogContent: HTMLDivElement | undefined;
  let titleInput: HTMLInputElement | undefined;
  let savingTitle = false;
  let cancellingTitle = false;
  let opener: HTMLElement | undefined;
  let openerEpicID = "";
  let newEpicOpener: HTMLElement | undefined;
  const close = () => props.onEpic("");
  const startTitleEdit = (current: Epic) => {
    if (props.pending) return;
    cancellingTitle = false;
    savingTitle = false;
    setTitleDraft(current.title);
    setEditingTitle(true);
    queueMicrotask(() => {
      titleInput?.focus({ preventScroll: true });
      titleInput?.select();
    });
  };
  const cancelTitleEdit = () => {
    cancellingTitle = true;
    setEditingTitle(false);
  };
  const commitTitleEdit = async (current: Epic) => {
    if (cancellingTitle || savingTitle || !editingTitle()) return;
    const nextTitle = titleDraft().trim();
    setEditingTitle(false);
    if (!nextTitle || nextTitle === current.title) return;
    savingTitle = true;
    try {
      await props.onSaveEpic(
        {
          title: nextTitle,
          description: current.description,
          parentId: current.parentId,
        },
        current,
      );
    } finally {
      savingTitle = false;
    }
  };
  const open = (id: string, element: HTMLElement) => {
    if (!selected()) {
      opener = element;
      openerEpicID = id;
    }
    props.onEpic(id);
  };
  createEffect(
    () => selected()?.id,
    (id) => {
      setEditing(false);
      setEditingTitle(false);
      if (id) {
        openerEpicID ||= id;
        opener ??=
          document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
        queueMicrotask(() => {
          if (selected()?.id !== id || !dialogContent) return;
          dialogContent.scrollTop = 0;
          (
            dialogContent.querySelector<HTMLElement>(".epic-folder-content button") ??
            dialogContent.querySelector<HTMLElement>(".epic-folder-actions button:last-child")
          )?.focus({ preventScroll: true });
        });
      } else {
        const target = opener?.isConnected
          ? opener
          : board?.querySelector<HTMLButtonElement>(`[data-epic-id="${CSS.escape(openerEpicID)}"]`);
        target?.focus({ preventScroll: true });
        opener = undefined;
        openerEpicID = "";
      }
    },
  );
  // Linear keyboard triage: J/K step cleanly across visible board cards, Enter opens the focused card.
  createEffect(
    () => props.historyOpen,
    (historyOpen) => {
      if (historyOpen || typeof window === "undefined") return;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
        if (event.key !== "j" && event.key !== "k" && event.key !== "Escape") return;
        if (!board?.isConnected || board.offsetParent === null) return;
        if (document.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return;
        const target = event.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable)
        ) {
          return;
        }
        const cards = [
          ...board.querySelectorAll<HTMLButtonElement>(".ticket-card-body:not(:disabled)"),
        ];
        if (cards.length === 0) return;
        const active = document.activeElement as HTMLButtonElement | null;
        const index = active ? cards.indexOf(active) : -1;
        if (event.key === "Escape") {
          if (index >= 0) {
            event.preventDefault();
            active?.blur();
          }
          return;
        }
        event.preventDefault();
        const nextIndex =
          event.key === "j"
            ? index < 0
              ? 0
              : (index + 1) % cards.length
            : index < 0
              ? cards.length - 1
              : (index - 1 + cards.length) % cards.length;
        const nextCard = cards[nextIndex];
        nextCard?.focus({ preventScroll: false });
        nextCard?.scrollIntoView({ block: "nearest", inline: "nearest" });
      };
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    },
  );
  const Card = (input: { ticket: Ticket; showStatus?: boolean }) => {
    const attentionItem = () => needsYouByTicketID().get(input.ticket.id);
    const openCard = () => {
      close();
      const attention = attentionItem();
      if (attention && props.onOpenInboxItem) {
        props.onOpenInboxItem(attention);
        return;
      }
      props.onSelect(input.ticket.id);
    };
    return (
      <article
        class={`ticket-card glass-card m-0 mb-2 grid w-full gap-1.5 px-3 py-2.5 text-left text-ink transition-[translate,scale,color,border-color,background,box-shadow,opacity] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-card-hover hover:shadow-card-hover focus-within:border-line-accent focus-within:bg-card-hover focus-within:shadow-card-hover data-[dragging=true]:scale-[0.985] data-[dragging=true]:opacity-55 data-[needs-you=true]:border-[color-mix(in_srgb,var(--color-warning)_44%,var(--glass-border))] data-[needs-you=true]:[box-shadow:var(--shadow-card),0_0_0_1px_color-mix(in_srgb,var(--color-warning)_18%,transparent)] data-[needs-you=true]:hover:border-[color-mix(in_srgb,var(--color-warning)_56%,var(--line-accent))] data-[needs-you=true]:hover:[box-shadow:var(--shadow-card-hover),0_0_0_2px_color-mix(in_srgb,var(--color-warning)_22%,transparent)] data-[needs-you=true]:focus-within:border-[color-mix(in_srgb,var(--color-warning)_56%,var(--line-accent))] data-[needs-you=true]:focus-within:[box-shadow:var(--shadow-card-hover),0_0_0_2px_color-mix(in_srgb,var(--color-warning)_22%,transparent)] has-[.ticket-card-body:focus-visible]:border-focus has-[.ticket-card-body:focus-visible]:[box-shadow:0_0_0_2px_color-mix(in_srgb,var(--color-focus)_36%,transparent),0_6px_18px_rgb(20_26_22/14%)]${props.selectedTicketID === input.ticket.id ? " selected border-line-accent bg-card-hover shadow-card-hover data-[needs-you=true]:border-[color-mix(in_srgb,var(--color-warning)_56%,var(--line-accent))] data-[needs-you=true]:[box-shadow:var(--shadow-card-hover),0_0_0_2px_color-mix(in_srgb,var(--color-warning)_22%,transparent)]" : ""}`}
        data-ticket-id={input.ticket.id}
        data-needs-you={attentionItem() ? "true" : undefined}
        data-dragging={draggingTicketID() === input.ticket.id ? "true" : undefined}
        data-impact={impactedTicketIDs().has(input.ticket.id) ? "accent" : undefined}
        data-exiting={props.exitingTicketIDs?.has(input.ticket.id) ? "true" : undefined}
        draggable={props.onCardDragStart ? "true" : "false"}
        onDragStart={(event) => {
          setDraggingTicketID(input.ticket.id);
          props.onCardDragStart?.(event, input.ticket);
        }}
        onDragEnd={() => {
          setDraggingTicketID(undefined);
        }}
        onContextMenu={(event) => props.onCardContextMenu?.(event, input.ticket)}
      >
        <button
          type="button"
          class="ticket-card-body grid w-full min-w-0 gap-1 border-0 bg-transparent p-0 text-left text-inherit [overflow-wrap:anywhere] hover:not-disabled:bg-transparent focus-visible:outline-none"
          disabled={props.pending}
          onClick={openCard}
        >
          <div class="ticket-card-meta flex min-w-0 items-center justify-between gap-1.5">
            <small class="font-mono text-xs font-normal text-ink-muted">
              {props.reference(input.ticket.id)}
            </small>
            <Show when={attentionItem()}>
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
            {input.ticket.title}
          </strong>
          <Show
            when={
              input.showStatus ||
              !["Idea", "Requirements", "Implementation"].includes(props.status(input.ticket))
            }
          >
            <span class="font-mono text-xs font-normal text-ink-muted">
              {localizeBoardStatus(props.status(input.ticket))}
            </span>
          </Show>
        </button>
        <Show when={props.blockers(input.ticket.id).length}>
          <div class="ticket-card-blockers grid gap-1 border-t border-line-subtle pt-1.5 text-xs">
            <small class="font-mono text-xs font-normal text-ink-muted">
              {t("tickets.blockedBy")}
            </small>
            <For each={props.blockers(input.ticket.id)}>
              {(prerequisite) => (
                <button
                  type="button"
                  class="dependency-link min-h-0 min-w-0 border-0 bg-transparent p-0 text-left text-ink [overflow-wrap:anywhere] hover:bg-transparent hover:underline"
                  disabled={props.pending}
                  onClick={() => {
                    close();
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
  };
  const Folder = (input: { epic: { id: string; title: string }; tickets: readonly Ticket[] }) => {
    const countText = () =>
      props.ticketsIncomplete
        ? t("tickets.boardLoadedCount", { count: input.tickets.length })
        : String(input.tickets.length);
    return (
      <article class="epic-stack relative m-0 mb-2 rounded-md border border-[color-mix(in_srgb,var(--line-subtle)_90%,rgb(255_255_255/40%))] bg-card [background-image:var(--glass-sheen)] [backdrop-filter:var(--backdrop-card)] [box-shadow:0_4px_16px_rgb(20_26_22/10%),0_var(--space-1)_0_calc(-1*var(--space-0-5))_var(--material-chrome),inset_0_1px_rgb(255_255_255/72%)] focus-within:border-line-accent focus-within:bg-card-hover focus-within:shadow-card-hover has-[.epic-stack-open:hover]:border-line-accent has-[.epic-stack-open:hover]:bg-window has-[.epic-stack-open:hover]:[box-shadow:0_8px_22px_rgb(25_32_27/9%),0_var(--space-1)_0_calc(-1*var(--space-0-5))_var(--material-chrome),inset_0_1px_rgb(255_255_255/74%)]">
        <button
          type="button"
          class="epic-stack-open flex w-full items-start justify-between gap-2 rounded-[inherit] border-0 bg-transparent px-3 py-2 text-left text-sm text-inherit focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus [&>span]:flex-1 [&>svg]:size-4 [&>svg]:flex-none [&>svg]:fill-none [&>svg]:stroke-current [&>svg]:[stroke-width:1.5]"
          data-epic-id={input.epic.id}
          aria-label={
            input.tickets[0]
              ? t("tickets.boardOpenEpicPreviewAria", {
                  title: input.epic.title,
                  preview: input.tickets[0].title,
                  count: countText(),
                })
              : t("tickets.boardOpenEpicAria", {
                  title: input.epic.title,
                  count: countText(),
                })
          }
          aria-haspopup="dialog"
          onClick={(event) => open(input.epic.id, event.currentTarget)}
        >
          <Icon name="folder" />
          <span class="epic-stack-label grid min-w-0 gap-1 [overflow-wrap:anywhere]">
            <strong class="font-medium">{input.epic.title}</strong>{" "}
            <Show when={input.tickets[0]}>
              <span class="epic-stack-preview text-sm text-ink-muted">
                {input.tickets[0]?.title}
              </span>
            </Show>
          </span>{" "}
          <small class="text-xs text-ink-muted">{countText()}</small>
        </button>
      </article>
    );
  };
  const emptyRoots = () =>
    props.epics.filter((epic) => {
      if (epic.parentId && props.epics.some((parent) => parent.id === epic.parentId)) return false;
      const ids = epicFamilyIds(props.epics, epic.id);
      return !props.tickets.some((ticket) => ticket.epicId && ids.has(ticket.epicId));
    });
  return (
    <>
      <Show
        when={!props.historyOpen}
        fallback={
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
          class="board board-enter mx-auto grid min-h-0 w-[min(1240px,100%)] flex-1 grid-cols-[repeat(var(--board-stage-count),minmax(0,1fr))] gap-3 border-0 px-6 pt-4 pb-20 transition-opacity duration-[var(--duration-normal)] ease-standard animate-[board-enter_var(--duration-normal)_var(--ease-enter)] max-[960px]:gap-2 max-[960px]:px-4 max-[960px]:pt-2.5 max-[960px]:pb-4 max-[760px]:grid-cols-[repeat(var(--board-stage-count),min(320px,calc(100vw-44px)))] max-[760px]:gap-2 max-[760px]:overflow-x-auto max-[760px]:[overscroll-behavior-inline:contain] max-[760px]:px-3 max-[760px]:pt-2 max-[760px]:pb-4 max-[760px]:snap-x max-[760px]:snap-mandatory max-[760px]:[scrollbar-width:none] max-[760px]:[&::-webkit-scrollbar]:hidden"
          data-drag-active={draggingTicketID() ? "true" : undefined}
          // An empty board still scrolls sideways on a phone, so keyboard users must reach it.
          {...(props.tickets.length || props.epics.length
            ? {}
            : { tabindex: 0, role: "group" as const, "aria-label": t("tickets.boardStagesAria") })}
          style={{ "--board-stage-count": boardStages.length }}
        >
          <For each={boardStages}>
            {(stage) => {
              const tickets = () => {
                const attention = needsYouByTicketID();
                const stageTickets = props.tickets.filter(
                  (ticket) => props.stage(ticket) === stage.id,
                );
                if (attention.size === 0) return stageTickets;
                return [...stageTickets].sort(
                  (a, b) => Number(attention.has(b.id)) - Number(attention.has(a.id)),
                );
              };
              return (
                <section
                  class="lane flex min-h-0 min-w-0 flex-col overflow-visible rounded-lg border border-transparent bg-transparent p-1.5 shadow-none backdrop-blur-none transition-[background,border-color,box-shadow] duration-[var(--duration-fast)] ease-standard max-[760px]:snap-start max-[760px]:snap-always"
                  aria-label={stage.id}
                  aria-describedby={`lane-count-${stage.id}`}
                >
                  <header class="lane-heading glass-chrome relative z-[2] mb-2 box-border inline-flex min-h-[26px] w-fit max-w-full flex-none items-center gap-1.5 rounded-pill px-2.5 py-1 text-[11px] font-semibold uppercase leading-[1.2] tracking-[0.06em] text-ink">
                    <h2 class="m-0 inline-flex min-h-0 items-center rounded-none bg-transparent p-0 [font:inherit] leading-[inherit] tracking-[inherit] backdrop-blur-none">
                      {t(BOARD_STAGE_KEYS[stage.id])}
                    </h2>
                    <Show when={tickets().length > 0}>
                      <span
                        class="lane-count inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1 font-mono text-[10px] font-medium leading-none tracking-normal text-ink-muted"
                        aria-hidden="true"
                      >
                        {tickets().length}
                      </span>
                    </Show>
                    <Show when={stage.id === "ideas" && props.onCreateTicket}>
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
                  <span class="sr-only" id={`lane-count-${stage.id}`}>
                    {formatPlural(tickets().length, {
                      one: "tickets.boardTicketCountOne",
                      other: "tickets.boardTicketCountOther",
                    })}
                  </span>
                  <div class="lane-tickets -mx-4 my-0 min-h-0 flex-1 overflow-y-auto [overscroll-behavior-block:contain] px-4 pt-1.5 pb-6">
                    <For
                      each={boardGroups(tickets(), props.epics)}
                      keyed={(group) =>
                        group.kind === "epic"
                          ? `epic:${group.epic.id}`
                          : `ticket:${group.ticket.id}`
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
                              <Show when={ticket()}>{(value) => <Card ticket={value()} />}</Show>
                            }
                          >
                            {(value) => <Folder epic={value().epic} tickets={value().tickets} />}
                          </Show>
                        );
                      }}
                    </For>
                    <Show when={stage.id === "ideas"}>
                      <For each={emptyRoots()} keyed={(epic) => epic.id}>
                        {(epic) => <Folder epic={epic()} tickets={[]} />}
                      </For>
                    </Show>
                    <Show
                      when={
                        stage.id === "ideas" &&
                        !props.tickets.length &&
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
                    <Show when={stage.id === "ideas" && props.canCreateEpic !== false}>
                      <button
                        type="button"
                        class="workspace-action board-new-epic mt-1 gap-1.5 border border-dashed border-line-default bg-chrome px-3 text-ink [backdrop-filter:var(--backdrop-chrome)] [&_svg]:size-4 [&_svg]:flex-none [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:[stroke-width:1.6] [&_svg]:[stroke-linecap:round] [&_svg]:[stroke-linejoin:round]"
                        disabled={props.pending}
                        onClick={(event) => {
                          newEpicOpener = event.currentTarget;
                          setCreatingEpic(true);
                        }}
                      >
                        <Icon name="plus" />
                        <span>{t("tickets.epicEditorNewTitle")}</span>
                      </button>
                    </Show>
                  </div>
                </section>
              );
            }}
          </For>
        </div>
      </Show>
      <Dialog
        open={Boolean(selected())}
        dismissible={!editingTitle()}
        onDismissAttempt={(details) => {
          if (editingTitle() && details.reason === "escape-key") {
            cancelTitleEdit();
          }
        }}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogBackdrop />
        <DialogContent
          ref={dialogContent}
          class="epic-folder glass-window box-border max-h-[min(80vh,720px)] w-[min(920px,calc(100vw-48px))] overflow-auto overscroll-contain rounded-xl p-6 max-[760px]:max-h-[calc(100dvh-var(--space-4))] max-[760px]:w-[calc(100vw-var(--space-4))] max-[760px]:p-4 [&_.ticket-card-body:focus-visible]:outline-none [&_.ticket-card:has(.ticket-card-body:focus-visible)]:outline-2 [&_.ticket-card:has(.ticket-card-body:focus-visible)]:outline-offset-2 [&_.ticket-card:has(.ticket-card-body:focus-visible)]:outline-focus"
          aria-labelledby="epic-folder-title"
          finalFocus="none"
        >
          <Show when={selected()}>
            {(epic) => (
              <>
                <header class="epic-folder-heading flex flex-col items-start gap-1.5">
                  <Show when={props.epics.find((parent) => parent.id === epic().parentId)}>
                    {(parent) => (
                      <div class="epic-folder-parent min-w-0 pointer-coarse:[&>button]:min-h-[44px] pointer-coarse:[&>button]:min-w-[44px] [&_.workspace-action]:max-w-full [&_.workspace-action]:text-left [&_.workspace-action]:whitespace-normal [&_.workspace-action]:[overflow-wrap:anywhere]">
                        <button
                          type="button"
                          class="epic-folder-breadcrumb inline-flex min-h-[24px] max-w-full items-center gap-1 rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--material-chrome)_72%,transparent)] px-2.5 py-0.5 text-left font-sans text-xs font-medium leading-[1.2] text-ink-muted transition-[background,color,border-color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-default hover:not-disabled:bg-card-hover hover:not-disabled:text-ink"
                          onClick={() => props.onEpic(parent().id)}
                        >
                          <span aria-hidden="true">↑</span>
                          <span>{parent().title}</span>
                        </button>
                      </div>
                    )}
                  </Show>
                  <div class="epic-folder-title-row flex w-full flex-wrap items-start gap-2.5">
                    <div class="epic-folder-title min-w-0 max-w-full flex-[0_1_auto] text-left">
                      <Show
                        when={editingTitle()}
                        fallback={
                          <h2
                            id="epic-folder-title"
                            class="m-0 mb-0.5 text-xl font-semibold leading-[1.25] [overflow-wrap:anywhere]"
                          >
                            <button
                              type="button"
                              class="epic-folder-title-button -mx-1.5 -my-1 inline-block min-h-0 max-w-full cursor-text rounded-xs border border-transparent bg-transparent px-1.5 py-1 text-left [font:inherit] leading-[inherit] text-inherit [overflow-wrap:anywhere] transition-[background,border-color] duration-[var(--duration-fast)] ease-standard hover:not-disabled:border-line-subtle hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_6%,transparent)]"
                              title={t("tickets.epicRenameHint")}
                              disabled={props.pending}
                              onClick={() => startTitleEdit(epic())}
                            >
                              {epic().title}
                            </button>
                          </h2>
                        }
                      >
                        <h2
                          id="epic-folder-title"
                          class="epic-folder-title-editing m-0 mb-0.5 min-w-[min(360px,100%)] text-xl font-semibold leading-[1.25] [overflow-wrap:anywhere]"
                        >
                          <span class="sr-only">{epic().title}</span>
                          <input
                            ref={titleInput}
                            type="text"
                            class="epic-folder-title-input min-h-[34px] w-full rounded-xs border border-line-accent bg-document px-2 py-1 font-sans text-xl font-semibold leading-[1.25] text-ink shadow-focus"
                            aria-label={t("tickets.epicTitleLabel")}
                            value={titleDraft()}
                            onInput={(event) => setTitleDraft(event.currentTarget.value)}
                            onBlur={() => void commitTitleEdit(epic())}
                            onKeyDown={(event) => {
                              if (event.key === "Enter" && !event.isComposing) {
                                event.preventDefault();
                                void commitTitleEdit(epic());
                                return;
                              }
                              if (event.key === "Escape") {
                                event.preventDefault();
                                event.stopPropagation();
                                cancelTitleEdit();
                              }
                            }}
                          />
                        </h2>
                      </Show>
                      <span class="epic-progress text-xs text-ink-muted">
                        {props.ticketsIncomplete
                          ? t("tickets.epicProgressDoneLoaded", {
                              done: members().filter((ticket) => ticket.state === "done").length,
                              total: members().length,
                            })
                          : t("tickets.epicProgressDone", {
                              done: members().filter((ticket) => ticket.state === "done").length,
                              total: members().length,
                            })}
                        <Show when={members().some((ticket) => ticket.state === "cancelled")}>
                          {" · "}
                          {t("tickets.epicProgressCancelled", {
                            count: members().filter((ticket) => ticket.state === "cancelled")
                              .length,
                          })}
                        </Show>
                      </span>
                    </div>
                    <div class="epic-folder-actions inline-flex flex-none items-center gap-1.5 pt-0.5 pointer-coarse:[&>button]:min-h-[44px] pointer-coarse:[&>button]:min-w-[44px]">
                      <Show when={props.ticketsIncomplete && props.onLoadMore}>
                        <button
                          type="button"
                          class="workspace-action"
                          disabled={props.pending || props.loadingMore}
                          onClick={() => props.onLoadMore?.()}
                        >
                          {props.loadingMore
                            ? t("tickets.boardLoadingTickets")
                            : t("tickets.boardShowMoreTickets")}
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="workspace-action epic-folder-edit h-[30px] min-h-[30px] rounded-pill border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_4%,transparent)] px-2.5 text-xs font-medium text-ink-muted hover:not-disabled:border-line-default hover:not-disabled:bg-card-hover hover:not-disabled:text-ink"
                        aria-label={t("tickets.epicEditorEditTitle")}
                        disabled={props.pending}
                        onClick={() => setEditing(true)}
                      >
                        {t("common.edit")}
                      </button>
                      <button
                        type="button"
                        class="bare-icon epic-folder-close inline-grid size-[30px] min-h-[30px] min-w-[30px] place-items-center rounded-full border border-line-subtle bg-[color-mix(in_srgb,var(--color-ink)_5%,transparent)] p-0 text-ink-muted hover:not-disabled:border-line-default hover:not-disabled:bg-[color-mix(in_srgb,var(--color-ink)_10%,transparent)] hover:not-disabled:text-ink"
                        aria-label={t("tickets.epicCloseAria")}
                        title={t("tickets.epicCloseAria")}
                        onClick={close}
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  </div>
                </header>
                <Show when={epic().description}>
                  <p class="epic-folder-description mt-2 mb-0 max-w-[65ch] text-left text-sm leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere]">
                    {epic().description}
                  </p>
                </Show>
                <div class="epic-folder-content epic-folder-grid mt-4 flex flex-wrap justify-center gap-3 [&>.epic-stack]:m-0 [&>.epic-stack]:min-w-0 [&>.epic-stack]:flex-[0_1_17rem] [&>.epic-stack]:content-start [&>.ticket-card]:m-0 [&>.ticket-card]:min-w-0 [&>.ticket-card]:flex-[0_1_17rem] [&>.ticket-card]:content-start [&_.epic-stack-open]:[overflow-wrap:anywhere] [&_.ticket-card-body]:[overflow-wrap:anywhere]">
                  <For
                    each={props.epics.filter((child) => child.parentId === epic().id)}
                    keyed={(child) => child.id}
                  >
                    {(child) => (
                      <Folder
                        epic={child()}
                        tickets={members().filter(
                          (ticket) =>
                            ticket.epicId &&
                            epicFamilyIds(props.epics, child().id).has(ticket.epicId),
                        )}
                      />
                    )}
                  </For>
                  <For
                    each={[...boardStages.map((stage) => stage.id), "history"].flatMap((stage) =>
                      members().filter(
                        (ticket) => ticket.epicId === epic().id && props.stage(ticket) === stage,
                      ),
                    )}
                    keyed={(ticket) => ticket.id}
                  >
                    {(ticket) => <Card ticket={ticket()} showStatus />}
                  </For>
                  <Show
                    when={
                      !members().length &&
                      !props.epics.some((child) => child.parentId === epic().id)
                    }
                  >
                    <p class="epic-folder-empty m-0 text-center text-sm leading-[var(--leading-body)] text-ink-muted [overflow-wrap:anywhere]">
                      {props.ticketsIncomplete
                        ? t("tickets.epicEmptyLoaded")
                        : t("tickets.epicEmpty")}
                    </p>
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
