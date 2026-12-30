import { Portal } from "@solidjs/web";
import {
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js";
import {
  type BoardStage,
  boardGroups,
  boardStages,
  type TicketBoardStatusCode,
} from "#domain/interface";
import { computeEpicWaves, epicFamilyIds, type PrerequisiteView } from "#domain/ticket";
import { formatPlural, formatRelativeTime, type TranslationKey, t } from "../../app/i18n/client";
import { Button } from "../../app/ui/button";
import { Dialog, DialogBackdrop, DialogContent } from "../../app/ui/dialog";
import { Icon } from "../../app/ui/icon";
import type { TicketDeliverySummary } from "../../coding/delivery/contracts";
import { reviewMediaURL } from "../../coding/review/panel-state";
import type { InboxItem } from "../inbox/contracts";
import { navigateKeyboardList, scopedSignal } from "../local-draft";
import type { Epic } from "../projects/contracts";
import type { Ticket } from "./contracts";
import { type EpicEdit, EpicEditor } from "./epic-controls";

export const BOARD_CARD_MIME = "application/x-kabiro-board-card";
const CARD_BASE =
  "ticket-card group/card glass-card relative m-0 mb-2 grid w-full select-none gap-1.5 overflow-hidden px-3 py-2.5 text-left text-ink transition-[translate,scale,color,border-color,background,opacity] duration-[var(--duration-fast)] ease-standard hover:border-line-accent hover:bg-[var(--material-board-card-hover)] hover:shadow-card-hover active:scale-[0.985] focus-within:border-line-accent data-[dragging=true]:scale-[0.985] data-[dragging=true]:opacity-55 data-[needs-you=true]:border-[color-mix(in_srgb,var(--color-warning)_44%,var(--glass-border))] data-[related=true]:border-line-accent data-[related=true]:shadow-[var(--shadow-card-hover)]";
const CARD_SELECTED =
  " selected border-line-accent bg-[var(--material-board-card-hover)] shadow-card-hover";
const MICRO_META =
  "inline-flex flex-none items-center gap-1 text-2xs font-medium leading-none whitespace-nowrap";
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
  queued: "tickets.statusQueued",
  delivering: "common.publishing",
  "review-needs-attention": "tickets.statusReviewNeedsAttention",
  "independent-review": "tickets.statusIndependentReview",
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
const LIVE_STATUSES = new Set([
  "verification-pending",
  "verification-starting",
  "verification-running",
  "independent-review",
  "queued",
  "delivering",
]);
const FAILED_STATUSES = new Set(["verification-failed", "change-failed", "review-needs-attention"]);

export const localizeBoardStatus = (status: string): string => {
  const k = STATUS_KEYS[status as TicketBoardStatusCode];
  return k ? t(k) : status;
};

function plainSnippet(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_~>#]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  return (
    parts.length === 1
      ? (parts[0] ?? "?").slice(0, 2)
      : `${parts[0]?.[0] ?? ""}${parts.at(-1)?.[0] ?? ""}`
  ).toUpperCase();
}

function StageGlyph(props: { stage: BoardStage | "done" }) {
  return (
    <Switch
      fallback={
        <svg
          viewBox="0 0 14 14"
          class="size-3 flex-none text-ink-muted"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="7" cy="7" r="5" stroke="currentColor" stroke-width="1.35" />
          <path
            d="M4.8 7.1 6.3 8.6 9.3 5.5"
            stroke="currentColor"
            stroke-width="1.35"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      }
    >
      <Match when={props.stage === "ideas"}>
        <svg
          viewBox="0 0 14 14"
          class="size-3 flex-none text-ink-faint"
          fill="none"
          aria-hidden="true"
        >
          <circle
            cx="7"
            cy="7"
            r="5"
            stroke="currentColor"
            stroke-width="1.35"
            stroke-dasharray="2.4 2.2"
          />
        </svg>
      </Match>
      <Match when={props.stage === "requirements"}>
        <svg
          viewBox="0 0 14 14"
          class="size-3 flex-none text-ink-muted"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="7" cy="7" r="5" stroke="currentColor" stroke-width="1.35" />
        </svg>
      </Match>
      <Match when={props.stage === "implementation"}>
        <svg
          viewBox="0 0 14 14"
          class="size-3 flex-none text-ink-muted"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="7" cy="7" r="5" stroke="currentColor" stroke-width="1.35" />
          <path d="M7 2a5 5 0 0 1 0 10Z" fill="currentColor" />
        </svg>
      </Match>
      <Match when={props.stage === "review"}>
        <svg
          viewBox="0 0 14 14"
          class="size-3 flex-none text-ink-muted"
          fill="none"
          aria-hidden="true"
        >
          <circle cx="7" cy="7" r="5" stroke="currentColor" stroke-width="1.35" />
          <circle cx="7" cy="7" r="2.1" fill="currentColor" />
        </svg>
      </Match>
    </Switch>
  );
}

function EvidenceHoverBadge(props: {
  ticketId: string;
  mediaId: string | undefined;
  disabled?: boolean | undefined;
  onClick?: ((e: MouseEvent) => void) | undefined;
}) {
  const [previewPos, setPreviewPos] = createSignal<{ x: number; y: number } | undefined>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    setPreviewPos(undefined);
  };
  onCleanup(clear);

  return (
    <button
      type="button"
      class={`${MICRO_META} relative z-10 min-h-0 cursor-pointer border-0 bg-transparent p-0 text-ink-muted hover:text-ink`}
      disabled={props.disabled}
      onClick={(e) => props.onClick?.(e)}
      onPointerEnter={(e) => {
        if (!props.mediaId || e.pointerType !== "mouse") return;
        const rect = e.currentTarget.getBoundingClientRect();
        const x = Math.max(12, Math.min(window.innerWidth - 260, rect.left - 40));
        const y = rect.top > 180 ? rect.top - 152 : rect.bottom + 8;
        clear();
        timer = setTimeout(() => setPreviewPos({ x, y }), 350);
      }}
      onPointerLeave={clear}
    >
      <span>{t("tickets.boardProofEvidence")}</span>
      <Show when={previewPos() && props.mediaId}>
        {(mediaId) => {
          const pos = () => previewPos() as { x: number; y: number };
          return (
            <Portal>
              <div
                class="glass-chrome pointer-events-none fixed z-[var(--layer-menu)] w-[248px] overflow-hidden rounded-md border border-glass-border-strong p-1 shadow-float animate-[voice-bar-in_160ms_ease-out]"
                style={{ left: `${pos().x}px`, top: `${pos().y}px` }}
              >
                <img
                  src={reviewMediaURL(props.ticketId, mediaId(), true)}
                  alt=""
                  decoding="async"
                  class="block aspect-video w-full rounded-xs bg-subpane object-cover object-top"
                />
              </div>
            </Portal>
          );
        }}
      </Show>
    </button>
  );
}

