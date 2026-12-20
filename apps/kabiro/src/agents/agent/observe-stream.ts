import { observeReconnectingStream, readEventStream } from "../conversations/client";
import { type ActivityEvent, type AgentView, applyAgentViewPatch } from "./contracts";

function parseActivityEvent(
  value: unknown,
): { success: true; data: ActivityEvent<AgentView> } | { success: false } {
  if (!value || typeof value !== "object") return { success: false };
  const record = value as Record<string, unknown>;
  if (record["type"] === "heartbeat") return { success: true, data: { type: "heartbeat" } };
  if (record["type"] === "snapshot" && record["view"] && typeof record["view"] === "object") {
    return { success: true, data: value as ActivityEvent<AgentView> };
  }
  if (record["type"] === "patch" && record["patch"] && typeof record["patch"] === "object") {
    return { success: true, data: value as ActivityEvent<AgentView> };
  }
  return { success: false };
}

export type Observation = {
  signal: AbortSignal;
  snapshot(view: AgentView): void;
  disconnected(): void;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  random?: () => number;
};

export function observeAgentStream(
  options: Observation,
  open: (signal: AbortSignal) => Promise<ReadableStream<ActivityEvent<AgentView>>>,
) {
  return observeReconnectingStream({ ...options, jitterFloor: 0.5 }, async (signal) => {
    let receivedValidFrame = false;
    let current: AgentView | undefined;
    try {
      await readEventStream<ActivityEvent<AgentView>, void>({
        open,
        signal,
        disconnectMessage: "Build observation disconnected",
        parse: parseActivityEvent,
        onInvalidFrame() {
          throw new Error("Build observation received an invalid event");
        },
        onEvent(event) {
          if (event.type === "snapshot") {
            receivedValidFrame = true;
            current = event.view;
            options.snapshot(current);
          } else if (event.type === "patch") {
            if (!current) throw new Error("Build observation received a patch before a snapshot");
            receivedValidFrame = true;
            current = applyAgentViewPatch(current, event.patch);
            options.snapshot(current);
          } else {
            receivedValidFrame = true;
          }
          return undefined;
        },
      });
    } catch {
      if (!signal.aborted) options.disconnected();
    }
    return { terminal: false, receivedValidFrame };
  });
}
