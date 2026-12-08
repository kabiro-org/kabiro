import {
  type ConversationStreamEvent,
  type ConversationView,
  conversationStreamEventSchema,
} from "#domain/conversation/conversation-view";
import type { ProjectAgentProgress } from "#domain/conversation/turn-observation";
import { CommandError } from "../../shared/command-error";

const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_RECONNECT_DELAY_MS = 500;
const MAX_RECONNECT_DELAY_MS = 10_000;

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

// Consume one admitted command. Only read-only observations may reconnect.
export async function streamConversation(
  open: (signal: AbortSignal) => Promise<ReadableStream<ConversationStreamEvent>>,
  options: { signal?: AbortSignal | undefined; idleTimeoutMs?: number | undefined },
  observe: (event: ConversationStreamEvent) => void,
) {
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const detach = new AbortController();
  const idle = new AbortController();
  const signal = AbortSignal.any([
    detach.signal,
    idle.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const resetIdleTimer = () => {
    clearIdleTimer();
    if (signal.aborted || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      idle.abort(
        new Error(
          "The response stream timed out waiting for updates. Your saved message will not be sent again.",
        ),
      );
    }, idleTimeoutMs);
  };
  let reader: ReadableStreamDefaultReader<ConversationStreamEvent> | undefined;
  const cancel = () => {
    void reader?.cancel(signal.reason).catch(() => {});
  };
  const answersByTurn = new Map<string, string>();
  try {
    resetIdleTimer();
    const opened = open(signal);
    const stream = await raceWithAbort(opened, signal).catch((cause) => {
      void opened.then(
        (lateStream) => lateStream.cancel(cause).catch(() => {}),
        () => {},
      );
      throw cause;
    });
    reader = stream.getReader();
    signal.addEventListener("abort", cancel, { once: true });
    while (true) {
      signal.throwIfAborted();
      const chunk = await raceWithAbort(reader.read(), signal);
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
      resetIdleTimer();
      const event = parsed.data;
      if (event.type === "heartbeat") continue;
      if (event.type === "error") throw new Error(event.error);
      if (event.type === "answer") {
        answersByTurn.set(event.turnId, event.text);
        observe(event);
        continue;
      }
      if (event.type === "answer-delta") {
        const text = (answersByTurn.get(event.turnId) ?? "") + event.delta;
        answersByTurn.set(event.turnId, text);
        observe({ type: "answer", turnId: event.turnId, text });
        continue;
      }
      observe(event);
      if (event.type === "complete") return event.conversation;
    }
  } finally {
    // A decoded nested stream has its own queue. Close this invocation's
    // multiplexed wire too, without interrupting the admitted controller work.
    clearIdleTimer();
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

function onlineEventTarget(): EventTarget | undefined {
  if (typeof window === "undefined") return undefined;
  if (typeof window.addEventListener !== "function") return undefined;
  if (typeof window.removeEventListener !== "function") return undefined;
  return window;
}

function computeReconnectDelay(baseDelayMs: number, attempt: number): number {
  if (baseDelayMs <= 0) return 0;
  const maxDelayMs = Math.max(baseDelayMs, MAX_RECONNECT_DELAY_MS);
  const exponential = Math.min(baseDelayMs * 2 ** Math.min(attempt, 30), maxDelayMs);
  return Math.round(exponential * (0.75 + Math.random() * 0.25));
}

function waitForReconnect(signal: AbortSignal, delayMs: number): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onlineTarget = onlineEventTarget();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      onlineTarget?.removeEventListener("online", finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener("abort", finish, { once: true });
    onlineTarget?.addEventListener("online", finish, { once: true });
  });
}

function dispatchObservationEvent(
  options: ConversationObservation,
  answersByTurn: Map<string, string>,
  event: ConversationStreamEvent,
): boolean {
  if (event.type === "heartbeat") return false;
  if (event.type === "progress") {
    options.onProgress?.(event.turnId, event.progress);
    return false;
  }
  if (event.type === "answer") {
    answersByTurn.set(event.turnId, event.text);
    options.onAnswer(event.turnId, event.text);
    return false;
  }
  if (event.type === "answer-delta") {
    const text = (answersByTurn.get(event.turnId) ?? "") + event.delta;
    answersByTurn.set(event.turnId, text);
    options.onAnswer(event.turnId, text);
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
): Promise<{ terminal: boolean; receivedValidFrame: boolean }> {
  const connection = new AbortController();
  const current = AbortSignal.any([signal, connection.signal]);
  let reader: ReadableStreamDefaultReader<ConversationStreamEvent> | undefined;
  const cancel = () => {
    void reader?.cancel(current.reason).catch(() => {});
  };
  const answersByTurn = new Map<string, string>();
  let terminal = false;
  let receivedValidFrame = false;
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
      receivedValidFrame = true;
      if (dispatchObservationEvent(options, answersByTurn, parsed.data)) {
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
  return { terminal, receivedValidFrame };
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
  const baseDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
  if (signal.aborted) return close;
  void (async () => {
    let attempt = 0;
    while (!signal.aborted) {
      const { terminal, receivedValidFrame } = await observeSingleConnection(options, signal, open);
      if (terminal || signal.aborted) break;
      if (receivedValidFrame) attempt = 0;
      const delayMs = computeReconnectDelay(baseDelayMs, attempt);
      attempt++;
      await waitForReconnect(signal, delayMs);
    }
  })();
  return close;
}