function CardStageMeta(props: {
  stage: BoardStage | "history";
  status: string;
  ticket: Ticket;
  change: TicketDeliverySummary | undefined;
  attention: InboxItem | undefined;
  isLive: boolean;
  isFailed: boolean;
  isReadyToPublish: boolean;
  showStatus?: boolean | undefined;
  disabled?: boolean | undefined;
  onOpenTicket?: ((e: MouseEvent) => void) | undefined;
}) {
  return (
    <div class="flex min-w-0 flex-nowrap items-center gap-2 overflow-hidden">
      <Show when={props.attention}>
        {(item) => (
          <span class="ticket-needs-you-badge inline-flex flex-none items-center gap-1 whitespace-nowrap rounded-pill bg-warning-soft px-1.5 py-0.5 text-2xs font-semibold leading-none text-warning">
            <span class="size-1.5 rounded-full bg-warning" aria-hidden="true" />
            <span>
              {t(
                item().target === "review" || item().target === "ticket"
                  ? "common.ctaReview"
                  : item().target === "coding"
                    ? "common.ctaCheckBuild"
                    : "common.ctaReply",
              )}
            </span>
          </span>
        )}
      </Show>
      <Show when={!props.attention && props.stage === "requirements"}>
        <Show
          when={(props.ticket.criteriaCount ?? 0) > 0}
          fallback={
            <span class={`${MICRO_META} text-ink-faint`}>
              <span>{t("tickets.boardSpecDraft")}</span>
            </span>
          }
        >
          <span class={`${MICRO_META} text-ink-muted tabular-nums`}>
            <span>
              {formatPlural(props.ticket.criteriaCount ?? 0, {
                one: "tickets.boardCriteriaOne",
                other: "tickets.boardCriteriaOther",
              })}
            </span>
          </span>
        </Show>
      </Show>
      <Show when={!props.attention && props.stage === "implementation"}>
        <span
          class={[
            MICRO_META,
            "min-w-0",
            props.isFailed ? "text-danger" : props.isLive ? "text-shimmer" : "text-ink-muted",
          ]}
        >
          <Show when={props.isFailed}>
            <span class="size-1.5 flex-none rounded-full bg-danger" aria-hidden="true" />
          </Show>
          <span class="truncate">{localizeBoardStatus(props.status)}</span>
        </span>
      </Show>
      <Show when={!props.attention && props.stage === "review"}>
        <Show
          when={props.change?.queuePosition && props.change.queuePosition > 1}
          fallback={
            <Show when={props.isLive && !props.isReadyToPublish}>
              <span class={`${MICRO_META} text-shimmer`}>
                <span>{localizeBoardStatus(props.status)}</span>
              </span>
            </Show>
          }
        >
          <span class={`${MICRO_META} text-ink tabular-nums`}>
            <span>
              {t("tickets.boardQueuePosition", { position: props.change?.queuePosition ?? 1 })}
            </span>
          </span>
        </Show>
        <Show when={props.change?.verificationState === "succeeded"}>
          <span class={`${MICRO_META} text-ink-muted`}>
            <span aria-hidden="true">✓</span>
            <span>{t("tickets.boardProofCi")}</span>
          </span>
        </Show>
        <Show when={props.change?.evidenceMediaId}>
          <EvidenceHoverBadge
            ticketId={props.ticket.id}
            mediaId={props.change?.evidenceMediaId}
            disabled={props.disabled}
            onClick={props.onOpenTicket}
          />
        </Show>
        <Show when={props.change?.blastRadius === "high" || props.change?.blastRadius === "medium"}>
          <span
            class={`${MICRO_META} ${props.change?.blastRadius === "high" ? "text-warning" : "text-ink-muted"}`}
          >
            <span>
              {t(
                props.change?.blastRadius === "high"
                  ? "tickets.boardProofSensitive"
                  : "tickets.boardBlastMedium",
              )}
            </span>
          </span>
        </Show>
        <Show when={props.change?.scopeOverlaps?.length ? props.change.scopeOverlaps : undefined}>
          {(overlaps) => {
            const tip = () =>
              overlaps()
                .map((p) => `${p.title}: ${p.sharedFiles.join(", ")}`)
                .join("\n");
            return (
              <span class={`${MICRO_META} text-warning`} title={tip()}>
                <span>{t("tickets.boardScopeOverlap", { count: overlaps().length })}</span>
              </span>
            );
          }}
        </Show>
        <Show when={(props.change?.openReviewThreads ?? 0) > 0}>
          <span class={`${MICRO_META} text-warning tabular-nums`}>
            <span class="size-1.5 rounded-full bg-warning" aria-hidden="true" />
            <span>
              {formatPlural(props.change?.openReviewThreads ?? 0, {
                one: "tickets.boardProofThreadsOne",
                other: "tickets.boardProofThreadsOther",
              })}
            </span>
          </span>
        </Show>
        <Show
          when={
            props.isReadyToPublish &&
            props.change?.verificationState !== "succeeded" &&
            !props.change?.evidenceMediaId
          }
        >
          <span class={`${MICRO_META} text-ink-muted`}>
            <span class="size-1.5 rounded-full bg-success" aria-hidden="true" />
            <span>{t("tickets.boardReadyBadge")}</span>
          </span>
        </Show>
      </Show>
      <Show when={props.showStatus && props.stage === "history"}>
        <span class={`${MICRO_META} text-ink-muted`}>{localizeBoardStatus(props.status)}</span>
      </Show>
    </div>
  );
}

type LiveCardProgress = {
  readonly done: number;
  readonly total: number;
  readonly activity?: string | undefined;
};

type DependencyEdge = {
  readonly ticketId: string;
  readonly prerequisiteId: string;
};

