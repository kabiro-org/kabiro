import { CommandError } from "../../shared/command-error";
import type { ActivityEvent } from "./contracts";
import { createActivityWake } from "./opencode-events";

function waitAbortable(signal: AbortSignal, ms: number) {
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

// The browser observes an admitted Build. Detaching never interrupts or repeats
// it. Full replacement snapshots also reconcile gaps in OpenCode's live-only SSE.
export function agentActivityStream<T>(options: {
  signal: AbortSignal;
  authorize(): Promise<void>;
  read(): Promise<T>;
  subscribe(notify: () => void): Promise<() => void>;
  reconcileMS?: number;
  coalesceMS?: number;
}) {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const wake = createActivityWake(signal);
  let pending: ActivityEvent<T> | undefined;
  let previous = "";
  let detach: (() => void) | undefined;
  let sink: ReadableStreamDefaultController<ActivityEvent<T>>;
  let closed = false;
  const finish = (closeSink: boolean, cause?: unknown) => {
    if (closed) return;
    closed = true;
    pending = undefined;
    signal.removeEventListener("abort", abort);
    controller.abort();
    if (closeSink) {
      if (cause) sink.error(cause);
      else sink.close();
    }
  };
  const abort = () => finish(true);
  function flush() {
    if (!pending || signal.aborted || (sink.desiredSize ?? 0) <= 0) return;
    const frame = pending;
    pending = undefined;
    sink.enqueue(frame);
  }
  async function emitSnapshot() {
    await options.authorize();
    const snapshot = await options.read();
    // Authority can change during a slow native read.
    await options.authorize();
    if (signal.aborted) return false;
    const encoded = JSON.stringify({ type: "snapshot", view: snapshot });
    if (encoded !== previous) {
      previous = encoded;
      pending = { type: "snapshot", view: snapshot };
    } else if (!pending) {
      pending = { type: "heartbeat" };
    }
    flush();
    return true;
  }
  async function pump() {
    try {
      detach = await options.subscribe(wake.notify);
      while (!signal.aborted) {
        const revision = wake.revision();
        if (!(await emitSnapshot())) break;
        await wake.wait(revision, options.reconcileMS ?? 15_000);
        if (!signal.aborted) await waitAbortable(signal, options.coalesceMS ?? 100);
      }
    } catch (cause) {
      if (!signal.aborted) {
        // Do not retain a queued source snapshot after access revocation.
        finish(
          true,
          cause instanceof CommandError ? cause : new Error("Build activity disconnected"),
        );
      }
    } finally {
      detach?.();
      wake.dispose();
      if (!closed) finish(true);
    }
  }
  return new ReadableStream<ActivityEvent<T>>(
    {
      start(value) {
        sink = value;
        if (signal.aborted) {
          finish(true);
          return;
        }
        signal.addEventListener("abort", abort, { once: true });
        void pump();
      },
      pull() {
        flush();
      },
      cancel() {
        finish(false);
      },
    },
    { highWaterMark: 1 },
  );
}
