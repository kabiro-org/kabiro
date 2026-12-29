import { CommandError } from "../../shared/command-error";
import { createManagedEventStream } from "../../shared/event-stream";
import type { ConversationStreamEvent, ConversationView } from "./contracts";
import type { ProjectResponseObserver } from "./controller";

// Disconnecting the browser detaches this observer, not the admitted paid work.
export function projectResponseStream(
  run: (observer: ProjectResponseObserver) => Promise<ConversationView>,
  signal: AbortSignal,
  options?: { heartbeatMs?: number },
) {
  const heartbeatMs = options?.heartbeatMs ?? 15_000;
  return createManagedEventStream<ConversationStreamEvent>(signal, (stream) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clear = () => {
      clearTimeout(timer);
      timer = undefined;
    };
    const arm = () => {
      clear();
      if (stream.isClosed() || !Number.isFinite(heartbeatMs) || heartbeatMs <= 0) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!stream.isClosed()) {
          if (stream.desiredSize() > 0) send({ type: "heartbeat" });
          else arm();
        }
      }, heartbeatMs);
    };
    const send = (event: ConversationStreamEvent) => {
      if (stream.isClosed()) return;
      stream.enqueue(event);
      if (event.type === "complete" || event.type === "error") clear();
      else arm();
    };
    stream.onClose(clear);
    arm();
    const sentByTurn = new Map<string, string>();
    void run({
      admitted: (turnId) => send({ type: "admitted", turnId }),
      progress: (turnId, progress) => send({ type: "progress", turnId, progress }),
      answerText: (turnId, text) => {
        const prev = sentByTurn.get(turnId) ?? "";
        if (text === prev) return;
        sentByTurn.set(turnId, text);
        if (prev && text.startsWith(prev))
          send({ type: "answer", turnId, delta: text.slice(prev.length) });
        else send({ type: "answer", turnId, delta: text, ...(prev ? { replace: true } : {}) });
      },
    })
      .then(
        (conversation) => send({ type: "complete", conversation }),
        (cause) =>
          send({
            type: "error",
            error:
              cause instanceof CommandError
                ? cause.message
                : "The Project Agent could not finish its response.",
          }),
      )
      .finally(() => {
        clear();
        stream.close();
      });
  });
}
