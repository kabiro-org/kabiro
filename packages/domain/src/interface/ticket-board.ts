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

function hasCurrentImplementation(input: TicketBoardInput) {
  if (
    input.buildTurnPurpose === "review" &&
    ["active", "starting", "failed"].includes(input.changeState ?? "")
  )
    return false;
  return (
    ["branch-pending", "starting", "failed", "cancelling"].includes(input.changeState ?? "") ||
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
  ) {
    return "history";
  }
  if (input.changeState === "delivering") return "review";
  if (hasCurrentImplementation(input)) return "implementation";
  if (
    ["pending", "runner-starting", "running", "succeeded"].includes(input.verificationState ?? "")
  ) {
    return "review";
  }
  if (input.changeState || input.ticketState === "in-progress") return "implementation";
  if (input.ticketState === "ready") return "requirements";
  return "ideas";
}

const REVIEW_ATTENTION_STATES = new Set(["failed", "stopped", "uncertain"]);
const ACTIVE_REVIEW_CHANGE_STATES = new Set(["active", "starting", "failed"]);
const ACTIVE_TURN_STATES = new Set(["pending", "dispatching", "running"]);
const VERIFICATION_STATUS_LABELS: Record<string, string> = {
  succeeded: "Verified",
  failed: "Verification failed",
  running: "Verification running",
  "runner-starting": "Verification starting",
  pending: "Verification pending",
};

function terminalChangeStatus(input: TicketBoardInput): string | undefined {
  if (input.changeState === "delivered") return "Delivered";
  if (input.changeState === "cancelled" || input.ticketState === "cancelled") return "Cancelled";
  if (input.ticketState === "done") return "Completed";
  if (input.changeState === "delivering") return "Delivering";
  if (input.changeState === "cancelling") return "Cancelling";
  return undefined;
}

function reviewTurnStatus(input: TicketBoardInput, allowPreparing: boolean): string | undefined {
  if (input.buildTurnPurpose !== "review" || input.buildTurnState === "completed") return undefined;
  if (REVIEW_ATTENTION_STATES.has(input.buildTurnState ?? "")) return "Review needs attention";
  if (allowPreparing && input.changeState === "starting") return "Preparing independent review";
  return "Independent review";
}

function implementationStatus(input: TicketBoardInput): string {
  if (input.buildTurnState === "uncertain") return "Needs attention";
  // The latest turn can be preparing while this Session's implementation copy is still stopped.
  if (ACTIVE_TURN_STATES.has(input.buildTurnState ?? "")) return "Implementation";
  if (input.buildTurnState === "failed" || input.implementationState === "failed")
    return "Implementation paused";
  if (input.buildTurnState === "stopped" || input.implementationState === "stopped")
    return "Stopped";
  return "Implementation";
}

export function ticketBoardStatus(input: TicketBoardInput): string {
  const terminal = terminalChangeStatus(input);
  if (terminal) return terminal;

  if (ACTIVE_REVIEW_CHANGE_STATES.has(input.changeState ?? "")) {
    const activeReview = reviewTurnStatus(input, true);
    if (activeReview) return activeReview;
  }
  if (input.changeState === "branch-pending" || input.changeState === "starting") {
    return "Change starting";
  }
  if (input.changeState === "failed") return "Change failed";

  const review = reviewTurnStatus(input, false);
  if (review) return review;

  if (hasCurrentImplementation(input)) return implementationStatus(input);

  const verificationLabel = input.verificationState
    ? VERIFICATION_STATUS_LABELS[input.verificationState]
    : undefined;
  if (verificationLabel) return verificationLabel;

  if (input.changeState || input.ticketState === "in-progress") return "Implementation";
  return input.ticketState === "ready" ? "Requirements" : "Idea";
}
