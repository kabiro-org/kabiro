import { CommandError } from "../../shared/command-error";
import { type ConversationStreamEvent, conversationViewSchema } from "./contracts";
import type { ProjectResponseObserver } from "./controller";

const DEFAULT_HEARTBEAT_MS = 15_000;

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
  const lastEmittedAnswer = new Map<string, string>();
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
      if ((sink.desiredSize ?? 0) > 0) {
        enqueue({ type: "heartbeat" });
      } else {
        armHeartbeat();
      }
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
    lastEmittedAnswer.clear();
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
    const answer = pendingAnswer;
    pendingAnswer = undefined;
    const lastEmitted = lastEmittedAnswer.get(answer.turnId);
    if (lastEmitted !== undefined && answer.text === lastEmitted) return;
    const event: ConversationStreamEvent =
      lastEmitted && answer.text.startsWith(lastEmitted)
        ? {
            type: "answer-delta",
            turnId: answer.turnId,
            delta: answer.text.slice(lastEmitted.length),
          }
        : {
            type: "answer",
            turnId: answer.turnId,
            text: answer.text,
          };
    lastEmittedAnswer.set(answer.turnId, answer.text);
    enqueue(event);
  };
  return new ReadableStream<ConversationStreamEvent>({
    start(controller) {
      sink = controller;
      // Cancellation releases the observer and its wire, never the admitted
      // controller promise. Native nested-stream cancellation alone is not
      // a reliable substitute for the authenticated request's AbortSignal.
      if (signal.aborted) {
        detach(true);
      } else {
        signal.addEventListener("abort", abort, { once: true });
        armHeartbeat();
      }
      const send = (event: ConversationStreamEvent) => {
        if (detached) return;
        // Retain one latest progress/answer while earlier snapshots fill the queue.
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
        }
        if (event.type === "error") {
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
