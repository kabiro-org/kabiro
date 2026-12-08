import { CommandError } from "../../shared/command-error";
import { type ConversationStreamEvent, conversationViewSchema } from "./contracts";
import type { ProjectResponseObserver } from "./controller";

// Disconnecting the browser detaches this observer, not the admitted paid work.
export function projectResponseStream(
  run: (observer: ProjectResponseObserver) => Promise<unknown>,
  signal: AbortSignal,
) {
  let detached = false;
  let pendingAnswer: Extract<ConversationStreamEvent, { type: "answer" }> | undefined;
  let pendingProgress: Extract<ConversationStreamEvent, { type: "progress" }> | undefined;
  let sink: ReadableStreamDefaultController<ConversationStreamEvent>;
  const detach = (close: boolean) => {
    if (detached) return;
    detached = true;
    pendingAnswer = undefined;
    pendingProgress = undefined;
    signal.removeEventListener("abort", abort);
    if (close) sink.close();
  };
  const abort = () => detach(true);
  const flush = (force = false) => {
    if (detached || (!force && (sink.desiredSize ?? 0) <= 0)) return;
    if (pendingProgress) {
      const progress = pendingProgress;
      pendingProgress = undefined;
      sink.enqueue(progress);
      if (!force && (sink.desiredSize ?? 0) <= 0) return;
    }
    if (!pendingAnswer) return;
    const answer = pendingAnswer;
    pendingAnswer = undefined;
    sink.enqueue(answer);
  };
  return new ReadableStream<ConversationStreamEvent>({
    start(controller) {
      sink = controller;
      // Cancellation releases the observer and its wire, never the admitted
      // controller promise. Native nested-stream cancellation alone is not
      // a reliable substitute for the authenticated request's AbortSignal.
      if (signal.aborted) detach(true);
      else signal.addEventListener("abort", abort, { once: true });
      const send = (event: ConversationStreamEvent) => {
        if (detached) return;
        // Retain one latest progress/answer while earlier snapshots fill the queue.
        if (event.type === "progress") {
          pendingProgress = event;
          flush();
          return;
        }
        if (event.type === "answer") {
          pendingAnswer = event;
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
        controller.enqueue(event);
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
