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
  "stop-intended": "Workspace stopping",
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
