import { CommandError } from "../../shared/command-error";
import { createManagedEventStream, waitAbortable } from "../../shared/event-stream";
import type { ActivityEvent } from "./contracts";
import { createActivityWake } from "./opencode-adapter";

// The browser observes an admitted Build. Detaching never interrupts or repeats
// it. Full replacement snapshots also reconcile gaps in OpenCode's live-only SSE.
export function agentActivityStream<T, A = void>(options: {
  signal: AbortSignal;
  authorize?(): Promise<A>;
  read(auth: A): Promise<T>;
  subscribe(notify: () => void): Promise<() => void>;
  reconcileMS?: number;
  coalesceMS?: number;
}) {
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  return createManagedEventStream<ActivityEvent<T>>(
    signal,
    (stream) => {
      const wake = createActivityWake(signal);
      let pending: ActivityEvent<T> | undefined;
      let previous = "";
      let detach: (() => void) | undefined;

      const flush = () => {
        if (!pending || signal.aborted || stream.desiredSize() <= 0) return;
        const frame = pending;
        pending = undefined;
        stream.enqueue(frame);
      };
      const emitSnapshot = async (auth: A) => {
        const snapshot = await options.read(auth);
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
      };
      const streamFrames = async (auth: A) => {
        while (!signal.aborted) {
          const revision = wake.revision();
          if (!(await emitSnapshot(auth))) break;
          await wake.wait(revision, options.reconcileMS ?? 15_000);
          if (!signal.aborted) await waitAbortable(signal, options.coalesceMS ?? 100);
        }
      };
      const pump = async () => {
        try {
          const auth = (options.authorize ? await options.authorize() : undefined) as A;
          if (signal.aborted) return;
          detach = await options.subscribe(wake.notify);
          await streamFrames(auth);
        } catch (cause) {
          if (!signal.aborted) {
            stream.close(
              cause instanceof CommandError ? cause : new Error("Build activity disconnected"),
            );
          }
        } finally {
          detach?.();
          wake.dispose();
          stream.close();
        }
      };
      stream.onPull(flush);
      stream.onClose(() => {
        pending = undefined;
        controller.abort();
      });
      void pump();
    },
    1,
  );
}
