import { observeReconnectingStream, readEventStream } from "../conversations/client";
import type { ActivityEvent, AgentView } from "./contracts";

export type Observation = {
  signal: AbortSignal;
  snapshot(view: AgentView): void;
  disconnected(): void;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  random?: () => number;
};

export const observeAgentStream = (
  options: Observation,
  open: (signal: AbortSignal) => Promise<ReadableStream<ActivityEvent<AgentView>>>,
) =>
  observeReconnectingStream({ ...options, jitterFloor: 0.5 }, async (signal) => {
    let receivedValidFrame = false;
    try {
      await readEventStream<ActivityEvent<AgentView>, void>({
        open,
        signal,
        disconnectMessage: "Build observation disconnected",
        parse(v) {
          const r = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
          if (r?.["type"] === "heartbeat") return { success: true, data: { type: "heartbeat" } };
          if (r?.["type"] === "snapshot" && r["view"] && typeof r["view"] === "object")
            return { success: true, data: v as ActivityEvent<AgentView> };
          return { success: false };
        },
        onInvalidFrame() {
          throw new Error("Build observation received an invalid event");
        },
        onEvent(event) {
          receivedValidFrame = true;
          if (event.type === "snapshot") options.snapshot(event.view);
          return undefined;
        },
      });
    } catch {
      if (!signal.aborted) options.disconnected();
    }
    return { terminal: false, receivedValidFrame };
  });
