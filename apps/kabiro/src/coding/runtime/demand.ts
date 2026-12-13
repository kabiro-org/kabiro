import { nativeLifecycleWindowMS } from "#domain/runtime";

export function runtimeDocumentRequest(request: Request) {
  return request.method === "GET" && request.headers.get("sec-fetch-mode") === "navigate";
}

const RESUMABLE_DEMAND_STATES = new Set(["pausing", "paused", "resuming"]);
const WAITING_DEMAND_STATES = new Set(["create-intended", "starting", "pausing", "resuming"]);

export type RuntimeUpdateWaiter = {
  waitForUpdate?: (attemptID: string, timeoutMS: number, signal?: AbortSignal) => Promise<void>;
};

export type RuntimeConditionVerdict = "done" | "stop" | "wait" | "continue";

function sleepWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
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

function waitOnce(
  options: {
    attemptID: string;
    hub?: RuntimeUpdateWaiter | undefined;
    signal?: AbortSignal | undefined;
    sleep?: ((ms: number) => Promise<unknown>) | undefined;
  },
  waitMS: number,
): Promise<unknown> {
  if (options.sleep) return options.sleep(waitMS);
  if (options.hub?.waitForUpdate)
    return options.hub.waitForUpdate(options.attemptID, waitMS, options.signal);
  return sleepWithSignal(waitMS, options.signal);
}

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
    await waitOnce(options, waitMS);
    if (delayMS !== undefined) {
      const next = options.nextDelayMS ? options.nextDelayMS(delayMS) : delayMS;
      delayMS = options.maxDelayMS !== undefined ? Math.min(next, options.maxDelayMS) : next;
    }
  }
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
  const tryUse = (attemptID: string) => Boolean(hub.ready?.(attemptID) && hub.use(attemptID));
  return async (attemptID: string, userID: string) => {
    if (tryUse(attemptID)) return true;
    let requested = false;
    return waitForRuntimeCondition({
      attemptID,
      hub,
      timeoutMS: nativeLifecycleWindowMS,
      initialDelayMS: 250,
      maxDelayMS: 1_000,
      nextDelayMS: (delay) => delay + 250,
      sleep,
      now,
      check: async () => {
        if (tryUse(attemptID)) return "done";
        const current = await runtime.get(attemptID);
        if (!current || current.failure) return "stop";
        if (current.state === "ready") return hub.use(attemptID) ? "done" : "stop";
        if (!requested && RESUMABLE_DEMAND_STATES.has(current.state)) {
          requested = true;
          await runtime.resumeForApp(attemptID, userID);
          return "continue";
        }
        return WAITING_DEMAND_STATES.has(current.state) ? "wait" : "stop";
      },
    });
  };
}
