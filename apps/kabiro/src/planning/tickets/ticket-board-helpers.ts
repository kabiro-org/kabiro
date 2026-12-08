import { createEffect, createSignal, onCleanup } from "solid-js";
import type { BoardStage } from "#domain/interface/ticket-board";
import { epicFamilyIds } from "#domain/ticket/epic";
import type { Ticket } from "../../coding/change/contracts";
import { type TranslationKey, t } from "../../app/i18n/client";
import type { InboxItem } from "../inbox/contracts";
import type { Epic } from "../projects/contracts";

export const BOARD_STAGE_KEYS: Readonly<Record<BoardStage, TranslationKey>> = {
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

export function formatLocalizedBoardStatus(status: string): string {
  const key = BOARD_STATUS_KEYS[status];
  return key ? t(key) : status;
}

export function needsYouCta(item: InboxItem): string {
  if (item.target === "review" || item.target === "ticket") return t("tickets.ctaReview");
  if (item.target === "coding") return t("tickets.ctaCheckBuild");
  return t("tickets.ctaReply");
}

export function indexNeedsYouByTicketID(
  items: readonly InboxItem[] | undefined,
): Map<string, InboxItem> {
  const map = new Map<string, InboxItem>();
  for (const item of items ?? []) {
    if (!item.ticketId) continue;
    const existing = map.get(item.ticketId);
    // Prioritize review CTA for review items so cards in REVIEW show "Review →".
    if (!existing || (existing.target !== "review" && item.target === "review")) {
      map.set(item.ticketId, item);
    }
  }
  return map;
}

export function emptyRootEpics(epics: readonly Epic[], tickets: readonly Ticket[]): Epic[] {
  return epics.filter((epic) => {
    if (epic.parentId && epics.some((parent) => parent.id === epic.parentId)) return false;
    const ids = epicFamilyIds(epics, epic.id);
    return !tickets.some((ticket) => ticket.epicId && ids.has(ticket.epicId));
  });
}

export function sortStageTickets(
  tickets: readonly Ticket[],
  stageId: BoardStage,
  stageOf: (ticket: Ticket) => BoardStage | "history",
  attention: ReadonlyMap<string, InboxItem>,
): Ticket[] {
  const stageTickets = tickets.filter((ticket) => stageOf(ticket) === stageId);
  if (attention.size === 0) return stageTickets;
  return [...stageTickets].sort(
    (a, b) => Number(attention.has(b.id)) - Number(attention.has(a.id)),
  );
}

type StageEntry = readonly [string, BoardStage | "history"];

function seedKnownStages(
  knownStages: Map<string, BoardStage | "history">,
  entries: readonly StageEntry[],
): void {
  knownStages.clear();
  for (const [id, stage] of entries) knownStages.set(id, stage);
}

function isDisjointReplacement(
  knownStages: ReadonlyMap<string, BoardStage | "history">,
  entries: readonly StageEntry[],
): boolean {
  return (
    knownStages.size > 0 && entries.length > 1 && entries.every(([id]) => !knownStages.has(id))
  );
}

function diffStageEntries(
  knownStages: Map<string, BoardStage | "history">,
  entries: readonly StageEntry[],
  onImpact: (ticketID: string) => void,
): void {
  const nextIDs = new Set<string>();
  for (const [id, stage] of entries) {
    nextIDs.add(id);
    const previousStage = knownStages.get(id);
    if (previousStage === undefined || previousStage !== stage) onImpact(id);
    knownStages.set(id, stage);
  }
  for (const id of [...knownStages.keys()]) {
    if (!nextIDs.has(id)) knownStages.delete(id);
  }
}

export function createStageImpactTracker(options: {
  tickets: () => readonly Ticket[];
  stage: (ticket: Ticket) => BoardStage | "history";
  incomplete: () => boolean;
}) {
  const [impactedTicketIDs, setImpactedTicketIDs] = createSignal<ReadonlySet<string>>(new Set());
  let stagesHydrated = false;
  const knownStages = new Map<string, BoardStage | "history">();
  const impactTimers = new Map<string, ReturnType<typeof setTimeout>>();

  onCleanup(() => {
    for (const timer of impactTimers.values()) clearTimeout(timer);
    impactTimers.clear();
  });

  function clearImpact(ticketID: string) {
    impactTimers.delete(ticketID);
    setImpactedTicketIDs((previous) => {
      if (!previous.has(ticketID)) return previous;
      const next = new Set(previous);
      next.delete(ticketID);
      return next;
    });
  }

  function triggerCardImpact(ticketID: string) {
    const existingTimer = impactTimers.get(ticketID);
    if (existingTimer) clearTimeout(existingTimer);
    setImpactedTicketIDs((previous) =>
      previous.has(ticketID) ? previous : new Set([...previous, ticketID]),
    );
    impactTimers.set(
      ticketID,
      setTimeout(() => clearImpact(ticketID), 450),
    );
  }

  createEffect(
    () =>
      ({
        entries: options.tickets().map((ticket) => [ticket.id, options.stage(ticket)] as const),
        incomplete: options.incomplete(),
      }) as const,
    ({ entries, incomplete }) => {
      if (!stagesHydrated) {
        if (entries.length === 0 && incomplete) return;
        seedKnownStages(knownStages, entries);
        stagesHydrated = true;
        return;
      }
      // Treat a full disjoint replacement (e.g. switching projects) as a fresh baseline.
      if (isDisjointReplacement(knownStages, entries)) {
        seedKnownStages(knownStages, entries);
        return;
      }
      diffStageEntries(knownStages, entries, triggerCardImpact);
    },
  );

  return impactedTicketIDs;
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

function isEditableEventTarget(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  return EDITABLE_TAGS.has(element.tagName) || element.isContentEditable;
}

function isTriageKeyCandidate(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return false;
  return event.key === "j" || event.key === "k" || event.key === "Escape";
}

function nextCardIndex(key: "j" | "k", index: number, total: number): number {
  if (key === "j") return index < 0 ? 0 : (index + 1) % total;
  return index < 0 ? total - 1 : (index - 1 + total) % total;
}

function handleBoardTriageKeyDown(event: KeyboardEvent, board: HTMLDivElement | undefined): void {
  if (!isTriageKeyCandidate(event)) return;
  if (!board?.isConnected || board.offsetParent === null) return;
  if (document.querySelector('dialog[open], [role="dialog"], [role="menu"]')) return;
  if (isEditableEventTarget(event.target)) return;
  const cards = [...board.querySelectorAll<HTMLButtonElement>(".ticket-card-body:not(:disabled)")];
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
  const nextCard = cards[nextCardIndex(event.key as "j" | "k", index, cards.length)];
  nextCard?.focus({ preventScroll: false });
  nextCard?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

export function createBoardKeyboardTriage(options: {
  historyOpen: () => boolean;
  board: () => HTMLDivElement | undefined;
}): void {
  // Linear keyboard triage: J/K step cleanly across visible board cards, Enter opens the focused card.
  createEffect(options.historyOpen, (historyOpen) => {
    if (historyOpen || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => handleBoardTriageKeyDown(event, options.board());
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });
}
