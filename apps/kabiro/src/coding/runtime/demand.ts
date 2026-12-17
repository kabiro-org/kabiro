import { nativeLifecycleWindowMS } from "#domain/runtime";

export const runtimeDocumentRequest = (request: Request) =>
  request.method === "GET" && request.headers.get("sec-fetch-mode") === "navigate";

export type RuntimeUpdateWaiter = {
  waitForUpdate?: (attemptID: string, timeoutMS: number, signal?: AbortSignal) => Promise<void>;
};
export type RuntimeConditionVerdict = "done" | "stop" | "wait" | "continue";
export type EnsureAttemptVerdict = "done" | "wait" | "stop" | "wake";

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return Bun.sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}

const waitStep = (
  options: {
    attemptID: string;
    hub?: RuntimeUpdateWaiter | undefined;
    signal?: AbortSignal | undefined;
    sleep?: ((ms: number) => Promise<unknown>) | undefined;
  },
  waitMS: number,
) =>
  options.sleep
    ? options.sleep(waitMS)
    : options.hub?.waitForUpdate
      ? options.hub.waitForUpdate(options.attemptID, waitMS, options.signal)
      : sleepWithSignal(waitMS, options.signal);

/** Shared wait-for-ready loop driven by `hub.waitForUpdate` with signal-aware backoff. */
export async function waitForRuntimeCondition(options: {
  attemptID: string;
  hub?: RuntimeUpdateWaiter | undefined;
  timeoutMS: number;
  signal?: AbortSignal | undefined;
  initialDelayMS?: number;
  maxDelayMS?: number;
  nextDelayMS?: (delayMS: number) => number;
  minWaitMS?: number;
  requireWaiter?: boolean;
  sleep?: ((ms: number) => Promise<unknown>) | undefined;
  now?: () => number;
  check: () => Promise<RuntimeConditionVerdict> | RuntimeConditionVerdict;
}): Promise<boolean> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutMS;
  let delayMS = options.initialDelayMS;
  for (;;) {
    const verdict = await options.check();
    if (verdict === "done") return true;
    if (verdict === "stop" || options.signal?.aborted) return false;
    const remaining = deadline - now();
    if (remaining <= 0) return false;
    if (verdict === "continue") continue;
    if (options.requireWaiter && !options.hub?.waitForUpdate) return false;
    const waitMS =
      delayMS !== undefined
        ? Math.min(delayMS, Math.max(options.minWaitMS ?? 0, remaining))
        : remaining;
    await waitStep(options, waitMS);
    if (delayMS !== undefined) {
      const next = options.nextDelayMS ? options.nextDelayMS(delayMS) : delayMS;
      delayMS = options.maxDelayMS !== undefined ? Math.min(next, options.maxDelayMS) : next;
    }
  }
}

/** Unified wake-and-wait primitive shared by runtime demand, workspace compute access, and source wake. */
export async function ensureAttemptReady(options: {
  attemptID: string;
  hub?: RuntimeUpdateWaiter | undefined;
  timeoutMS?: number;
  signal?: AbortSignal | undefined;
  initialDelayMS?: number;
  maxDelayMS?: number;
  nextDelayMS?: (delayMS: number) => number;
  minWaitMS?: number;
  observeIntervalMS?: number;
  sleep?: ((ms: number) => Promise<unknown>) | undefined;
  now?: () => number;
  fastReady: () => boolean;
  observe: (elapsedSinceObserveMS: number, woke: boolean) => Promise<EnsureAttemptVerdict>;
  wake?: () => Promise<void>;
}): Promise<boolean> {
  if (options.fastReady()) return true;
  const now = options.now ?? Date.now;
  const interval = options.observeIntervalMS ?? 0;
  let woke = false;
  let lastObservedAt = Number.NEGATIVE_INFINITY;
  return waitForRuntimeCondition({
    attemptID: options.attemptID,
    hub: options.hub,
    timeoutMS: options.timeoutMS ?? nativeLifecycleWindowMS,
    signal: options.signal,
    initialDelayMS: options.initialDelayMS ?? 250,
    maxDelayMS: options.maxDelayMS ?? 1_500,
    nextDelayMS: options.nextDelayMS ?? ((delay) => delay * 2),
    ...(options.minWaitMS !== undefined ? { minWaitMS: options.minWaitMS } : {}),
    sleep: options.sleep,
    now,
    check: async () => {
      if (options.fastReady()) return "done";
      const elapsed = now() - lastObservedAt;
      if (interval > 0 && elapsed < interval) return "wait";
      const verdict = await options.observe(elapsed, woke);
      if (verdict === "done" || verdict === "stop") return verdict;
      if (verdict === "wake" && !woke && options.wake) {
        woke = true;
        await options.wake();
      }
      lastObservedAt = now();
      return "wait";
    },
  });
}

// Only a deliberate App open or trusted App activity calls this command.
// Polling, health reads and socket reconnects continue to observe without waking.
export function createRuntimeDemand(
  runtime: {
    get(attemptID: string): Promise<{ state: string; failure: string | null } | null>;
    resumeForApp(attemptID: string, userID: string): Promise<unknown>;
  },
  hub: {
    ready?(attemptID: string): boolean;
    use(attemptID: string): boolean;
    waitForUpdate?(attemptID: string, timeoutMS: number): Promise<void>;
  },
  sleep?: (ms: number) => Promise<unknown>,
  now = () => performance.now(),
) {
  const inflight = new Map<string, Promise<{ state: string; failure: string | null } | null>>();
  const getAttempt = (id: string) => {
    let p = inflight.get(id);
    if (!p) {
      p = runtime.get(id).finally(() => {
        if (inflight.get(id) === p) inflight.delete(id);
      });
      inflight.set(id, p);
    }
    return p;
  };
  return (attemptID: string, userID: string) =>
    ensureAttemptReady({
      attemptID,
      hub,
      initialDelayMS: 250,
      maxDelayMS: 1_000,
      nextDelayMS: (delay) => delay + 250,
      observeIntervalMS: !sleep && hub.ready && hub.waitForUpdate ? 2_500 : 0,
      sleep,
      now,
      fastReady: () => Boolean(hub.ready?.(attemptID) && hub.use(attemptID)),
      wake: async () => {
        await runtime.resumeForApp(attemptID, userID);
      },
      observe: async (_elapsed, woke) => {
        const current = await getAttempt(attemptID);
        if (!current || current.failure) return "stop";
        if (current.state === "ready") return hub.use(attemptID) ? "done" : "stop";
        if (!woke && current.state === "paused") return "wake";
        return current.state === "starting" ? "wait" : "stop";
      },
    });
}
