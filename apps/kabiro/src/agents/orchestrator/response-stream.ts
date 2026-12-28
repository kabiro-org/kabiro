import { CommandError } from "../../shared/command-error";
import { createManagedEventStream } from "../../shared/event-stream";
import type { ConversationStreamEvent, ConversationView } from "./contracts";
import type { ProjectResponseObserver } from "./controller";

function createHeartbeatStream<T>(
  signal: AbortSignal,
  options: {
    heartbeatMs?: number;
    heartbeat: T;
    highWaterMark?: number;
    start: (ctx: {
      isClosed: () => boolean;
      desiredSize: () => number;
      emit: (event: T, terminal?: boolean) => void;
      onPull: (cb: () => void) => void;
      onClose: (cb: () => void) => void;
      close: (error?: unknown) => void;
    }) => void;
  },
) {
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  return createManagedEventStream<T>(
    signal,
    (stream) => {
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
            if (stream.desiredSize() > 0) emit(options.heartbeat);
            else arm();
          }
        }, heartbeatMs);
      };
      const emit = (event: T, terminal = false) => {
        stream.enqueue(event);
        terminal ? clear() : arm();
      };
      stream.onClose(clear);
      if (heartbeatMs > 0) arm();
      options.start({
        isClosed: stream.isClosed,
        desiredSize: stream.desiredSize,
        emit,
        onPull: stream.onPull,
        onClose: (cb) =>
          stream.onClose(() => {
            clear();
            cb();
          }),
        close: stream.close,
      });
    },
    options.highWaterMark,
  );
}

// Disconnecting the browser detaches this observer, not the admitted paid work.
export const projectResponseStream = (
  run: (observer: ProjectResponseObserver) => Promise<ConversationView>,
  signal: AbortSignal,
  options?: { heartbeatMs?: number },
) =>
  createHeartbeatStream<ConversationStreamEvent>(signal, {
    ...(options?.heartbeatMs !== undefined && { heartbeatMs: options.heartbeatMs }),
    heartbeat: { type: "heartbeat" },
    start(stream) {
      const send = (event: ConversationStreamEvent) => {
        if (!stream.isClosed())
          stream.emit(event, event.type === "complete" || event.type === "error");
      };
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
        .finally(() => stream.close());
    },
  });
