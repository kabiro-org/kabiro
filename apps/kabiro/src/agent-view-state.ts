import type { AgentView } from "./agent/contracts";

export type AgentSnapshot = { changeID: string; view: AgentView };

export function createAgentReadFence() {
  let revision = 0;
  let read = 0;
  return {
    beginRead: () => ({ revision, read: ++read }),
    current: (token: { revision: number; read: number }) =>
      token.revision === revision && token.read === read,
    commandPublished: () => {
      revision++;
    },
  };
}

const agentStatusLabels = {
  idle: "Ready to build",
  starting: "Starting",
  working: "Working",
  waiting: "Needs input",
  stopped: "Stopped",
  failed: "Failed",
  committed: "Submitted for verification",
} satisfies Record<AgentView["state"], string>;

export function buildAgentStatus(view: AgentView) {
  if (view.stopPending) return "Stop unconfirmed";
  if (view.state === "stopped") return "Stopped";
  if (view.commitOperation)
    return view.commitOperation.lastError ? "Commit unconfirmed" : "Saving commit";
  if (view.state === "working" && !view.runtimeConnected) return "Reconnecting";
  if (view.turn?.purpose === "review") {
    if (view.state === "working") return "Reviewing";
    if (view.state === "starting") return "Preparing review";
    if (view.state === "committed") return "Review finished";
  }
  return agentStatusLabels[view.state];
}

export function buildAgentHint(view: AgentView) {
  if (view.stopPending) return "Stop saved. Build waits for confirmation.";
  if (view.turn?.purpose === "review") {
    if (view.state === "working")
      return view.runtimeConnected
        ? "Independently checking the submitted version. Product code is read-only."
        : "Reconnecting to the same independent review. Work is not restarted.";
    if (view.state === "committed")
      return "Independent review finished. Check its findings before Delivery.";
    if (view.state === "failed" && view.turn.state !== "uncertain")
      return "Review did not finish. Retry independent review, or send a correction to implementation.";
  }
  if (view.commitOperation)
    return view.commitOperation.lastError
      ? "Commit outcome unconfirmed. New Build waits for recovery."
      : "Saving source changes. New work waits for this commit.";
  if (view.state === "working")
    return view.runtimeConnected
      ? "Working in the Ticket Workspace"
      : "Connection interrupted. Waiting for the same Build. Work is not restarted.";
  if (view.state === "stopped" && !view.sessionAvailable)
    return "Stopped before Build started. Start implementation when ready.";
  if (view.state === "stopped") return "Stopped. Your next message resumes the session.";
  if (view.state === "committed")
    return "Changes submitted. Checks and your review will confirm it's ready to deliver.";
  if (view.state === "failed" && !buildAgentNeedsStart(view))
    return "The last run failed. Send a message to continue from the current code.";
  return agentStatusLabels[view.state];
}

export function buildAgentNeedsStart(view: AgentView) {
  const retainedFailure =
    view.state === "failed" &&
    view.turn?.state === "failed" &&
    view.sessionAvailable &&
    !view.stopPending &&
    !view.commitOperation;
  return (
    view.state === "idle" ||
    (view.state === "failed" && !retainedFailure) ||
    (view.state === "stopped" && !view.sessionAvailable)
  );
}

export function buildAgentEmptyMessage(view: AgentView) {
  if (view.stopPending) return "Stopping… this run won't restart automatically.";
  if (view.commitOperation) return "Waiting for changes to finish submitting.";
  if (view.turn?.purpose === "review") return "Independent review activity will appear here.";
  return {
    idle: "Ask about the project, or start implementation of this approved ticket.",
    starting: "Preparing implementation. Activity will appear here.",
    working: "Implementation activity will appear here.",
    waiting: "Review this turn's result before continuing.",
    failed: "Review the implementation issue above before retrying.",
    stopped: "Your code is saved. Resume when you're ready.",
    committed: "Review the submitted changes, or describe a correction.",
  }[view.state];
}

export function buildAgentActivityStopped(view: AgentView) {
  return view.state === "stopped" && view.runtimeState === "stopped" && !view.stopPending;
}

export function retainAgentActivity(
  previous: AgentSnapshot | undefined,
  changeID: string,
  view: AgentView,
  historyRequested = true,
): AgentSnapshot {
  return {
    changeID,
    view: {
      ...view,
      messagesAvailable:
        !historyRequested && previous?.changeID === changeID
          ? previous.view.messagesAvailable
          : view.messagesAvailable,
      messages:
        (!historyRequested || !view.messagesAvailable) && previous?.changeID === changeID
          ? previous.view.messages
          : view.messages,
      ...(!historyRequested && previous?.changeID === changeID && previous.view.admittedMessages
        ? { admittedMessages: previous.view.admittedMessages }
        : {}),
    },
  };
}
