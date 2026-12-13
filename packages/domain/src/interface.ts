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
  if (
    input.ticketState === "done" ||
    input.ticketState === "cancelled" ||
    input.changeState === "delivered" ||
    input.changeState === "cancelled"
  )
    return "history";
  if (input.changeState === "delivering") return "review";
  if (hasCurrentImplementation(input)) return "implementation";
  if (
    ["pending", "runner-starting", "running", "succeeded"].includes(input.verificationState ?? "")
  )
    return "review";
  if (input.changeState || input.ticketState === "in-progress") return "implementation";
  return input.ticketState === "ready" ? "requirements" : "ideas";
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

const DELIVERY_BLOCK_MESSAGES: Record<DeliveryBlockReason, (title: string) => string> = {
  "promotion-failed": (t) =>
    `Waiting for "${t}". Its Main Preview failed, so Delivery is paused for this Project until that Ticket retries Main Preview. The approved version is retained and merges afterwards.`,
  "merge-unconfirmed": (t) =>
    `Waiting for "${t}". Its merge is unconfirmed, so Delivery is paused until Kabiro confirms the outcome. The approved version is retained and merges afterwards.`,
  "in-progress": (t) =>
    `Waiting for "${t}" to finish Delivery. Deliveries run one at a time; the approved version merges next. No action needed.`,
};

