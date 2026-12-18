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
      const set = listeners.get(runId);
      if (!set) return;
      for (const listener of [...set]) {
        try {
          listener(progress);
        } catch {
          /* Isolate detached stream subscribers from the active turn. */
        }
      }
    },
    subscribeProgress(runId: string, onProgress: (progress: ProjectAgentProgress) => void) {
      let set = listeners.get(runId);
      if (!set) {
        set = new Set();
        listeners.set(runId, set);
      }
      set.add(onProgress);
      return () => {
        set.delete(onProgress);
        if (set.size === 0 && listeners.get(runId) === set) listeners.delete(runId);
      };
    },
    shutdown() {
      listeners.clear();
    },
  };
}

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
  run: (observer: ProjectResponseObserver) => Promise<ConversationView>,
  signal: AbortSignal,
  options?: { heartbeatMs?: number },
) {
  const heartbeatMs = options?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  return createManagedEventStream<ConversationStreamEvent>(signal, (stream) => {
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingAnswer: { turnId: string; text: string } | undefined;
    let pendingProgress: Extract<ConversationStreamEvent, { type: "progress" }> | undefined;
    let lastEmitted: { turnId: string; text: string } | undefined;

    const clearHeartbeat = () => {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    };
    const armHeartbeat = () => {
      clearHeartbeat();
      if (stream.isClosed() || !Number.isFinite(heartbeatMs) || heartbeatMs <= 0) return;
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = undefined;
        if (stream.isClosed()) return;
        if (stream.desiredSize() > 0) emit({ type: "heartbeat" });
        else armHeartbeat();
      }, heartbeatMs);
    };
    const emit = (event: ConversationStreamEvent) => {
      stream.enqueue(event);
      if (event.type === "complete" || event.type === "error") clearHeartbeat();
      else armHeartbeat();
    };
    const flush = (force = false) => {
      if (stream.isClosed() || (!force && stream.desiredSize() <= 0)) return;
      if (pendingProgress) {
        const progress = pendingProgress;
        pendingProgress = undefined;
        emit(progress);
        if (!force && stream.desiredSize() <= 0) return;
      }
      if (!pendingAnswer) return;
      const { turnId, text } = pendingAnswer;
      pendingAnswer = undefined;
      const previous = lastEmitted?.turnId === turnId ? lastEmitted.text : undefined;
      const event = buildAnswerEvent(turnId, text, previous);
      if (!event) return;
      lastEmitted = { turnId, text };
      emit(event);
    };
    const send = (event: ConversationStreamEvent) => {
      if (stream.isClosed()) return;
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
      emit(event);
    };

    stream.onPull(() => flush());
    stream.onClose(() => {
      clearHeartbeat();
      pendingAnswer = undefined;
      pendingProgress = undefined;
      lastEmitted = undefined;
    });
    armHeartbeat();

    void (async () => {
      try {
        const result = await run({
          admitted: (turnId) => send({ type: "admitted", turnId }),
          progress: (turnId, progress) => send({ type: "progress", turnId, progress }),
          answerText: (turnId, text) => send({ type: "answer", turnId, text }),
        });
        send({ type: "complete", conversation: result });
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
  });
}
