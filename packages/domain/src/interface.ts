export const assistantContext = (input: {
  ticketChangeId: string | undefined;
}): "plan" | "build" => (input.ticketChangeId ? "build" : "plan");

export const desktopBackgroundKeys = [
  "seaport-at-sunrise",
  "the-harvesters",
  "vesuvius-from-portici",
  "gulf-of-marseille",
  "grand-canal-venice",
  "keelmen-by-moonlight",
] as const;
export type DesktopBackgroundKey = (typeof desktopBackgroundKeys)[number];
export const defaultDesktopBackgroundKey: DesktopBackgroundKey = "seaport-at-sunrise";
export const isDesktopBackgroundKey = (value: unknown): value is DesktopBackgroundKey =>
  typeof value === "string" && desktopBackgroundKeys.includes(value as DesktopBackgroundKey);

type EpicLabel = { id: string; title: string; parentId?: string | null };
type BoardGroup<T> =
  { kind: "ticket"; ticket: T } | { kind: "epic"; epic: EpicLabel; tickets: T[] };

export function boardGroups<T extends { id: string; epicId?: string | null }>(
  tickets: readonly T[],
  epics: readonly EpicLabel[],
): BoardGroup<T>[] {
  const labels = new Map(epics.map((e) => [e.id, e]));
  const groups = new Map<string, Extract<BoardGroup<T>, { kind: "epic" }>>();
  const entries: BoardGroup<T>[] = [];
  for (const ticket of tickets) {
    let epic = ticket.epicId ? labels.get(ticket.epicId) : undefined;
    const seen = new Set<string>();
    while (epic?.parentId && labels.has(epic.parentId) && !seen.has(epic.parentId)) {
      seen.add(epic.id);
      epic = labels.get(epic.parentId);
    }
    if (!epic) {
      entries.push({ kind: "ticket", ticket });
      continue;
    }
    let group = groups.get(epic.id);
    if (!group) {
      group = { kind: "epic", epic, tickets: [] };
      groups.set(epic.id, group);
      entries.push(group);
    }
    group.tickets.push(ticket);
  }
  return entries;
}

export const boardStages = [
  { id: "ideas", label: "Ideas" },
  { id: "requirements", label: "Requirements" },
  { id: "implementation", label: "Implementation" },
  { id: "review", label: "Review" },
] as const;
export type BoardStage = (typeof boardStages)[number]["id"];

export type TicketBoardInput = {
  ticketState: "inbox" | "backlog" | "ready" | "in-progress" | "cancelled" | "done";
  changeState?: string | undefined;
  verificationState?: string | undefined;
  buildTurnState?: string | undefined;
  buildTurnPurpose?: string | undefined;
  implementationState?: string | undefined;
};

const BOARD_STATUS_LABELS = {
  delivered: "Delivered",
  cancelled: "Cancelled",
  completed: "Completed",
  delivering: "Delivering",
  cancelling: "Cancelling",
  "review-needs-attention": "Review needs attention",
  "preparing-review": "Preparing independent review",
  "independent-review": "Independent review",
  "change-starting": "Change starting",
  "change-failed": "Change failed",
  implementation: "Implementation",
  "implementation-paused": "Implementation paused",
  stopped: "Stopped",
  verified: "Verified",
  "verification-failed": "Verification failed",
  "verification-running": "Verification running",
  "verification-starting": "Verification starting",
  "verification-pending": "Verification pending",
  requirements: "Requirements",
  idea: "Idea",
} as const;
export type TicketBoardStatusCode = keyof typeof BOARD_STATUS_LABELS;

const HISTORY_CODES = new Set<TicketBoardStatusCode>(["delivered", "cancelled", "completed"]);
const REVIEW_CODES = new Set<TicketBoardStatusCode>([
  "delivering",
  "review-needs-attention",
  "preparing-review",
  "independent-review",
  "verified",
  "verification-running",
  "verification-starting",
  "verification-pending",
]);
const ACTIVE_REVIEW_CHANGES = new Set(["active", "starting", "failed"]);
const ACTIVE_BUILD_TURNS = new Set(["pending", "dispatching", "running"]);
const ACTIVE_IMPL_STATES = new Set(["starting", "working", "waiting"]);
const TERMINAL_CHANGES: Record<string, TicketBoardStatusCode> = {
  delivered: "delivered",
  cancelled: "cancelled",
  delivering: "delivering",
  cancelling: "cancelling",
};
const VERIFICATION_CODES: Record<string, TicketBoardStatusCode> = {
  succeeded: "verified",
  failed: "verification-failed",
  running: "verification-running",
  "runner-starting": "verification-starting",
  pending: "verification-pending",
};

function reviewTurnStatus(
  i: TicketBoardInput,
  allowPreparing: boolean,
): TicketBoardStatusCode | undefined {
  if (i.buildTurnPurpose !== "review" || i.buildTurnState === "completed") return undefined;
  if (i.buildTurnState === "failed" || i.buildTurnState === "stopped")
    return "review-needs-attention";
  return allowPreparing && i.changeState === "starting" ? "preparing-review" : "independent-review";
}

