/** Surface context selects the next request's existing authority, never grants approval. */
export function assistantContext(input: { ticketChangeId: string | undefined }): "plan" | "build" {
  return input.ticketChangeId ? "build" : "plan";
}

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

export function isDesktopBackgroundKey(value: unknown): value is DesktopBackgroundKey {
  return typeof value === "string" && desktopBackgroundKeys.includes(value as DesktopBackgroundKey);
}

type GroupableTicket = { id: string; epicId?: string | null };

type EpicLabel = { id: string; title: string; parentId?: string | null };

type BoardGroup<T> =
  | { kind: "ticket"; ticket: T }
  | { kind: "epic"; epic: EpicLabel; tickets: T[] };

/** Group one stage only, preserving the first occurrence and every member's order. */
export function boardGroups<T extends GroupableTicket>(
  tickets: readonly T[],
  epics: readonly EpicLabel[],
): BoardGroup<T>[] {
  const labels = new Map(epics.map((epic) => [epic.id, epic]));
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

const REVIEW_ATTENTION_STATES = new Set(["failed", "stopped", "uncertain"]);

const ACTIVE_REVIEW_CHANGE_STATES = new Set(["active", "starting", "failed"]);

const ACTIVE_TURN_STATES = new Set(["pending", "dispatching", "running"]);

export type TicketBoardStatusCode =
  | "delivered"
  | "cancelled"
  | "completed"
  | "delivering"
  | "cancelling"
  | "review-needs-attention"
  | "preparing-review"
  | "independent-review"
  | "change-starting"
  | "change-failed"
  | "needs-attention"
  | "implementation"
  | "implementation-paused"
  | "stopped"
  | "verified"
  | "verification-failed"
  | "verification-running"
  | "verification-starting"
  | "verification-pending"
  | "requirements"
  | "idea";

export const BOARD_STATUS_LABELS: Readonly<Record<TicketBoardStatusCode, string>> = {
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
};

const HISTORY_STATUS_CODES = new Set<TicketBoardStatusCode>([
  "delivered",
  "cancelled",
  "completed",
]);
const REVIEW_STATUS_CODES = new Set<TicketBoardStatusCode>([
  "delivering",
  "review-needs-attention",
  "preparing-review",
  "independent-review",
  "verified",
  "verification-running",
  "verification-starting",
  "verification-pending",
]);

const TERMINAL_CHANGE_CODES: Record<string, TicketBoardStatusCode> = {
  delivered: "delivered",
  cancelled: "cancelled",
  delivering: "delivering",
  cancelling: "cancelling",
};

const VERIFICATION_STATUS_CODES: Record<string, TicketBoardStatusCode> = {
  succeeded: "verified",
  failed: "verification-failed",
  running: "verification-running",
  "runner-starting": "verification-starting",
  pending: "verification-pending",
};

function hasCurrentImplementation(input: TicketBoardInput) {
  if (
    input.buildTurnPurpose === "review" &&
    ACTIVE_REVIEW_CHANGE_STATES.has(input.changeState ?? "")
  )
    return false;
  return (
    ["starting", "failed", "cancelling"].includes(input.changeState ?? "") ||
    ["pending", "dispatching", "running", "uncertain", "failed", "stopped"].includes(
      input.buildTurnState ?? "",
    ) ||
    ["starting", "working", "waiting", "failed", "stopped"].includes(
      input.implementationState ?? "",
    )
  );
}

export function ticketBoardStage(input: TicketBoardInput): BoardStage | "history" {
  const code = ticketBoardStatusCode(input);
  if (HISTORY_STATUS_CODES.has(code)) return "history";
  if (REVIEW_STATUS_CODES.has(code)) return "review";
  if (code === "requirements") return "requirements";
  return code === "idea" ? "ideas" : "implementation";
}

function reviewTurnStatusCode(
  input: TicketBoardInput,
  allowPreparing: boolean,
): TicketBoardStatusCode | undefined {
  if (input.buildTurnPurpose !== "review" || input.buildTurnState === "completed") return undefined;
  if (REVIEW_ATTENTION_STATES.has(input.buildTurnState ?? "")) return "review-needs-attention";
  if (allowPreparing && input.changeState === "starting") return "preparing-review";
  return "independent-review";
}

function implementationStatusCode(input: TicketBoardInput): TicketBoardStatusCode {
  if (input.buildTurnState === "uncertain") return "needs-attention";
  if (ACTIVE_TURN_STATES.has(input.buildTurnState ?? "")) return "implementation";
  if (input.buildTurnState === "failed" || input.implementationState === "failed")
    return "implementation-paused";
  if (input.buildTurnState === "stopped" || input.implementationState === "stopped")
    return "stopped";
  return "implementation";
}

export function ticketBoardStatusCode(input: TicketBoardInput): TicketBoardStatusCode {
  const terminal =
    (input.changeState && TERMINAL_CHANGE_CODES[input.changeState]) ||
    (input.ticketState === "cancelled"
      ? "cancelled"
      : input.ticketState === "done"
        ? "completed"
        : undefined);
  if (terminal) return terminal;
  if (ACTIVE_REVIEW_CHANGE_STATES.has(input.changeState ?? "")) {
    const activeReview = reviewTurnStatusCode(input, true);
    if (activeReview) return activeReview;
  }
  if (input.changeState === "starting") return "change-starting";
  if (input.changeState === "failed") return "change-failed";
  const review = reviewTurnStatusCode(input, false);
  if (review) return review;
  if (hasCurrentImplementation(input)) return implementationStatusCode(input);
  const verificationCode =
    input.verificationState && VERIFICATION_STATUS_CODES[input.verificationState];
  if (verificationCode) return verificationCode;
  if (input.changeState || input.ticketState === "in-progress") return "implementation";
  return input.ticketState === "ready" ? "requirements" : "idea";
}

export function ticketBoardStatus(input: TicketBoardInput): string {
  return BOARD_STATUS_LABELS[ticketBoardStatusCode(input)];
}

type DeliveryBlockReason = "promotion-failed" | "merge-unconfirmed" | "in-progress";

export type DeliveryBlock = { title: string; reason: DeliveryBlockReason };

type DeliveryQueueChange = {
  id: string;
  ticketId: string;
  mergeState?: string | null | undefined;
  promotionState?: string | null | undefined;
};

const DELIVERY_BLOCK_PRIORITY: readonly DeliveryBlockReason[] = [
  "promotion-failed",
  "merge-unconfirmed",
  "in-progress",
];

// Mirrors the Delivery claim: one Change per Project owns an unfinished merge or Staging
// Promotion, and later approved Deliveries wait behind it. A failed merge releases the slot.
export function deliveryBlocker(
  own: { id: string; mergeState?: string | null | undefined },
  changes: readonly DeliveryQueueChange[],
): { ticketId: string; reason: DeliveryBlockReason } | undefined {
  if (own.mergeState && own.mergeState !== "pending") return undefined;
  const reasons = new Map<DeliveryBlockReason, string>();
  for (const change of changes) {
    if (change.id === own.id || !change.mergeState || change.mergeState === "failed") continue;
    if (change.mergeState === "succeeded" && change.promotionState === "succeeded") continue;
    const reason: DeliveryBlockReason =
      change.promotionState === "failed"
        ? "promotion-failed"
        : change.mergeState === "ambiguous"
          ? "merge-unconfirmed"
          : "in-progress";
    // A stopped queue explains more than one that is merely busy.
    if (!reasons.has(reason)) reasons.set(reason, change.ticketId);
  }
  for (const reason of DELIVERY_BLOCK_PRIORITY) {
    const ticketId = reasons.get(reason);
    if (ticketId) return { ticketId, reason };
  }
  return undefined;
}

export function deliveryCleanupProgress(cleanupError: string | undefined, cleanupPending = false) {
  if (!cleanupError) {
    return cleanupPending
      ? "Delivery is complete. Kabiro is cleaning up temporary resources. No action needed."
      : undefined;
  }
  // Promotion retains this marker until its automatic resource cleanup settles.
  return cleanupError === "Delivery cleanup pending"
    ? "Delivery is complete. Kabiro is cleaning up temporary resources. No action needed."
    : "Delivery is complete. Resource cleanup needs attention; the delivered version is retained.";
}

type WorkspacePresenceInput = {
  changeState?: string | undefined;
  runtimeState?: string | undefined;
  implementationState?: string | undefined;
  connectionInterrupted?: boolean | undefined;
};

const CHANGE_PREFIX_LABELS: Record<string, string> = {
  delivered: "Delivered",
  cancelled: "Change cancelled",
  cancelling: "Change cancelling",
  delivering: "Delivery in progress",
};

const RUNTIME_LABELS: Record<string, string> = {
  stopping: "Workspace stopping",
  stopped: "Workspace stopped",
  pausing: "Workspace pausing",
  paused: "Workspace paused",
  resuming: "Workspace resuming",
  failed: "Workspace failed",
};

export function workspacePresence(input: WorkspacePresenceInput): string {
  const changePrefix = input.changeState ? CHANGE_PREFIX_LABELS[input.changeState] : undefined;
  if (changePrefix) return changePrefix;
  const runtimeLabel = input.runtimeState ? RUNTIME_LABELS[input.runtimeState] : undefined;
  if (runtimeLabel) return runtimeLabel;
  if (
    input.connectionInterrupted &&
    (input.runtimeState === "starting" || input.runtimeState === "ready")
  )
    return "Workspace reconnecting";
  if (input.runtimeState === "create-intended" || input.runtimeState === "starting")
    return "Workspace starting";
  if (input.runtimeState === "ready")
    return input.implementationState === "working" ? "Implementation running" : "Workspace ready";
  if (input.changeState === "starting") return "Workspace starting";
  if (input.changeState === "failed") return "Change failed";
  if (input.implementationState && input.implementationState !== "idle")
    return "Workspace status unavailable";
  return "Workspace starts with implementation";
}