type TicketBoardProps = {
  tickets: readonly Ticket[];
  epics: readonly Epic[];
  archivedTickets: readonly Ticket[];
  historyOpen: boolean;
  pending: boolean;
  selectedTicketID: string | undefined;
  stage: (ticket: Ticket) => BoardStage | "history";
  status: (ticket: Ticket) => string;
  changeFor?: (ticketID: string) => TicketDeliverySummary | undefined;
  liveProgressFor?: (ticketID: string) => LiveCardProgress | undefined;
  blockers: (ticketID: string) => readonly PrerequisiteView[];
  dependencies?: readonly DependencyEdge[];
  reference: (ticketID: string) => string;
  onSelect(ticketID: string, beside?: boolean): void;
  onCreateTicket?(): void;
  needsYouItems?: readonly InboxItem[];
  onOpenInboxItem?(item: InboxItem, beside?: boolean): void;
  canMoveToStage?(ticket: Ticket, target: BoardStage): boolean;
  onMoveToStage?(ticket: Ticket, target: BoardStage): void | Promise<void>;
  canPublishTicket?(ticket: Ticket): boolean;
  onPublishTicket?(ticket: Ticket): void | Promise<void>;
  canTrashTicket?(ticket: Ticket): boolean;
  onTrashTicket?(ticket: Ticket): void | Promise<void>;
  onOpenArchive?(tab: "completed" | "trash"): void;
  epicID: string;
  onEpic(id: string): void;
  onSaveEpic(input: EpicEdit, current?: Epic): Promise<boolean>;
  canRunEpic?: boolean;
  epicRunPending?: boolean;
  onToggleEpicRun?(epic: Epic, action: "start" | "pause"): void | Promise<void>;
  ticketsIncomplete?: boolean;
};

