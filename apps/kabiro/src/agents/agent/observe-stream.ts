import { z } from "zod";
import { observeReconnectingStream, readEventStream } from "../conversations/client";
import { type ActivityEvent, type AgentView, agentViewSchema } from "./contracts";

const eventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), view: agentViewSchema }),
  z.object({ type: z.literal("heartbeat") }),
]);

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
    try {
      await readEventStream<ActivityEvent<AgentView>, void>({
        open,
        signal,
        disconnectMessage: "Build observation disconnected",
        parse: (value) => eventSchema.safeParse(value),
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
}
