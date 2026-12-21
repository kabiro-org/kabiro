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

const REVIEW_CODES = new Set(
  "delivering review-needs-attention preparing-review independent-review verified verification-running verification-starting verification-pending".split(
    " ",
  ),
);
const VERIFICATION_CODES: Record<string, TicketBoardStatusCode> = {
  succeeded: "verified",
  failed: "verification-failed",
  running: "verification-running",
  "runner-starting": "verification-starting",
  pending: "verification-pending",
};

const reviewTurnStatus = (
  i: TicketBoardInput,
  allowPreparing: boolean,
): TicketBoardStatusCode | undefined =>
  i.buildTurnPurpose !== "review" || i.buildTurnState === "completed"
    ? undefined
    : i.buildTurnState === "failed" || i.buildTurnState === "stopped"
      ? "review-needs-attention"
      : allowPreparing && i.changeState === "starting"
        ? "preparing-review"
        : "independent-review";

function activeImplStatus(i: TicketBoardInput): TicketBoardStatusCode | undefined {
  if (
    i.buildTurnPurpose === "review" &&
    ["active", "starting", "failed"].includes(i.changeState ?? "")
  )
    return undefined;
  const [turn, impl] = [i.buildTurnState ?? "", i.implementationState ?? ""];
  if (["pending", "dispatching", "running"].includes(turn)) return "implementation";
  if (turn === "failed" || impl === "failed") return "implementation-paused";
  if (turn === "stopped" || impl === "stopped") return "stopped";
  return ["starting", "working", "waiting"].includes(impl) ? "implementation" : undefined;
}

export function ticketBoardStatusCode(i: TicketBoardInput): TicketBoardStatusCode {
  if (
    i.changeState === "delivered" ||
    i.changeState === "cancelled" ||
    i.changeState === "delivering" ||
    i.changeState === "cancelling"
  )
    return i.changeState;
  if (i.ticketState === "cancelled") return "cancelled";
  if (i.ticketState === "done") return "completed";
  if (["active", "starting", "failed"].includes(i.changeState ?? "")) {
    const rev = reviewTurnStatus(i, true);
    if (rev) return rev;
  }
  if (i.changeState === "starting") return "change-starting";
  if (i.changeState === "failed") return "change-failed";
  return (
    reviewTurnStatus(i, false) ??
    activeImplStatus(i) ??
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
  if (code === "delivered" || code === "cancelled" || code === "completed") return "history";
  if (REVIEW_CODES.has(code)) return "review";
  return code === "requirements" ? "requirements" : code === "idea" ? "ideas" : "implementation";
}

export const ticketBoardStatus = (input: TicketBoardInput): string =>
  BOARD_STATUS_LABELS[ticketBoardStatusCode(input)];

export type DeliveryBlock = { title: string; reason: "in-progress" };

export function deliveryBlocker(
  own: { id: string; deliveryState?: string | null | undefined },
  changes: readonly { id: string; deliveryState?: string | null | undefined }[],
): { ticketId: string; reason: "in-progress" } | undefined {
  if (own.deliveryState === "delivered") return undefined;
  const blocking = changes.find((c) => c.id !== own.id && c.deliveryState === "delivering");
  return blocking ? { ticketId: blocking.id, reason: "in-progress" } : undefined;
}

const PRESENCE_LABELS: Record<string, string> = {
  delivered: "Delivered",
  cancelled: "Change cancelled",
  cancelling: "Change cancelling",
  delivering: "Delivery in progress",
  stopped: "Workspace stopped",
  paused: "Workspace paused",
};

export function workspacePresence(i: {
  changeState?: string | undefined;
  runtimeState?: string | undefined;
  implementationState?: string | undefined;
  connectionInterrupted?: boolean | undefined;
}): string {
  const label =
    (i.changeState && PRESENCE_LABELS[i.changeState]) ||
    (i.runtimeState === "failed"
      ? "Workspace failed"
      : i.runtimeState && PRESENCE_LABELS[i.runtimeState]);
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