export function TicketBoardContents(props: TicketBoardProps) {
  const [editing, setEditing] = scopedSignal(
    () => props.epicID,
    () => false,
  );
  const [draggingTicket, setDraggingTicket] = createSignal<Ticket | undefined>();
  const [hoverTarget, setHoverTarget] = createSignal<BoardStage | "done" | "trash" | undefined>();
  const [hoveredTicketID, setHoveredTicketID] = createSignal<string | undefined>();
  const [focusAttentionOnly, setFocusAttentionOnly] = createSignal(false);
  const [freshArchived, setFreshArchived] = createSignal<ReadonlySet<string>>(new Set());
  let seenArchived: Set<string> | undefined;
  let sheenTimer: ReturnType<typeof setTimeout> | undefined;
  let board: HTMLDivElement | undefined;
  let historyEl: HTMLDivElement | undefined;
  onCleanup(() => {
    if (sheenTimer !== undefined) clearTimeout(sheenTimer);
  });

  const canDragTicket = (tk: Ticket) =>
    Boolean(
      (props.onMoveToStage &&
        boardStages.some((s) => props.stage(tk) !== s.id && props.canMoveToStage?.(tk, s.id))) ||
        (props.onPublishTicket && props.canPublishTicket?.(tk)) ||
        (props.onTrashTicket && props.canTrashTicket?.(tk)),
    );
  const isValidDropStage = (stage: BoardStage) => {
    const tk = draggingTicket();
    return Boolean(tk && props.stage(tk) !== stage && props.canMoveToStage?.(tk, stage));
  };
  const isValidPublishDrop = () => {
    const tk = draggingTicket();
    return Boolean(tk && props.onPublishTicket && props.canPublishTicket?.(tk));
  };
  const isValidTrashDrop = () => {
    const tk = draggingTicket();
    return Boolean(tk && props.onTrashTicket && props.canTrashTicket?.(tk));
  };
  const recentArchived = createMemo(() => props.archivedTickets.slice(0, 5));

  const relatedTickets = createMemo<ReadonlySet<string>>(() => {
    const hovered = hoveredTicketID();
    if (!hovered || !props.dependencies?.length) return new Set();
    const rel = new Set<string>();
    for (const edge of props.dependencies) {
      if (edge.ticketId === hovered) rel.add(edge.prerequisiteId);
      else if (edge.prerequisiteId === hovered) rel.add(edge.ticketId);
    }
    return rel;
  });

  onSettled(() => {
    const ids = props.archivedTickets.map((tk) => tk.id);
    if (!seenArchived) {
      seenArchived = new Set(ids);
      return;
    }
    const added = ids.filter((id) => !seenArchived?.has(id));
    for (const id of ids) seenArchived.add(id);
    if (!added.length) return;
    if (sheenTimer !== undefined) clearTimeout(sheenTimer);
    setFreshArchived(new Set(added));
    sheenTimer = setTimeout(() => {
      sheenTimer = undefined;
      setFreshArchived(new Set<string>());
    }, 950);
  });

  const handleBoardActionKey = (event: KeyboardEvent): boolean => {
    if (props.historyOpen) return false;
    const target = event.target as HTMLElement | null;
    if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable))
      return false;
    if (
      event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      event.key.toLowerCase() === "f"
    ) {
      event.preventDefault();
      setFocusAttentionOnly((v) => !v);
      return true;
    }
    if (event.key !== "Backspace" && event.key !== "Delete") return false;
    const tid = target?.closest<HTMLElement>("[data-ticket-id]")?.dataset["ticketId"];
    const tk = tid ? props.tickets.find((x) => x.id === tid) : undefined;
    if (!tk || !props.canTrashTicket?.(tk)) return false;
    event.preventDefault();
    void props.onTrashTicket?.(tk);
    return true;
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
      if (handleBoardActionKey(event)) return;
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
  const openTicket = (id: string, item?: InboxItem, beside = false) => {
    props.onEpic("");
    if (!beside && item && props.onOpenInboxItem) props.onOpenInboxItem(item);
    else props.onSelect(id, beside);
  };
  const closeEditor = () => setEditing(false);

  const TicketCard = (p: { ticket: Ticket; showStatus?: boolean }) => {
    const status = createMemo(() => props.status(p.ticket));
    const stage = createMemo(() => props.stage(p.ticket));
    const change = createMemo(() => props.changeFor?.(p.ticket.id));
    const progress = createMemo(() => props.liveProgressFor?.(p.ticket.id));
    const blockers = createMemo(() => props.blockers(p.ticket.id));
    const attention = () => needsYou().get(p.ticket.id);
    const draggable = () => canDragTicket(p.ticket);
    const snippet = createMemo(() => plainSnippet(p.ticket.description));
    const relTime = createMemo(() =>
      p.ticket.updatedAt ? formatRelativeTime(p.ticket.updatedAt) : "",
    );
    const isLive = () =>
      LIVE_STATUSES.has(status()) ||
      (stage() === "implementation" && change()?.buildTurnState === "running");
    const isFailed = () => FAILED_STATUSES.has(status());
    const isReadyToPublish = () =>
      stage() === "review" &&
      change()?.deliveryState === "ready" &&
      (change()?.openReviewThreads ?? 0) === 0;
    const needsHumanAction = () =>
      Boolean(
        attention() ||
          isFailed() ||
          isReadyToPublish() ||
          (change()?.openReviewThreads ?? 0) > 0 ||
          (stage() === "requirements" && (p.ticket.criteriaCount ?? 0) > 0),
      );
    const dimmedByFocus = () => focusAttentionOnly() && !needsHumanAction();
    const isRelated = () => relatedTickets().has(p.ticket.id);
    const quickAction = createMemo<
      | {
          readonly label: string;
          readonly tone: "default" | "success";
          readonly run: () => void;
        }
      | undefined
    >(() => {
      if (props.pending) return undefined;
      const st = stage();
      if (st === "ideas" && props.canMoveToStage?.(p.ticket, "requirements"))
        return {
          label: `${t("tickets.boardQuickToSpec")} →`,
          tone: "default",
          run: () => void props.onMoveToStage?.(p.ticket, "requirements"),
        };
      if (
        st === "requirements" &&
        (p.ticket.criteriaCount ?? 0) > 0 &&
        props.canMoveToStage?.(p.ticket, "implementation")
      )
        return {
          label: `▶ ${t("tickets.boardQuickBuild")}`,
          tone: "default",
          run: () => void props.onMoveToStage?.(p.ticket, "implementation"),
        };
      if (st === "review" && props.canPublishTicket?.(p.ticket))
        return {
          label: `✓ ${t("tickets.boardQuickPublish")}`,
          tone: "success",
          run: () => void props.onPublishTicket?.(p.ticket),
        };
      return undefined;
    });
    let dragBlocked = false;

    return (
      <article
        class={[
          CARD_BASE,
          props.selectedTicketID === p.ticket.id ? CARD_SELECTED : "",
          dimmedByFocus() ? "opacity-30 hover:opacity-85" : "",
          !props.pending ? "cursor-pointer" : "",
          draggable() ? "data-[dragging=true]:cursor-grabbing" : "",
        ]}
        data-ticket-id={p.ticket.id}
        data-needs-you={attention() ? "true" : undefined}
        data-related={isRelated() ? "true" : undefined}
        data-dragging={draggingTicket()?.id === p.ticket.id ? "true" : undefined}
        draggable={draggable() ? "true" : "false"}
        onPointerEnter={() => setHoveredTicketID(p.ticket.id)}
        onPointerLeave={() => setHoveredTicketID((cur) => (cur === p.ticket.id ? undefined : cur))}
        onPointerDown={(e) => {
          dragBlocked = Boolean(
            e.target instanceof Element &&
              e.target.closest(".ticket-card-quick-action, .dependency-link"),
          );
        }}
        onPointerUp={() => {
          dragBlocked = false;
        }}
        onDragStart={(e) => {
          if (!draggable() || dragBlocked) {
            e.preventDefault();
            return;
          }
          e.stopPropagation();
          e.dataTransfer?.setData(BOARD_CARD_MIME, p.ticket.id);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "copyMove";
          setDraggingTicket(p.ticket);
        }}
        onDragEnd={() => {
          dragBlocked = false;
          setDraggingTicket(undefined);
          setHoverTarget(undefined);
        }}
      >
        <button
          type="button"
          class='ticket-card-body grid min-h-0 w-full min-w-0 gap-1 border-0 bg-transparent p-0 text-left text-inherit [overflow-wrap:anywhere] after:absolute after:inset-0 after:z-0 after:content-[""] focus-visible:outline-none'
          disabled={props.pending}
          onClick={(e) => openTicket(p.ticket.id, attention(), e.altKey)}
        >
          <div class="flex min-w-0 items-start justify-between gap-2">
            <strong class="line-clamp-2 min-w-0 flex-1 text-sm font-medium leading-[var(--leading-label)] text-ink">
              {p.ticket.title}
            </strong>
            <Show when={p.ticket.responsibleName}>
              {(name) => (
                <span
                  class="inline-grid size-[18px] flex-none place-items-center rounded-full bg-[color-mix(in_srgb,var(--color-ink)_9%,transparent)] font-mono text-[9px] font-semibold tracking-tight text-ink-muted"
                  title={name()}
                >
                  {initialsOf(name())}
                </span>
              )}
            </Show>
          </div>
          <Show
            when={
              (stage() === "ideas" || stage() === "requirements") &&
              snippet() &&
              snippet() !== p.ticket.title
            }
          >
            <p class="m-0 line-clamp-1 text-xs leading-snug text-ink-muted/85">{snippet()}</p>
          </Show>
          <Show when={stage() === "implementation" && progress()}>
            {(pr) => (
              <div class="grid grid-rows-[0fr] transition-[grid-template-rows] duration-[var(--duration-fast)] ease-standard group-hover/card:grid-rows-[1fr] group-focus-within/card:grid-rows-[1fr]">
                <div class="overflow-hidden">
                  <div class="flex min-w-0 items-center gap-1.5 pt-0.5 font-mono text-2xs text-ink-muted">
                    <Show when={pr().total > 0}>
                      <span class="flex-none tabular-nums text-ink-faint">
                        {pr().done}/{pr().total}
                      </span>
                    </Show>
                    <Show when={pr().activity}>
                      {(act) => <span class="text-shimmer min-w-0 truncate">{act()}</span>}
                    </Show>
                  </div>
                </div>
              </div>
            )}
          </Show>
        </button>

        <div class="ticket-card-footer flex min-h-5 min-w-0 items-center justify-between gap-2">
          <CardStageMeta
            stage={stage()}
            status={status()}
            ticket={p.ticket}
            change={change()}
            attention={attention()}
            isLive={isLive()}
            isFailed={isFailed()}
            isReadyToPublish={isReadyToPublish()}
            showStatus={p.showStatus}
            disabled={props.pending}
            onOpenTicket={(e) => openTicket(p.ticket.id, attention(), e.altKey)}
          />

          <div class="grid flex-none items-center justify-items-end [&>*]:col-start-1 [&>*]:row-start-1">
            <Show when={relTime()}>
              {(rt) => (
                <span
                  class={[
                    "font-mono text-2xs tabular-nums text-ink-faint",
                    quickAction()
                      ? "group-hover/card:invisible group-focus-within/card:invisible"
                      : "",
                  ]}
                >
                  {rt()}
                </span>
              )}
            </Show>
            <Show when={quickAction()}>
              {(act) => (
                <button
                  type="button"
                  draggable={false}
                  class={[
                    "ticket-card-quick-action pointer-events-none relative z-10 inline-flex h-5 min-h-0 cursor-pointer items-center rounded-pill border px-2 font-sans text-2xs font-medium whitespace-nowrap opacity-0 transition-opacity duration-[var(--duration-fast)] ease-standard group-hover/card:pointer-events-auto group-hover/card:opacity-100 group-focus-within/card:pointer-events-auto group-focus-within/card:opacity-100",
                    act().tone === "success"
                      ? "border-success/35 bg-success text-ink-inverse hover:brightness-105"
                      : "border-line-subtle bg-popover text-ink hover:border-line-accent",
                  ]}
                  onClick={(e) => {
                    e.stopPropagation();
                    act().run();
                  }}
                >
                  {act().label}
                </button>
              )}
            </Show>
          </div>
        </div>

        <Show when={blockers()[0]}>
          {(first) => (
            <button
              type="button"
              draggable={false}
              class="dependency-link relative z-10 flex min-h-0 w-full items-center gap-1 border-0 border-t border-line-subtle/70 bg-transparent pt-1.5 text-left text-2xs text-ink-muted hover:text-ink"
              disabled={props.pending}
              onClick={() => openTicket(first().id)}
            >
              <span class="flex-none text-ink-faint" aria-hidden="true">
                ⊘
              </span>
              <span class="min-w-0 flex-1 truncate">
                {first().title}
                {blockers().length > 1 ? ` +${blockers().length - 1}` : ""}
              </span>
            </button>
          )}
        </Show>
      </article>
    );
  };

  const EpicCard = (p: { epic: { id: string; title: string }; tickets: readonly Ticket[] }) => {
    const count = () =>
      props.ticketsIncomplete
        ? t("tickets.boardLoadedCount", { count: p.tickets.length })
        : String(p.tickets.length);
    const doneRatio = () => {
      if (!p.tickets.length) return 0;
      const done = p.tickets.filter((tk) => tk.state === "done").length;
      return Math.round((done / p.tickets.length) * 100);
    };
    return (
      <article class="epic-stack relative m-0 mb-2 overflow-hidden rounded-md border border-glass-border bg-[var(--material-board-card)] [background-image:var(--glass-sheen)] [box-shadow:var(--shadow-card),0_var(--space-1)_0_calc(-1*var(--space-0-5))_var(--material-chrome),var(--glass-edge)]">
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
        <Show when={doneRatio() > 0}>
          <div class="h-[2px] w-full bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)]">
            <div
              class="h-full bg-ink-muted/60 transition-[width] duration-[var(--duration-normal)] ease-standard"
              style={{ width: `${doneRatio()}%` }}
            />
          </div>
        </Show>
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
                  {formatPlural(props.archivedTickets.length, {
                    one: "tickets.boardTicketCountOne",
                    other: "tickets.boardTicketCountOther",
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
        <Show when={focusAttentionOnly()}>
          <div class="pointer-events-none absolute top-2 left-1/2 z-20 -translate-x-1/2">
            <button
              type="button"
              class="glass-chrome pointer-events-auto inline-flex h-7 min-h-0 cursor-pointer items-center gap-1.5 rounded-pill px-3 text-xs font-medium text-ink shadow-float [&_svg]:size-3"
              onClick={() => setFocusAttentionOnly(false)}
            >
              <span class="size-1.5 rounded-full bg-warning" aria-hidden="true" />
              <span>{t("tickets.boardFocusNeedsYou")}</span>
              <Icon name="close" />
            </button>
          </div>
        </Show>
        <div
          ref={board}
          class="board board-enter mx-auto grid min-h-0 w-[min(1360px,100%)] flex-1 grid-cols-[repeat(4,minmax(0,1fr))_minmax(0,0.82fr)] gap-3 border-0 px-6 pt-0 pb-2 @max-[1080px]/board:grid-cols-[repeat(4,minmax(0,1fr))_3rem] @max-[900px]/board:grid-cols-2 @max-[540px]/board:grid-cols-1 max-[760px]:grid-cols-[repeat(5,min(300px,calc(100vw-44px)))] max-[760px]:overflow-x-auto max-[760px]:px-3 max-[760px]:snap-x max-[760px]:snap-mandatory"
          data-drag-active={draggingTicket() ? "true" : undefined}
          {...(props.tickets.length || props.epics.length
            ? {}
            : { tabindex: 0, role: "group" as const, "aria-label": t("desktop.boardStagesAria") })}
        >
          <For each={boardStages}>
            {(stage) => {
              const stageTickets = () => ticketsByStage()[stage.id];
              const groups = createMemo(() => boardGroups(stageTickets(), props.epics));
              const validTarget = () => isValidDropStage(stage.id);
              const hovered = () => validTarget() && hoverTarget() === stage.id;
              return (
                <section
                  class={[
                    "lane flex min-h-0 min-w-0 flex-col rounded-lg border border-transparent px-1.5 pt-2 pb-1.5 transition-[background-color,border-color,box-shadow] duration-[var(--duration-fast)] ease-standard max-[760px]:snap-start",
                    hovered()
                      ? "border-river-deep bg-[color-mix(in_srgb,var(--color-river-deep)_14%,var(--material-chrome))] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-river-deep)_28%,transparent)] [backdrop-filter:var(--backdrop-chrome)]"
                      : validTarget()
                        ? "border-dashed border-glass-border-strong bg-[color-mix(in_srgb,var(--material-chrome)_22%,transparent)] [backdrop-filter:var(--backdrop-backdrop)]"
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
                    if (hoverTarget() !== stage.id) setHoverTarget(stage.id);
                  }}
                  onDragLeave={(e) => {
                    if (
                      !e.currentTarget.contains(e.relatedTarget as Node | null) &&
                      hoverTarget() === stage.id
                    )
                      setHoverTarget(undefined);
                  }}
                  onDrop={(e) => {
                    const tk = draggingTicket();
                    setDraggingTicket(undefined);
                    setHoverTarget(undefined);
                    if (!tk || !props.canMoveToStage?.(tk, stage.id)) return;
                    e.preventDefault();
                    e.stopPropagation();
                    void props.onMoveToStage?.(tk, stage.id);
                  }}
                >
                  <header class="lane-heading glass-chrome relative z-[2] mb-2 inline-flex h-7 min-h-7 w-fit max-w-full flex-none items-center gap-1.5 rounded-pill px-2.5 py-0 text-xs font-semibold uppercase tracking-[var(--tracking-wide)] text-ink shadow-control">
                    <StageGlyph stage={stage.id} />
                    <h2 class="m-0 inline-flex items-center [font:inherit]">
                      {t(STAGE_KEYS[stage.id])}
                    </h2>
                    <span
                      class="lane-count inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1 font-mono text-xs text-ink-muted"
                      aria-hidden="true"
                    >
                      {stageTickets().length}
                    </span>
                  </header>
                  <span class="sr-only" id={`lane-count-${stage.id}`}>
                    {formatPlural(stageTickets().length, {
                      one: "tickets.boardTicketCountOne",
                      other: "tickets.boardTicketCountOther",
                    })}
                  </span>
                  <div class="lane-tickets -mx-4 my-0 min-h-0 flex-1 overflow-y-auto px-4 pt-1.5 pb-24 [contain:layout_style] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-36px),transparent)]">
                    <For
                      each={groups()}
                      keyed={(g) =>
                        g.kind === "epic" ? `epic:${g.epic.id}` : `ticket:${g.ticket.id}`
                      }
                    >
                      {(group) => {
                        const g = untrack(group);
                        return g.kind === "epic" ? (
                          <EpicCard
                            epic={(group() as Extract<typeof g, { kind: "epic" }>).epic}
                            tickets={(group() as Extract<typeof g, { kind: "epic" }>).tickets}
                          />
                        ) : (
                          <TicketCard
                            ticket={(group() as Extract<typeof g, { kind: "ticket" }>).ticket}
                          />
                        );
                      }}
                    </For>
                    <Show when={stage.id === "ideas"}>
                      <For each={emptyRoots()} keyed={(e) => e.id}>
                        {(e) => <EpicCard epic={e()} tickets={[]} />}
                      </For>
                      <Show
                        when={
                          !props.tickets.length && !props.epics.length && !props.ticketsIncomplete
                        }
                        fallback={
                          <Show when={props.onCreateTicket}>
                            <button
                              type="button"
                              class="lane-add-ticket glass-chrome inline-flex h-7 min-h-0 w-fit cursor-pointer items-center gap-1.5 rounded-pill px-2.5 text-left text-xs font-medium text-ink transition-colors hover:bg-chrome-hover [&_svg]:size-3"
                              data-tip-kbd="N"
                              disabled={props.pending}
                              onClick={() => props.onCreateTicket?.()}
                            >
                              <Icon name="plus" />
                              <span>{t("common.newTicket")}</span>
                            </button>
                          </Show>
                        }
                      >
                        <div class="glass-card flex flex-col items-start gap-2.5 p-3.5">
                          <p
                            class="lane-empty m-0 text-xs leading-normal text-ink-muted"
                            role="status"
                          >
                            {t("tickets.boardEmpty")}
                          </p>
                          <Show when={props.onCreateTicket}>
                            <Button
                              variant="primary"
                              size="sm"
                              class="lane-add-ticket"
                              data-tip-kbd="N"
                              disabled={props.pending}
                              onClick={() => props.onCreateTicket?.()}
                            >
                              <Icon name="plus" />
                              <span>{t("common.newTicket")}</span>
                            </Button>
                          </Show>
                        </div>
                      </Show>
                    </Show>
                  </div>
                </section>
              );
            }}
          </For>
          <div class="lane-archive-column flex min-h-0 min-w-0 flex-col gap-2 @max-[900px]/board:col-span-2 @max-[540px]/board:col-span-1 max-[760px]:col-span-1 max-[760px]:snap-start">
            <section
              class={[
                "lane lane-done flex min-h-0 min-w-0 flex-1 flex-col rounded-lg border border-transparent px-1.5 pt-2 pb-1.5 transition-[background-color,border-color,box-shadow] duration-[var(--duration-fast)] ease-standard",
                isValidPublishDrop() && hoverTarget() === "done"
                  ? "border-success bg-[color-mix(in_srgb,var(--color-success)_14%,var(--material-chrome))] shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-success)_32%,transparent)] [backdrop-filter:var(--backdrop-chrome)]"
                  : isValidPublishDrop()
                    ? "border-dashed border-success/60 bg-[color-mix(in_srgb,var(--color-success)_8%,var(--material-chrome))] [backdrop-filter:var(--backdrop-backdrop)]"
                    : "",
              ]}
              aria-label={t("tickets.boardArchive")}
              data-drop-target={isValidPublishDrop() ? "true" : undefined}
              data-drop-hover={
                isValidPublishDrop() && hoverTarget() === "done" ? "true" : undefined
              }
              onDragOver={(e) => {
                if (!isValidPublishDrop()) return;
                e.preventDefault();
                e.stopPropagation();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                if (hoverTarget() !== "done") setHoverTarget("done");
              }}
              onDragLeave={(e) => {
                if (
                  !e.currentTarget.contains(e.relatedTarget as Node | null) &&
                  hoverTarget() === "done"
                )
                  setHoverTarget(undefined);
              }}
              onDrop={(e) => {
                const tk = draggingTicket();
                setDraggingTicket(undefined);
                setHoverTarget(undefined);
                if (!tk || !props.canPublishTicket?.(tk)) return;
                e.preventDefault();
                e.stopPropagation();
                void props.onPublishTicket?.(tk);
              }}
            >
              <div class="flex min-h-0 flex-1 flex-col @max-[1080px]/board:hidden @max-[900px]/board:flex max-[760px]:flex">
                <button
                  type="button"
                  class="lane-heading glass-chrome relative z-[2] mb-2 inline-flex h-7 min-h-7 w-fit max-w-full flex-none cursor-pointer items-center gap-1.5 rounded-pill px-2.5 py-0 text-xs font-semibold uppercase tracking-[var(--tracking-wide)] text-ink-muted shadow-control transition-[color,scale] duration-[var(--duration-fast)] ease-[var(--ease-spatial)] hover:text-ink active:scale-[var(--glass-press-scale)]"
                  aria-label={t("tickets.boardArchiveAria")}
                  onClick={() => props.onOpenArchive?.("completed")}
                >
                  <StageGlyph stage="done" />
                  <span class="inline-flex items-center [font:inherit]">
                    {t("tickets.boardArchive")}
                  </span>
                  <span
                    class="lane-count inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-pill bg-[color-mix(in_srgb,var(--color-ink)_8%,transparent)] px-1 font-mono text-xs text-ink-muted"
                    aria-hidden="true"
                  >
                    {props.archivedTickets.length}
                  </span>
                </button>
                <div class="lane-tickets -mx-4 my-0 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pt-1.5 pb-24 [contain:layout_style] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  <Show when={isValidPublishDrop()}>
                    <div class="flex items-center gap-1.5 rounded-md border border-dashed border-success bg-[color-mix(in_srgb,var(--color-success)_10%,var(--material-chrome))] px-2.5 py-2 text-xs font-medium text-success [&_svg]:size-3.5">
                      <Icon name="check" />
                      <span>{t("tickets.boardDropToPublish")}</span>
                    </div>
                  </Show>
                  <Show when={recentArchived().length > 0}>
                    <div class="glass-card divide-y divide-line-subtle overflow-hidden p-0">
                      <For each={recentArchived()} keyed={(tk) => tk.id}>
                        {(tk) => {
                          const isCancelled = () => props.status(tk()) === "cancelled";
                          return (
                            <button
                              type="button"
                              class={[
                                "block min-h-0 w-full cursor-pointer truncate rounded-none border-0 bg-transparent px-3 py-1.5 text-left text-xs text-ink-muted transition-colors hover:bg-row-hover hover:text-ink",
                                isCancelled() ? "line-through opacity-65" : "",
                                freshArchived().has(tk().id)
                                  ? "animate-[board-land-sheen_900ms_ease-out]"
                                  : "",
                              ]}
                              disabled={props.pending}
                              onClick={() => props.onSelect(tk().id)}
                            >
                              {tk().title}
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                  <Show when={props.onOpenArchive}>
                    {(openArchive) => (
                      <div class="glass-chrome inline-flex w-fit items-center gap-0.5 rounded-pill p-0.5">
                        <button
                          type="button"
                          class="board-archive-trigger inline-flex h-6 min-h-0 cursor-pointer items-center gap-1 rounded-pill border-0 bg-transparent px-2 text-xs font-medium text-ink-soft transition-[background-color,color,scale] duration-[var(--duration-fast)] ease-[var(--ease-spatial)] hover:bg-row-hover hover:text-ink active:scale-[var(--glass-press-scale)] [&_svg]:size-3 [&_svg]:transition-transform [&_svg]:duration-[var(--duration-fast)] [&_svg]:ease-[var(--ease-spatial)] hover:[&_svg]:translate-x-0.5"
                          onClick={() => openArchive()("completed")}
                        >
                          <span>
                            {props.archivedTickets.length > 0
                              ? t("tickets.boardDoneAll", {
                                  count: props.archivedTickets.length,
                                })
                              : t("tickets.boardDoneEmptyAction")}
                          </span>
                          <Icon name="chevron-right" />
                        </button>
                        <span class="h-3 w-px bg-line-subtle" aria-hidden="true" />
                        <button
                          type="button"
                          class="board-trash-trigger inline-flex h-6 min-h-0 cursor-pointer items-center gap-1 rounded-pill border-0 bg-transparent px-2 text-xs font-medium text-ink-soft transition-[background-color,color,scale] duration-[var(--duration-fast)] ease-[var(--ease-spatial)] hover:bg-row-hover hover:text-ink active:scale-[var(--glass-press-scale)] [&_svg]:size-3 [&_svg]:transition-transform [&_svg]:duration-[var(--duration-fast)] [&_svg]:ease-[var(--ease-spatial)] hover:[&_svg]:-rotate-8"
                          onClick={() => openArchive()("trash")}
                        >
                          <Icon name="trash" />
                          <span>{t("common.trash")}</span>
                        </button>
                      </div>
                    )}
                  </Show>
                </div>
              </div>
              <Show when={props.onOpenArchive}>
                {(openArchive) => (
                  <button
                    type="button"
                    class="board-archive-trigger glass-chrome hidden h-7 min-h-0 w-fit cursor-pointer items-center justify-center gap-1 self-end rounded-pill px-2 text-xs font-medium text-ink-muted shadow-control transition-[color,scale] duration-[var(--duration-fast)] ease-[var(--ease-spatial)] hover:text-ink active:scale-[var(--glass-press-scale)] @max-[1080px]/board:inline-flex @max-[900px]/board:hidden max-[760px]:hidden [&_svg]:size-3"
                    aria-label={t("tickets.boardArchiveAria")}
                    data-tip={t("tickets.boardArchiveAria")}
                    onClick={() => openArchive()("completed")}
                  >
                    <span class="font-mono text-2xs tabular-nums">
                      {props.archivedTickets.length}
                    </span>
                    <Icon name="chevron-right" />
                  </button>
                )}
              </Show>
            </section>
            <Show when={isValidTrashDrop()}>
              <section
                class={[
                  "board-trash-drop flex min-h-[72px] w-full flex-none items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-3 text-xs font-semibold transition-[background-color,border-color,color,box-shadow,scale] duration-[var(--duration-fast)] ease-[var(--ease-spatial)] animate-[board-drop-in_var(--duration-fast)_var(--ease-enter)] @max-[1080px]/board:min-h-[48px] @max-[1080px]/board:px-0 @max-[900px]/board:min-h-[60px] @max-[900px]/board:px-3 max-[760px]:min-h-[60px] max-[760px]:px-3 [&_svg]:size-4 [&_svg]:flex-none",
                  hoverTarget() === "trash"
                    ? "scale-[1.015] border-solid border-danger bg-[color-mix(in_srgb,var(--color-danger)_16%,var(--material-chrome))] text-danger shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--color-danger)_32%,transparent)] [backdrop-filter:var(--backdrop-chrome)]"
                    : "border-danger/60 bg-[color-mix(in_srgb,var(--color-danger)_8%,var(--material-chrome))] text-danger/90 [backdrop-filter:var(--backdrop-backdrop)]",
                ]}
                aria-label={t("tickets.boardDropToTrash")}
                data-tip={t("tickets.boardDropToTrash")}
                data-drop-target="true"
                data-drop-hover={hoverTarget() === "trash" ? "true" : undefined}
                onDragOver={(e) => {
                  if (!isValidTrashDrop()) return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                  if (hoverTarget() !== "trash") setHoverTarget("trash");
                }}
                onDragLeave={(e) => {
                  if (
                    !e.currentTarget.contains(e.relatedTarget as Node | null) &&
                    hoverTarget() === "trash"
                  )
                    setHoverTarget(undefined);
                }}
                onDrop={(e) => {
                  const tk = draggingTicket();
                  setDraggingTicket(undefined);
                  setHoverTarget(undefined);
                  if (!tk || !props.canTrashTicket?.(tk)) return;
                  e.preventDefault();
                  e.stopPropagation();
                  void props.onTrashTicket?.(tk);
                }}
              >
                <Icon name="trash" weight={hoverTarget() === "trash" ? "duotone" : "regular"} />
                <span class="@max-[1080px]/board:hidden @max-[900px]/board:inline max-[760px]:inline">
                  {t("tickets.boardDropToTrash")}
                </span>
              </section>
            </Show>
          </div>
        </div>
      </Show>
      <Dialog open={Boolean(selected())} onOpenChange={(next) => !next && props.onEpic("")}>
        <DialogBackdrop />
        <DialogContent
          class="epic-folder box-border max-h-[min(80vh,720px)] w-[min(920px,calc(100vw-48px))] overflow-auto rounded-window p-6 max-[760px]:p-4"
          aria-labelledby="epic-folder-title"
        >
          <Show when={selected()}>
            {(epic) => {
              const children = createMemo(() =>
                props.epics.filter((c) => c.parentId === epic().id),
              );
              const direct = createMemo(() =>
                [...boardStages.map((s) => s.id), "history"].flatMap((st) =>
                  members().filter((tk) => tk.epicId === epic().id && props.stage(tk) === st),
                ),
              );
              const waves = createMemo(() => computeEpicWaves(direct(), props.dependencies ?? []));
              const isRunning = createMemo(() => epic().runState === "running");
              const hasPendingMembers = createMemo(() =>
                members().some((tk) => tk.state !== "done" && tk.state !== "cancelled"),
              );
              return (
                <>
                  <header class="epic-folder-heading flex flex-col items-start gap-1.5">
                    <Show when={props.epics.find((p) => p.id === epic().parentId)}>
                      {(parent) => (
                        <button
                          type="button"
                          class="epic-folder-breadcrumb inline-flex min-h-6 items-center gap-1 rounded-pill border border-line-subtle px-2.5 py-0.5 text-xs font-medium text-ink-muted hover:text-ink"
                          onClick={() => props.onEpic(parent().id)}
                        >
                          <span aria-hidden="true">↑</span>
                          <span>{parent().title}</span>
                        </button>
                      )}
                    </Show>
                    <div class="flex w-full flex-wrap items-start justify-between gap-2.5">
                      <div class="min-w-0 flex-1">
                        <div class="flex flex-wrap items-center gap-2">
                          <h2
                            id="epic-folder-title"
                            class="m-0 mb-0.5 text-xl font-semibold [overflow-wrap:anywhere]"
                          >
                            {epic().title}
                          </h2>
                          <Show when={isRunning()}>
                            <span class="inline-flex items-center gap-1 rounded-pill border border-line-accent bg-accent/20 px-2 py-0.5 text-2xs font-semibold text-ink">
                              <span class="size-1.5 rounded-full bg-success" aria-hidden="true" />
                              <span>{t("tickets.epicRunActive")}</span>
                            </span>
                          </Show>
                        </div>
                        <span class="epic-progress text-xs text-ink-muted">
                          {t("tickets.epicProgressDone", {
                            done: members().filter((tk) => tk.state === "done").length,
                            total: members().length,
                          })}
                        </span>
                      </div>
                      <div class="inline-flex flex-none items-center gap-1.5">
                        <Show
                          when={
                            props.canRunEpic &&
                            props.onToggleEpicRun &&
                            (isRunning() || hasPendingMembers())
                          }
                        >
                          <button
                            type="button"
                            class={[
                              "workspace-action h-[var(--control-height)] rounded-pill border px-3 text-xs font-medium transition-colors",
                              isRunning()
                                ? "border-line-subtle text-ink-muted hover:text-ink"
                                : "border-line-accent bg-accent text-river-deep hover:opacity-90",
                            ]}
                            disabled={props.pending || Boolean(props.epicRunPending)}
                            onClick={() =>
                              void props.onToggleEpicRun?.(epic(), isRunning() ? "pause" : "start")
                            }
                          >
                            {t(isRunning() ? "tickets.epicRunPause" : "tickets.epicRunStart")}
                          </button>
                        </Show>
                        <button
                          type="button"
                          class="workspace-action h-[var(--control-height)] rounded-pill border border-line-subtle px-2.5 text-xs font-medium text-ink-muted hover:text-ink"
                          aria-label={t("tickets.epicEditorEditTitle")}
                          disabled={props.pending}
                          onClick={() => setEditing(true)}
                        >
                          {t("common.edit")}
                        </button>
                        <button
                          type="button"
                          class="inline-grid size-[var(--control-height)] min-h-0 flex-none cursor-pointer place-items-center rounded-full border border-line-subtle bg-transparent p-0 text-ink-muted transition-colors hover:bg-row-hover hover:text-ink pointer-coarse:size-[var(--touch-target)]"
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
                  <Show
                    when={waves().length > 1}
                    fallback={
                      <div class="epic-folder-grid mt-4 flex flex-wrap justify-center gap-3 [&>.epic-stack]:m-0 [&>.epic-stack]:flex-[0_1_17rem] [&>.ticket-card]:m-0 [&>.ticket-card]:flex-[0_1_17rem]">
                        <For each={children()} keyed={(c) => c.id}>
                          {(child) => (
                            <EpicCard
                              epic={child()}
                              tickets={members().filter(
                                (tk) =>
                                  tk.epicId &&
                                  epicFamilyIds(props.epics, child().id).has(tk.epicId),
                              )}
                            />
                          )}
                        </For>
                        <For each={direct()} keyed={(tk) => tk.id}>
                          {(tk) => <TicketCard ticket={tk()} showStatus />}
                        </For>
                        <Show when={!members().length && !children().length}>
                          <p class="m-0 text-center text-sm text-ink-muted">
                            {t("tickets.epicEmpty")}
                          </p>
                        </Show>
                      </div>
                    }
                  >
                    <div class="mt-4 grid gap-4">
                      <Show when={children().length > 0}>
                        <div class="epic-folder-grid flex flex-wrap justify-center gap-3 [&>.epic-stack]:m-0 [&>.epic-stack]:flex-[0_1_17rem]">
                          <For each={children()} keyed={(c) => c.id}>
                            {(child) => (
                              <EpicCard
                                epic={child()}
                                tickets={members().filter(
                                  (tk) =>
                                    tk.epicId &&
                                    epicFamilyIds(props.epics, child().id).has(tk.epicId),
                                )}
                              />
                            )}
                          </For>
                        </div>
                      </Show>
                      <For each={waves()} keyed={(w) => w.index}>
                        {(wave) => (
                          <section class="grid gap-2">
                            <h3 class="m-0 text-xs font-semibold uppercase tracking-wider text-ink-muted">
                              {t("tickets.epicWaveLabel", { index: wave().index })}
                            </h3>
                            <div class="epic-folder-grid flex flex-wrap gap-3 [&>.ticket-card]:m-0 [&>.ticket-card]:flex-[0_1_17rem]">
                              <For each={wave().tickets} keyed={(tk) => tk.id}>
                                {(tk) => <TicketCard ticket={tk()} showStatus />}
                              </For>
                            </div>
                          </section>
                        )}
                      </For>
                    </div>
                  </Show>
                </>
              );
            }}
          </Show>
        </DialogContent>
      </Dialog>
      <Show when={editing() && selected()}>
        <EpicEditor
          current={selected()}
          epics={props.epics}
          pending={props.pending}
          onClose={closeEditor}
          onSave={async (input) => {
            if (await props.onSaveEpic(input, selected())) closeEditor();
          }}
        />
      </Show>
    </>
  );
}