function deliveryBlockMessage(block: DeliveryBlock) {
  const title = block.title.length > 80 ? `${block.title.slice(0, 79)}…` : block.title;
  return DELIVERY_BLOCK_MESSAGES[block.reason](title);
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

export type TicketProgressInput = {
  ticketState: string;
  changeState?: string | undefined;
  turnState?: string | undefined;
  turnPurpose?: string | undefined;
  implementationState?: string | undefined;
  building?: boolean | undefined;
  preparing?: boolean | undefined;
  verificationState?: string | undefined;
  verificationFailureKind?: string | undefined;
  verificationSummary?: string | undefined;
  verificationPreparationFailure?: string | undefined;
  verificationComputeWait?: boolean | undefined;
  correctionState?: string | undefined;
  reviewState?: string | undefined;
  checksPaused?: boolean | undefined;
  checksRetryable?: boolean | undefined;
  threads?: number | undefined;
  approved?: boolean | undefined;
  cleanupError?: string | undefined;
  cleanupPending?: boolean | undefined;
  promotionState?: string | undefined;
  deliveryBlock?: DeliveryBlock | undefined;
  canDevelop?: boolean | undefined;
  planning?: boolean | undefined;
  technicalPlanningOutstanding?: boolean | undefined;
  awaitingAnswer?: boolean | undefined;
};

const ACTIVE_STATES = new Set(["pending", "dispatching", "running"]);

const STOPPED_OR_FAILED = new Set(["stopped", "failed"]);

const INCOMPLETE_REVIEW = new Set(["failed", "stopped", "uncertain", "incomplete"]);

const VERIFICATION_FAILURE_MESSAGES: Record<string, string> = {
  cancelled:
    "Verification did not complete its checks. Inspect the Forgejo run; no application defect was established and no code correction was started.",
  skipped:
    "Verification did not complete its checks. Inspect the Forgejo run; no application defect was established and no code correction was started.",
  unavailable:
    "Verification failed, but the failed-step diagnosis is unavailable. Inspect the Forgejo run; no automatic code correction was started.",
};

function terminalOrPausedProgress(input: TicketProgressInput): string | undefined {
  if (input.changeState === "delivered")
    return (
      deliveryCleanupProgress(input.cleanupError, input.cleanupPending) ??
      "The verified version was delivered to Staging. No action needed."
    );
  if (input.ticketState === "cancelled" || input.changeState === "cancelled")
    return "Work was cancelled. Source and history are retained; nothing restarts automatically.";
  if (input.changeState === "cancelling")
    return "Kabiro is stopping the work. Source and history are retained.";
  if (input.turnState === "uncertain")
    return "The last agent outcome is unconfirmed. Check the retained work before starting another request; Kabiro has not replayed it.";
  if (input.checksPaused)
    return "The submitted version is retained. Resume checks to continue without repeating implementation.";
  return undefined;
}

function implementationIssueProgress(
  input: TicketProgressInput,
  implementationState: string | undefined,
): string | undefined {
  const isReviewTurn = input.turnPurpose === "review";
  const activeImpl =
    Boolean(input.building) && !isReviewTurn && ACTIVE_STATES.has(input.turnState ?? "");
  if (
    !isReviewTurn &&
    (input.turnState === "stopped" || (implementationState === "stopped" && !activeImpl))
  )
    return "Implementation is stopped. Retained code is not lost; resume deliberately when ready.";
  if (implementationState === "waiting")
    return "Implementation needs an answer. Open the Coding conversation to continue.";
  if (isReviewTurn && input.changeState === "failed")
    return "Review preparation failed. The submitted version is retained. Retry review to continue without repeating implementation.";
  if (
    input.changeState === "failed" ||
    (!isReviewTurn &&
      (input.turnState === "failed" || (implementationState === "failed" && !activeImpl)))
  )
    return "Implementation could not finish. The Coding conversation shows the saved failure and offers Retry; retained work is kept.";
  return undefined;
}

function activeWorkflowProgress(input: TicketProgressInput): string | undefined {
  if (input.changeState === "delivering") {
    if (input.promotionState === "failed")
      return "The verified version is merged, but Main Preview failed. Correct its setup and retry Main Preview. The previous Preview is retained.";
    return input.deliveryBlock
      ? deliveryBlockMessage(input.deliveryBlock)
      : "Delivery is in progress. Kabiro keeps the existing Staging Preview until the replacement is ready.";
  }
  if (ACTIVE_STATES.has(input.correctionState ?? "")) {
    const failure =
      input.verificationState === "failed" &&
      input.verificationFailureKind === "check-failed" &&
      input.verificationSummary
        ? input.verificationSummary.slice(0, 220)
        : "A check or review found a problem.";
    return `${failure} Automatic correction is in progress; fresh checks follow. No action needed.`;
  }
  if (input.building && input.turnPurpose !== "review") {
    return input.preparing
      ? "Kabiro is preparing the implementation. Approved requirements and existing code are retained. No action needed."
      : "The approved requirements are being implemented. Checks and independent review follow submission. No action needed.";
  }
  return undefined;
}

function preChangeProgress(input: TicketProgressInput): string {
  if (input.awaitingAnswer)
    return "The Interview is waiting for your answer. Answer its question in the Assistant to continue; requirements are not ready to implement yet.";
  if (input.planning) return "Planning is in progress. Review the proposal when it is ready.";
  if (input.technicalPlanningOutstanding)
    return "Technical planning is unfinished. Continue technical planning before implementation.";
  if (input.ticketState === "ready")
    return "Requirements are saved. Confirm the scope with Implement when ready.";
  if (input.ticketState === "done") return "This Ticket is complete. Its history is retained.";
  return "Define the intended change and acceptance criteria before commissioning implementation.";
}

function verificationSucceededProgress(input: TicketProgressInput): string {
  if (input.reviewState === "passed") {
    if (input.threads)
      return "Checks and independent review passed. Recheck and resolve the open Threads before Delivery.";
    if (input.approved && input.deliveryBlock) return deliveryBlockMessage(input.deliveryBlock);
    if (input.approved)
      return "Delivery is approved for the exact verified version. Kabiro is preparing its merge and Staging Preview.";
    return input.canDevelop
      ? "Checks and independent review passed. Review the result and approve Delivery when ready."
      : "Checks and independent review passed. A developer can review the result and approve Delivery.";
  }
  return input.reviewState === "changes-requested"
    ? "Independent review found problems. Delivery stays blocked while the findings are checked and corrected."
    : "Implementation passed its checks. Independent review is next or in progress. No action needed.";
}

function verificationPhaseProgress(input: TicketProgressInput): string {
  if (input.verificationState === "failed") {
    if (input.verificationFailureKind === "execution-failed")
      return input.checksRetryable
        ? "The check environment failed before execution. Fix its setup, then Retry checks. The submitted version is retained."
        : "Verification could not execute its checks. Inspect the runner or job setup; application correctness remains unverified.";
    return (
      VERIFICATION_FAILURE_MESSAGES[input.verificationFailureKind ?? ""] ??
      "A verification check failed. Inspect the failed job; Delivery is blocked until fresh checks and review pass."
    );
  }
  if (input.verificationState === "succeeded") return verificationSucceededProgress(input);
  if (input.verificationState === "pending" || input.verificationState === "runner-starting") {
    if (input.verificationPreparationFailure)
      return "Check preparation needs attention. Open checks for the recorded setup issue. The submitted version is retained.";
    return input.verificationComputeWait &&
      input.changeState === "active" &&
      !input.checksRetryable &&
      !input.reviewState
      ? "Checks will start automatically when capacity is available. No action needed."
      : "Implementation is submitted. Kabiro is preparing fresh checks for that exact version.";
  }
  if (input.verificationState === "running")
    return "Implementation is submitted. Kabiro is running fresh checks on that exact version. No action needed.";
  if (input.verificationState === "cancelled")
    return "Checks were stopped. The submitted version remains unverified; inspect the run before continuing.";
  return "The submitted implementation is retained. Verification must finish before independent review and Delivery.";
}

// A read projection of known state, never an inferred result or a work command.
export function ticketProgress(input: TicketProgressInput): string {
  const implState =
    input.turnPurpose !== "review" && STOPPED_OR_FAILED.has(input.turnState ?? "")
      ? input.turnState
      : input.implementationState;
  const early =
    terminalOrPausedProgress(input) ??
    implementationIssueProgress(input, implState) ??
    activeWorkflowProgress(input);
  if (early) return early;
  if (!input.changeState) return preChangeProgress(input);
  if (
    INCOMPLETE_REVIEW.has(input.reviewState ?? "") ||
    (input.turnPurpose === "review" && STOPPED_OR_FAILED.has(input.turnState ?? ""))
  )
    return "Checks passed, but independent review is incomplete. Inspect its findings before explicitly retrying review.";
  if (implState && implState !== "committed" && input.turnPurpose !== "review")
    return "Retained changes are not submitted. Finish implementation before treating earlier checks as current.";
  return verificationPhaseProgress(input);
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
