import { logFailure } from "../failure-log";

export type BackgroundJobHandle = {
  /** Schedule an immediate coalesced run (no-op if stopping). */
  wake(): void;
};

export type LaneTask = {
  readonly failure: string;
  readonly run: () => Promise<unknown>;
  /** Optional minimum interval in ms between runs of this task within the lane. */
  readonly everyMs?: number;
};

// One process owns these observations. Skipped ticks are not queued or replayed.
export function createBackgroundJobs(ready: () => Promise<boolean> = async () => true) {
  const timers = new Set<ReturnType<typeof setInterval>>();
  const running = new Set<Promise<void>>();
  const wakes = new Set<() => void>();
  let stopping = false;
  let closing: Promise<void> | undefined;
  let isReady = false;

  async function checkReady() {
    if (stopping) return false;
    if (isReady) return true;
    const ok = await ready();
    if (stopping) return false;
    if (ok) isReady = true;
    return ok;
  }

  function every(
    failure: string,
    operation: () => Promise<unknown>,
    delay: number,
    immediate = false,
  ): BackgroundJobHandle {
    let active = false;
    let pendingWake = false;
    const run = (fromWake = false) => {
      if (stopping) return;
      if (active) {
        if (fromWake) pendingWake = true;
        return;
      }
      active = true;
      pendingWake = false;
      const task = Promise.resolve()
        .then(async () => {
          if (stopping || !(await checkReady()) || stopping) return;
          await operation();
        })
        .then(
          () => {},
          (cause) => logFailure(failure, cause),
        )
        .finally(() => {
          active = false;
          running.delete(task);
          if (pendingWake && !stopping) {
            pendingWake = false;
            queueMicrotask(() => run(false));
          }
        });
      running.add(task);
    };
    const timer = setInterval(() => run(false), delay);
    timer.unref();
    timers.add(timer);
    if (immediate) {
      wakes.add(() => run(false));
      run(false);
    }
    return {
      wake() {
        if (!stopping) queueMicrotask(() => run(true));
      },
    };
  }

  function lane(delay: number, tasks: readonly LaneTask[], immediate = false): BackgroundJobHandle {
    const lastRunAt = new WeakMap<LaneTask, number>();
    return every(
      "Background job lane failed",
      async () => {
        const now = Date.now();
        for (const task of tasks) {
          if (stopping) return;
          if (task.everyMs !== undefined) {
            const previous = lastRunAt.get(task);
            if (previous !== undefined && now - previous < task.everyMs) continue;
            lastRunAt.set(task, now);
          }
          try {
            await task.run();
          } catch (cause) {
            logFailure(task.failure, cause);
          }
        }
      },
      delay,
      immediate,
    );
  }

  // While waiting for initial startup readiness, poll every 1s and immediately
  // trigger all immediate jobs the moment readiness flips true, then stop.
  const readyProbe = setInterval(() => {
    if (stopping || isReady) {
      clearInterval(readyProbe);
      timers.delete(readyProbe);
      return;
    }
    void checkReady().then((ok) => {
      if (!ok || stopping) return;
      clearInterval(readyProbe);
      timers.delete(readyProbe);
      for (const wake of wakes) wake();
    });
  }, 1_000);
  readyProbe.unref();
  timers.add(readyProbe);

  function close() {
    if (closing) return closing;
    stopping = true;
    for (const timer of timers) clearInterval(timer);
    timers.clear();
    wakes.clear();
    closing = Promise.all([...running]).then(() => {});
    return closing;
  }

  return { every, lane, close };
}
