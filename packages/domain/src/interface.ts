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

/** Group one stage only, preserving the first occurrence and every member's order. */
export function boardGroups<T extends { id: string; epicId?: string | null }>(
  tickets: readonly T[],
  epics: readonly EpicLabel[],
): BoardGroup<T>[] {
  const labels = new Map(epics.map((e) => [e.id, e]));
  const groups = new Map<string, Extract<BoardGroup<T>, { kind: "epic" }>>();
  const entries: BoardGroup<T>[] = [];
  for (const ticket of tickets) {
    let epic = ticket.epicId ? labels.get(ticket.epicId) : undefined;
    const visited = new Set<string>();
    while (epic?.parentId && labels.has(epic.parentId) && !visited.has(epic.parentId)) {
      visited.add(epic.id);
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

export const BOARD_STATUS_LABELS = {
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
  "needs-attention": "Needs attention",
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
  input: TicketBoardInput,
  allowPreparing: boolean,
): TicketBoardStatusCode | undefined {
  if (input.buildTurnPurpose !== "review" || input.buildTurnState === "completed") return undefined;
  if (input.buildTurnState === "failed" || input.buildTurnState === "stopped")
    return "review-needs-attention";
  return allowPreparing && input.changeState === "starting"
    ? "preparing-review"
    : "independent-review";
}

function hasCurrentImplementation(input: TicketBoardInput) {
  if (input.buildTurnPurpose === "review" && ACTIVE_REVIEW_CHANGES.has(input.changeState ?? ""))
    return false;
  return (
    ["starting", "failed", "cancelling"].includes(input.changeState ?? "") ||
    ["pending", "dispatching", "running", "failed", "stopped"].includes(
      input.buildTurnState ?? "",
    ) ||
    ["starting", "working", "waiting", "failed", "stopped"].includes(
      input.implementationState ?? "",
    )
  );
}

function implementationStatus(input: TicketBoardInput): TicketBoardStatusCode {
  if (["pending", "dispatching", "running"].includes(input.buildTurnState ?? ""))
    return "implementation";
  if (input.buildTurnState === "failed" || input.implementationState === "failed")
    return "implementation-paused";
  return input.buildTurnState === "stopped" || input.implementationState === "stopped"
    ? "stopped"
    : "implementation";
}

export function ticketBoardStatusCode(input: TicketBoardInput): TicketBoardStatusCode {
  const terminal =
    (input.changeState && TERMINAL_CHANGES[input.changeState]) ||
    (input.ticketState === "cancelled"
      ? "cancelled"
      : input.ticketState === "done"
        ? "completed"
        : undefined);
  if (terminal) return terminal;
  if (ACTIVE_REVIEW_CHANGES.has(input.changeState ?? "")) {
    const activeReview = reviewTurnStatus(input, true);
    if (activeReview) return activeReview;
  }
  if (input.changeState === "starting") return "change-starting";
  if (input.changeState === "failed") return "change-failed";
  const review = reviewTurnStatus(input, false);
  if (review) return review;
  if (hasCurrentImplementation(input)) return implementationStatus(input);
  const verificationCode = input.verificationState && VERIFICATION_CODES[input.verificationState];
  if (verificationCode) return verificationCode;
  if (input.changeState || input.ticketState === "in-progress") return "implementation";
  return input.ticketState === "ready" ? "requirements" : "idea";
}

export function ticketBoardStage(input: TicketBoardInput): BoardStage | "history" {
  const code = ticketBoardStatusCode(input);
  if (HISTORY_CODES.has(code)) return "history";
  if (REVIEW_CODES.has(code)) return "review";
  return code === "requirements" ? "requirements" : code === "idea" ? "ideas" : "implementation";
}

export const ticketBoardStatus = (input: TicketBoardInput): string =>
  BOARD_STATUS_LABELS[ticketBoardStatusCode(input)];

type DeliveryBlockReason = "promotion-failed" | "merge-unconfirmed" | "in-progress";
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
    if (c.id === own.id || !c.mergeState || c.mergeState === "failed") continue;
    if (c.mergeState === "succeeded" && c.promotionState === "succeeded") continue;
    const reason: DeliveryBlockReason =
      c.promotionState === "failed"
        ? "promotion-failed"
        : c.mergeState === "ambiguous"
          ? "merge-unconfirmed"
          : "in-progress";
    if (!reasons.has(reason)) reasons.set(reason, c.ticketId);
  }
  for (const reason of ["promotion-failed", "merge-unconfirmed", "in-progress"] as const) {
    const ticketId = reasons.get(reason);
    if (ticketId) return { ticketId, reason };
  }
  return undefined;
}

export function deliveryCleanupProgress(cleanupError: string | undefined, cleanupPending = false) {
  if (!cleanupError)
    return cleanupPending
      ? "Delivery is complete. Kabiro is cleaning up temporary resources. No action needed."
      : undefined;
  return cleanupError === "Delivery cleanup pending"
    ? "Delivery is complete. Kabiro is cleaning up temporary resources. No action needed."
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

export function workspacePresence(input: {
  changeState?: string | undefined;
  runtimeState?: string | undefined;
  implementationState?: string | undefined;
  connectionInterrupted?: boolean | undefined;
}): string {
  const label =
    (input.changeState && CHANGE_PREFIX_LABELS[input.changeState]) ||
    (input.runtimeState && RUNTIME_LABELS[input.runtimeState]);
  if (label) return label;
  if (
    input.connectionInterrupted &&
    (input.runtimeState === "starting" || input.runtimeState === "ready")
  )
    return "Workspace reconnecting";
  if (input.runtimeState === "starting" || input.changeState === "starting")
    return "Workspace starting";
  if (input.runtimeState === "ready")
    return input.implementationState === "working" ? "Implementation running" : "Workspace ready";
  if (input.changeState === "failed") return "Change failed";
  return input.implementationState && input.implementationState !== "idle"
    ? "Workspace status unavailable"
    : "Workspace starts with implementation";
}
