import { CommandError } from "../../shared/command-error";
import { type ConversationStreamEvent, conversationViewSchema } from "./contracts";
import type { ProjectResponseObserver } from "./controller";

const DEFAULT_HEARTBEAT_MS = 15_000;

function buildAnswerEvent(
  turnId: string,
  text: string,
  previous: string | undefined,
): ConversationStreamEvent | null {
  if (previous !== undefined && text === previous) return null;
  if (previous && text.startsWith(previous)) {
    return { type: "answer-delta", turnId, delta: text.slice(previous.length) };
  }
  return { type: "answer", turnId, text };
}

// Disconnecting the browser detaches this observer, not the admitted paid work.
export function projectResponseStream(
  run: (observer: ProjectResponseObserver) => Promise<unknown>,
  signal: AbortSignal,
  options?: { heartbeatMs?: number },
) {
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  let detached = false;
  let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingAnswer: { turnId: string; text: string } | undefined;
  let pendingProgress: Extract<ConversationStreamEvent, { type: "progress" }> | undefined;
  let lastEmitted: { turnId: string; text: string } | undefined;
  let sink: ReadableStreamDefaultController<ConversationStreamEvent>;

  const clearHeartbeat = () => {
    if (heartbeatTimer !== undefined) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };
  const armHeartbeat = () => {
    clearHeartbeat();
    if (detached || !Number.isFinite(heartbeatMs) || heartbeatMs <= 0) return;
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = undefined;
      if (detached) return;
      if ((sink.desiredSize ?? 0) > 0) enqueue({ type: "heartbeat" });
      else armHeartbeat();
    }, heartbeatMs);
  };
  const enqueue = (event: ConversationStreamEvent) => {
    sink.enqueue(event);
    if (event.type === "complete" || event.type === "error") clearHeartbeat();
    else armHeartbeat();
  };
  const detach = (close: boolean) => {
    if (detached) return;
    detached = true;
    clearHeartbeat();
    pendingAnswer = undefined;
    pendingProgress = undefined;
    lastEmitted = undefined;
    signal.removeEventListener("abort", abort);
    if (close) sink.close();
  };
  const abort = () => detach(true);

  const flush = (force = false) => {
    if (detached || (!force && (sink.desiredSize ?? 0) <= 0)) return;
    if (pendingProgress) {
      const progress = pendingProgress;
      pendingProgress = undefined;
      enqueue(progress);
      if (!force && (sink.desiredSize ?? 0) <= 0) return;
    }
    if (!pendingAnswer) return;
    const { turnId, text } = pendingAnswer;
    pendingAnswer = undefined;
    const previous = lastEmitted?.turnId === turnId ? lastEmitted.text : undefined;
    const event = buildAnswerEvent(turnId, text, previous);
    if (!event) return;
    lastEmitted = { turnId, text };
    enqueue(event);
  };

  return new ReadableStream<ConversationStreamEvent>({
    start(controller) {
      sink = controller;
      if (signal.aborted) {
        detach(true);
      } else {
        signal.addEventListener("abort", abort, { once: true });
        armHeartbeat();
      }
      const send = (event: ConversationStreamEvent) => {
        if (detached) return;
        if (event.type === "progress") {
          pendingProgress = event;
          flush();
          return;
        }
        if (event.type === "answer") {
          pendingAnswer = { turnId: event.turnId, text: event.text };
          flush();
          return;
        }
        if (event.type === "complete") {
          pendingProgress = undefined;
          flush(true);
        } else if (event.type === "error") {
          pendingAnswer = undefined;
          pendingProgress = undefined;
        }
        enqueue(event);
      };
      void (async () => {
        try {
          const result = await run({
            admitted: (turnId) => send({ type: "admitted", turnId }),
            progress: (turnId, progress) => send({ type: "progress", turnId, progress }),
            answerText: (turnId, text) => send({ type: "answer", turnId, text }),
          });
          send({ type: "complete", conversation: conversationViewSchema.parse(result) });
        } catch (cause) {
          send({
            type: "error",
            error:
              cause instanceof CommandError
                ? cause.message
                : "The Project Agent could not finish its response.",
          });
        } finally {
          detach(true);
        }
      })();
    },
    pull() {
      flush();
    },
    cancel() {
      detach(false);
    },
  });
}
