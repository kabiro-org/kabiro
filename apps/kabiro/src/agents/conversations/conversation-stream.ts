import {
  type ConversationStreamEvent,
  type ConversationView,
  conversationStreamEventSchema,
} from "#domain/conversation/conversation-view";
import type { ProjectAgentProgress } from "#domain/conversation/turn-observation";
import { CommandError } from "../../shared/command-error";

// Consume one admitted command. Only read-only observations may reconnect.
export async function streamConversation(
  open: (signal: AbortSignal) => Promise<ReadableStream<ConversationStreamEvent>>,
  options: { signal?: AbortSignal | undefined },
  observe: (event: ConversationStreamEvent) => void,
) {
  const detach = new AbortController();
  const signal = AbortSignal.any([
    detach.signal,
    AbortSignal.timeout(75_000),
    ...(options.signal ? [options.signal] : []),
  ]);
  let reader: ReadableStreamDefaultReader<ConversationStreamEvent> | undefined;
  const cancel = () => {
    void reader?.cancel(signal.reason).catch(() => {});
  };
  try {
    reader = (await open(signal)).getReader();
    signal.addEventListener("abort", cancel, { once: true });
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done)
        throw new Error(
          "The response stream disconnected. Your saved message will not be sent again.",
        );
      const parsed = conversationStreamEventSchema.safeParse(chunk.value);
      if (!parsed.success)
        throw new Error(
          "Kabiro returned an invalid response stream. Your saved message will not be sent again.",
        );
      const event = parsed.data;
      if (event.type === "error") throw new Error(event.error);
      observe(event);
      if (event.type === "complete") return event.conversation;
    }
  } finally {
    // A decoded nested stream has its own queue. Close this invocation's
    // multiplexed wire too, without interrupting the admitted controller work.
    signal.removeEventListener("abort", cancel);
    detach.abort();
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}

export interface ConversationObservation {
  signal: AbortSignal;
  reconnectDelayMs?: number | undefined;
  onProgress?(turnId: string, progress: ProjectAgentProgress): void;
  onAnswer(turnId: string, text: string): void;
  onComplete(conversation: ConversationView): void;
  onError?(message: string): void;
}

function waitForReconnect(signal: AbortSignal, delayMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener("abort", finish, { once: true });
  });
}

function dispatchObservationEvent(
  options: ConversationObservation,
  event: ConversationStreamEvent,
): boolean {
  if (event.type === "progress") {
    options.onProgress?.(event.turnId, event.progress);
    return false;
  }
  if (event.type === "answer") {
    options.onAnswer(event.turnId, event.text);
    return false;
  }
  if (event.type === "complete") {
    options.onComplete(event.conversation);
    return true;
  }
  if (event.type === "error") {
    options.onError?.(event.error);
    return true;
  }
  return false;
}

async function observeSingleConnection(
  options: ConversationObservation,
  signal: AbortSignal,
  open: (signal: AbortSignal) => Promise<ReadableStream<ConversationStreamEvent>>,
): Promise<boolean> {
  const connection = new AbortController();
  const current = AbortSignal.any([signal, connection.signal]);
  let reader: ReadableStreamDefaultReader<ConversationStreamEvent> | undefined;
  const cancel = () => {
    void reader?.cancel(current.reason).catch(() => {});
  };
  let terminal = false;
  try {
    reader = (await open(current)).getReader();
    current.addEventListener("abort", cancel, { once: true });
    while (!current.aborted) {
      const chunk = await reader.read();
      if (current.aborted) break;
      if (chunk.done) throw new Error("Conversation observation disconnected");
      const parsed = conversationStreamEventSchema.safeParse(chunk.value);
      if (!parsed.success) {
        terminal = true;
        options.onError?.("Kabiro returned an invalid response stream.");
        break;
      }
      if (dispatchObservationEvent(options, parsed.data)) {
        terminal = true;
        break;
      }
    }
  } catch (cause) {
    if (cause instanceof CommandError) {
      terminal = true;
      options.onError?.(cause.message);
    }
  } finally {
    current.removeEventListener("abort", cancel);
    connection.abort();
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
  return terminal;
}

// Read-only turn observation may reconnect after a transient drop because it
// never re-submits user input or starts inference.
export function observeConversationStream(
  options: ConversationObservation,
  open: (signal: AbortSignal) => Promise<ReadableStream<ConversationStreamEvent>>,
) {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, options.signal]);
  const close = () => lifetime.abort();
  const reconnectDelayMs = options.reconnectDelayMs ?? 1_500;
  if (signal.aborted) return close;
  void (async () => {
    while (!signal.aborted) {
      const terminal = await observeSingleConnection(options, signal, open);
      if (terminal || signal.aborted) break;
      await waitForReconnect(signal, reconnectDelayMs);
    }
  })();
  return close;
}