function activeImplementationStatus(i: TicketBoardInput): TicketBoardStatusCode | undefined {
  if (i.buildTurnPurpose === "review" && ACTIVE_REVIEW_CHANGES.has(i.changeState ?? ""))
    return undefined;
  const [turn, impl] = [i.buildTurnState ?? "", i.implementationState ?? ""];
  if (ACTIVE_BUILD_TURNS.has(turn)) return "implementation";
  if (turn === "failed" || impl === "failed") return "implementation-paused";
  if (turn === "stopped" || impl === "stopped") return "stopped";
  return ACTIVE_IMPL_STATES.has(impl) ? "implementation" : undefined;
}

export function ticketBoardStatusCode(i: TicketBoardInput): TicketBoardStatusCode {
  const terminal =
    (i.changeState && TERMINAL_CHANGES[i.changeState]) ||
    (i.ticketState === "cancelled"
      ? "cancelled"
      : i.ticketState === "done"
        ? "completed"
        : undefined);
  if (terminal) return terminal;
  const activeReview = ACTIVE_REVIEW_CHANGES.has(i.changeState ?? "")
    ? reviewTurnStatus(i, true)
    : undefined;
  if (activeReview) return activeReview;
  if (i.changeState === "starting") return "change-starting";
  if (i.changeState === "failed") return "change-failed";
  return (
    reviewTurnStatus(i, false) ??
    activeImplementationStatus(i) ??
    (i.verificationState ? VERIFICATION_CODES[i.verificationState] : undefined) ??
    (i.changeState || i.ticketState === "in-progress"
      ? "implementation"
      : i.ticketState === "ready"
        ? "requirements"
        : "idea")
  );
}

export function ticketBoardStage(input: TicketBoardInput): BoardStage | "history" {
  const code = ticketBoardStatusCode(input);
  if (HISTORY_CODES.has(code)) return "history";
  if (REVIEW_CODES.has(code)) return "review";
  return code === "requirements" ? "requirements" : code === "idea" ? "ideas" : "implementation";
}

export const ticketBoardStatus = (input: TicketBoardInput): string =>
  BOARD_STATUS_LABELS[ticketBoardStatusCode(input)];

type DeliveryBlockReason = "promotion-failed" | "in-progress";
export type DeliveryBlock = { title: string; reason: DeliveryBlockReason };

export function deliveryBlocker(
  own: { id: string; mergeState?: string | null | undefined },
  changes: readonly {
    id: string;
    ticketId: string;
    mergeState?: string | null | undefined;
    promotionState?: string | null | undefined;
  }[],
): { ticketId: string; reason: DeliveryBlockReason } | undefined {
  if (own.mergeState && own.mergeState !== "pending") return undefined;
  const reasons = new Map<DeliveryBlockReason, string>();
  for (const c of changes) {
    if (
      c.id === own.id ||
      !c.mergeState ||
      c.mergeState === "failed" ||
      (c.mergeState === "succeeded" && c.promotionState === "succeeded")
    )
      continue;
    const reason: DeliveryBlockReason =
      c.promotionState === "failed" ? "promotion-failed" : "in-progress";
    if (!reasons.has(reason)) reasons.set(reason, c.ticketId);
  }
  for (const reason of ["promotion-failed", "in-progress"] as const) {
    const ticketId = reasons.get(reason);
    if (ticketId) return { ticketId, reason };
  }
  return undefined;
}

const CLEANUP_PENDING =
  "Delivery is complete. Kabiro is cleaning up temporary resources. No action needed.";
export function deliveryCleanupProgress(cleanupError: string | undefined, cleanupPending = false) {
  if (!cleanupError) return cleanupPending ? CLEANUP_PENDING : undefined;
  return cleanupError === "Delivery cleanup pending"
    ? CLEANUP_PENDING
    : "Delivery is complete. Resource cleanup needs attention; the delivered version is retained.";
}

const CHANGE_PREFIX_LABELS: Record<string, string> = {
  delivered: "Delivered",
  cancelled: "Change cancelled",
  cancelling: "Change cancelling",
  delivering: "Delivery in progress",
};
const RUNTIME_LABELS: Record<string, string> = {
  stopped: "Workspace stopped",
  paused: "Workspace paused",
  failed: "Workspace failed",
};

export function workspacePresence(i: {
  changeState?: string | undefined;
  runtimeState?: string | undefined;
  implementationState?: string | undefined;
  connectionInterrupted?: boolean | undefined;
}): string {
  const label =
    (i.changeState && CHANGE_PREFIX_LABELS[i.changeState]) ||
    (i.runtimeState && RUNTIME_LABELS[i.runtimeState]);
  if (label) return label;
  if (i.connectionInterrupted && (i.runtimeState === "starting" || i.runtimeState === "ready"))
    return "Workspace reconnecting";
  if (i.runtimeState === "starting" || i.changeState === "starting") return "Workspace starting";
  if (i.runtimeState === "ready")
    return i.implementationState === "working" ? "Implementation running" : "Workspace ready";
  if (i.changeState === "failed") return "Change failed";
  return i.implementationState && i.implementationState !== "idle"
    ? "Workspace status unavailable"
    : "Workspace starts with implementation";
}
