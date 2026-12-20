import type { ProjectAgentProgress } from "#domain/conversation";
import { CommandError } from "../../shared/command-error";
import { createManagedEventStream } from "../../shared/event-stream";
import type { ConversationStreamEvent, ConversationView } from "./contracts";
import type { ProjectResponseObserver } from "./controller";

export type ProjectStreamRuntime = ReturnType<typeof createProjectStreamRuntime>;

export function createProjectStreamRuntime() {
  const listeners = new Map<string, Set<(progress: ProjectAgentProgress) => void>>();
  return {
    publishProgress(runId: string, progress: ProjectAgentProgress) {
      for (const listener of [...(listeners.get(runId) ?? [])])
        try {
          listener(progress);
        } catch {}
    },
    subscribeProgress(runId: string, onProgress: (progress: ProjectAgentProgress) => void) {
      const set = listeners.get(runId) ?? new Set<(progress: ProjectAgentProgress) => void>();
      set.add(onProgress);
      listeners.set(runId, set);
      return () => {
        set.delete(onProgress);
        if (!set.size && listeners.get(runId) === set) listeners.delete(runId);
      };
    },
    shutdown: () => listeners.clear(),
  };
}

export function createHeartbeatStream<T>(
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
        if (terminal) clear();
        else arm();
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

const nextAnswerEvent = (
  turnId: string,
  text: string,
  last: { turnId: string; text: string } | undefined,
): ConversationStreamEvent | null => {
  const prev = last?.turnId === turnId ? last.text : undefined;
  if (prev !== undefined && text === prev) return null;
  return prev && text.startsWith(prev)
    ? { type: "answer-delta", turnId, delta: text.slice(prev.length) }
    : { type: "answer", turnId, text };
};

// Disconnecting the browser detaches this observer, not the admitted paid work.
export function projectResponseStream(
  run: (observer: ProjectResponseObserver) => Promise<ConversationView>,
  signal: AbortSignal,
  options?: { heartbeatMs?: number },
) {
  return createHeartbeatStream<ConversationStreamEvent>(signal, {
    ...(options?.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}),
    heartbeat: { type: "heartbeat" },
    start(stream) {
      let pendingAnswer: { turnId: string; text: string } | undefined;
      let pendingProgress: Extract<ConversationStreamEvent, { type: "progress" }> | undefined;
      let lastEmitted: { turnId: string; text: string } | undefined;

      const flush = (force = false) => {
        if (stream.isClosed() || (!force && stream.desiredSize() <= 0)) return;
        if (pendingProgress) {
          const progress = pendingProgress;
          pendingProgress = undefined;
          stream.emit(progress);
          if (!force && stream.desiredSize() <= 0) return;
        }
        if (!pendingAnswer) return;
        const { turnId, text } = pendingAnswer;
        pendingAnswer = undefined;
        const event = nextAnswerEvent(turnId, text, lastEmitted);
        if (!event) return;
        lastEmitted = { turnId, text };
        stream.emit(event);
      };

      const send = (event: ConversationStreamEvent) => {
        if (stream.isClosed()) return;
        if (event.type === "progress") {
          pendingProgress = event;
          return flush();
        }
        if (event.type === "answer") {
          pendingAnswer = { turnId: event.turnId, text: event.text };
          return flush();
        }
        if (event.type === "complete") {
          pendingProgress = undefined;
          flush(true);
        } else if (event.type === "error") {
          pendingAnswer = undefined;
          pendingProgress = undefined;
        }
        stream.emit(event, event.type === "complete" || event.type === "error");
      };

      stream.onPull(() => flush());
      stream.onClose(() => {
        pendingAnswer = pendingProgress = lastEmitted = undefined;
      });
      void (async () => {
        try {
          const conversation = await run({
            admitted: (turnId) => send({ type: "admitted", turnId }),
            progress: (turnId, progress) => send({ type: "progress", turnId, progress }),
            answerText: (turnId, text) => send({ type: "answer", turnId, text }),
          });
          send({ type: "complete", conversation });
        } catch (cause) {
          send({
            type: "error",
            error:
              cause instanceof CommandError
                ? cause.message
                : "The Project Agent could not finish its response.",
          });
        } finally {
          stream.close();
        }
      })();
    },
  });
}
