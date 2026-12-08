import { z } from "zod";
import { type ActivityEvent, type AgentView, agentViewSchema } from "./contracts";

const eventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("snapshot"), view: agentViewSchema }),
  z.object({ type: z.literal("heartbeat") }),
]);
const INITIAL_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 10_000;

export type Observation = {
  signal: AbortSignal;
  snapshot(view: AgentView): void;
  disconnected(): void;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  random?: () => number;
};

function jitteredDelay(baseMs: number, random: () => number) {
  if (baseMs <= 0) return 0;
  // Equal jitter spreads reconnects across [50%, 100%] of the backoff ceiling.
  const factor = 0.5 + 0.5 * Math.min(1, Math.max(0, random()));
  return Math.round(baseMs * factor);
}

function waitReconnectDelay(signal: AbortSignal, ms: number) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onlineTarget =
      typeof window !== "undefined" && typeof window.addEventListener === "function"
        ? window
        : undefined;
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      onlineTarget?.removeEventListener("online", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    onlineTarget?.addEventListener("online", finish, { once: true });
  });
}

async function consumeStreamOnce(
  options: Observation,
  open: (signal: AbortSignal) => Promise<ReadableStream<ActivityEvent<AgentView>>>,
  signal: AbortSignal,
) {
  const connection = new AbortController();
  const current = AbortSignal.any([signal, connection.signal]);
  let reader: ReadableStreamDefaultReader<ActivityEvent<AgentView>> | undefined;
  let receivedEvent = false;
  const cancel = () => {
    void reader?.cancel(current.reason).catch(() => {});
  };
  try {
    reader = (await open(current)).getReader();
    current.addEventListener("abort", cancel, { once: true });
    while (!current.aborted) {
      const chunk = await reader.read();
      if (current.aborted) break;
      if (chunk.done) throw new Error("Build observation disconnected");
      const event = eventSchema.parse(chunk.value);
      receivedEvent = true;
      if (event.type === "snapshot") options.snapshot(event.view);
    }
  } catch {
    if (!signal.aborted) options.disconnected();
  } finally {
    current.removeEventListener("abort", cancel);
    connection.abort();
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
  return receivedEvent;
}

export function observeAgentStream(
  options: Observation,
  open: (signal: AbortSignal) => Promise<ReadableStream<ActivityEvent<AgentView>>>,
) {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, options.signal]);
  const close = () => lifetime.abort();
  if (signal.aborted) return close;
  const initialDelay = Math.max(0, options.reconnectDelayMs ?? INITIAL_RECONNECT_DELAY_MS);
  const maxDelay = Math.max(initialDelay, options.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS);
  const random = options.random ?? Math.random;
  void (async () => {
    let delay = initialDelay;
    while (!signal.aborted) {
      const receivedEvent = await consumeStreamOnce(options, open, signal);
      if (signal.aborted) break;
      if (receivedEvent) delay = initialDelay;
      const waitMs = jitteredDelay(delay, random);
      delay = Math.min(maxDelay, delay * 2);
      await waitReconnectDelay(signal, waitMs);
    }
  })();
  return close;
}
