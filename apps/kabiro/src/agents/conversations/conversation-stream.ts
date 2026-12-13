import {
  type ConversationStreamEvent,
  type ConversationView,
  conversationStreamEventSchema,
  type ProjectAgentProgress,
} from "#domain/conversation";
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

export async function readEventStream<T, R = void>(options: {
  open: (signal: AbortSignal) => Promise<ReadableStream<T>>;
  signal?: AbortSignal | undefined;
  idleTimeoutMs?: number | undefined;
  idleTimeoutMessage?: string | undefined;
  disconnectMessage: string;
  parse: (value: unknown) => { success: true; data: T } | { success: false };
  onInvalidFrame: () => R;
  onEvent: (event: T) => { stop: true; result: R } | undefined;
}): Promise<R> {
  const { idleTimeoutMs } = options;
  const detach = new AbortController();
  const idle = new AbortController();
  const signal = AbortSignal.any([
    detach.signal,
    idle.signal,
    ...(options.signal ? [options.signal] : []),
  ]);
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = undefined;
    if (
      signal.aborted ||
      idleTimeoutMs === undefined ||
      !Number.isFinite(idleTimeoutMs) ||
      idleTimeoutMs <= 0
    )
      return;
    idleTimer = setTimeout(
      () => idle.abort(new Error(options.idleTimeoutMessage ?? "The event stream timed out.")),
      idleTimeoutMs,
    );
  };
  let reader: ReadableStreamDefaultReader<T> | undefined;
  const cancel = () => {
    void reader?.cancel(signal.reason).catch(() => {});
  };
  try {
    resetIdleTimer();
    const opened = options.open(signal);
    const stream = await raceWithAbort(opened, signal).catch((cause) => {
      void opened.then(
        (late) => late.cancel(cause).catch(() => {}),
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
      if (chunk.done) throw new Error(options.disconnectMessage);
      const parsed = options.parse(chunk.value);
      if (!parsed.success) return options.onInvalidFrame();
      resetIdleTimer();
      const next = options.onEvent(parsed.data);
      if (next?.stop) return next.result;
    }
  } finally {
    // A decoded nested stream has its own queue. Close this invocation's
    // multiplexed wire too, without interrupting the admitted controller work.
    clearTimeout(idleTimer);
    signal.removeEventListener("abort", cancel);
    detach.abort();
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
  }
}

function accumulateAnswer(
  answersByTurn: Map<string, string>,
  event: Extract<ConversationStreamEvent, { type: "answer" | "answer-delta" }>,
): string {
  const text =
    event.type === "answer" ? event.text : (answersByTurn.get(event.turnId) ?? "") + event.delta;
  answersByTurn.set(event.turnId, text);
  return text;
}

// Consume one admitted command. Only read-only observations may reconnect.
export function streamConversation(
  open: (signal: AbortSignal) => Promise<ReadableStream<ConversationStreamEvent>>,
  options: { signal?: AbortSignal | undefined; idleTimeoutMs?: number | undefined },
  observe: (event: ConversationStreamEvent) => void,
): Promise<ConversationView> {
  const answersByTurn = new Map<string, string>();
  return readEventStream<ConversationStreamEvent, ConversationView>({
    open,
    signal: options.signal,
    idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    idleTimeoutMessage:
      "The response stream timed out waiting for updates. Your saved message will not be sent again.",
    disconnectMessage:
      "The response stream disconnected. Your saved message will not be sent again.",
    parse: (value) => conversationStreamEventSchema.safeParse(value),
    onInvalidFrame() {
      throw new Error(
        "Kabiro returned an invalid response stream. Your saved message will not be sent again.",
      );
    },
    onEvent(event) {
      if (event.type === "heartbeat") return undefined;
      if (event.type === "error") throw new Error(event.error);
      if (event.type === "answer" || event.type === "answer-delta") {
        observe({
          type: "answer",
          turnId: event.turnId,
          text: accumulateAnswer(answersByTurn, event),
        });
        return undefined;
      }
      observe(event);
      return event.type === "complete" ? { stop: true, result: event.conversation } : undefined;
    },
  });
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
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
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
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener("abort", finish, { once: true });
    onlineTarget?.addEventListener("online", finish, { once: true });
  });
}

export function observeReconnectingStream(
  options: {
    signal: AbortSignal;
    reconnectDelayMs?: number | undefined;
    maxReconnectDelayMs?: number | undefined;
    random?: (() => number) | undefined;
    jitterFloor?: number | undefined;
  },
  connect: (signal: AbortSignal) => Promise<{ terminal: boolean; receivedValidFrame: boolean }>,
): () => void {
  const lifetime = new AbortController();
  const signal = AbortSignal.any([lifetime.signal, options.signal]);
  const close = () => lifetime.abort();
  if (signal.aborted) return close;
  const baseDelayMs = Math.max(0, options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS);
  const maxDelayMs = Math.max(baseDelayMs, options.maxReconnectDelayMs ?? MAX_RECONNECT_DELAY_MS);
  const random = options.random ?? Math.random;
  const jitterFloor = options.jitterFloor ?? 0.75;
  void (async () => {
    let attempt = 0;
    while (!signal.aborted) {
      const { terminal, receivedValidFrame } = await connect(signal);
      if (terminal || signal.aborted) break;
      if (receivedValidFrame) attempt = 0;
      const delayMs =
        baseDelayMs <= 0
          ? 0
          : Math.round(
              Math.min(baseDelayMs * 2 ** Math.min(attempt, 30), maxDelayMs) *
                (jitterFloor + Math.min(1, Math.max(0, random())) * (1 - jitterFloor)),
            );
      attempt++;
      await waitForReconnect(signal, delayMs);
    }
  })();
  return close;
}

// Read-only turn observation may reconnect after a transient drop because it
// never re-submits user input or starts inference.
export function observeConversationStream(
  options: ConversationObservation,
  open: (signal: AbortSignal) => Promise<ReadableStream<ConversationStreamEvent>>,
) {
  return observeReconnectingStream(options, async (signal) => {
    const answersByTurn = new Map<string, string>();
    let terminal = false;
    let receivedValidFrame = false;
    try {
      await readEventStream<ConversationStreamEvent, void>({
        open,
        signal,
        disconnectMessage: "Conversation observation disconnected",
        parse: (value) => conversationStreamEventSchema.safeParse(value),
        onInvalidFrame() {
          terminal = true;
          options.onError?.("Kabiro returned an invalid response stream.");
        },
        onEvent(event) {
          receivedValidFrame = true;
          if (event.type === "heartbeat") return undefined;
          if (event.type === "progress") {
            options.onProgress?.(event.turnId, event.progress);
            return undefined;
          }
          if (event.type === "answer" || event.type === "answer-delta") {
            options.onAnswer(event.turnId, accumulateAnswer(answersByTurn, event));
            return undefined;
          }
          if (event.type === "complete") options.onComplete(event.conversation);
          else if (event.type === "error") options.onError?.(event.error);
          else return undefined;
          terminal = true;
          return { stop: true, result: undefined };
        },
      });
    } catch (cause) {
      if (!signal.aborted && cause instanceof CommandError) {
        terminal = true;
        options.onError?.(cause.message);
      }
    }
    return { terminal, receivedValidFrame };
  });
}
