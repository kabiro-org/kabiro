import type { AgentView } from "../../agents/agent/contracts";
import { t } from "../i18n/client";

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

function agentStatusLabel(state: AgentView["state"]): string {
  switch (state) {
    case "idle":
      return t("desktop.agentStatusIdle");
    case "starting":
      return t("desktop.agentStatusStarting");
    case "working":
      return t("desktop.agentStatusWorking");
    case "waiting":
      return t("desktop.agentStatusWaiting");
    case "stopped":
      return t("desktop.agentStatusStopped");
    case "failed":
      return t("desktop.agentStatusFailed");
    case "committed":
      return t("desktop.agentStatusCommitted");
  }
}

export function buildAgentStatus(view: AgentView) {
  if (view.stopPending) return t("desktop.agentStatusStopUnconfirmed");
  if (view.state === "stopped") return t("desktop.agentStatusStopped");
  if (view.commitOperation)
    return view.commitOperation.lastError
      ? t("desktop.agentStatusCommitUnconfirmed")
      : t("desktop.agentStatusSavingCommit");
  if (view.state === "working" && !view.runtimeConnected)
    return t("desktop.agentStatusReconnecting");
  if (view.turn?.purpose === "review") {
    if (view.state === "working") return t("desktop.agentStatusReviewing");
    if (view.state === "starting") return t("desktop.agentStatusPreparingReview");
    if (view.state === "committed") return t("desktop.agentStatusReviewFinished");
  }
  return agentStatusLabel(view.state);
}

export function buildAgentHint(view: AgentView) {
  if (view.stopPending) return t("desktop.agentHintStopPending");
  if (view.turn?.purpose === "review") {
    if (view.state === "working")
      return view.runtimeConnected
        ? t("desktop.agentHintReviewWorking")
        : t("desktop.agentHintReviewReconnecting");
    if (view.state === "committed") return t("desktop.agentHintReviewFinished");
    if (view.state === "failed" && view.turn.state !== "uncertain")
      return t("desktop.agentHintReviewFailed");
  }
  if (view.commitOperation)
    return view.commitOperation.lastError
      ? t("desktop.agentHintCommitUnconfirmed")
      : t("desktop.agentHintSavingCommit");
  if (view.state === "working")
    return view.runtimeConnected
      ? t("desktop.agentHintWorking")
      : t("desktop.agentHintWorkingReconnecting");
  if (view.state === "stopped" && !view.sessionAvailable)
    return t("desktop.agentHintStoppedBeforeStart");
  if (view.state === "stopped") return t("desktop.agentHintStoppedResumable");
  if (view.state === "committed") return t("desktop.agentHintCommitted");
  if (view.state === "failed" && !buildAgentNeedsStart(view))
    return t("desktop.agentHintFailedContinuable");
  return agentStatusLabel(view.state);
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
  if (view.stopPending) return t("desktop.agentEmptyStopPending");
  if (view.commitOperation) return t("desktop.agentEmptyCommit");
  if (view.turn?.purpose === "review") return t("desktop.agentEmptyReview");
  switch (view.state) {
    case "idle":
      return t("desktop.agentEmptyIdle");
    case "starting":
      return t("desktop.agentEmptyStarting");
    case "working":
      return t("desktop.agentEmptyWorking");
    case "waiting":
      return t("desktop.agentEmptyWaiting");
    case "failed":
      return t("desktop.agentEmptyFailed");
    case "stopped":
      return t("desktop.agentEmptyStopped");
    case "committed":
      return t("desktop.agentEmptyCommitted");
  }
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
