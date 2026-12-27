import { nativeLifecycleWindowMS } from "#domain/runtime";
import { sleepAbortable } from "./app-headers";

export const runtimeDocumentRequest = (request: Request) =>
  request.method === "GET" && request.headers.get("sec-fetch-mode") === "navigate";

type RuntimeUpdateWaiter = {
  waitForUpdate?: (workspaceID: string, timeoutMS: number, signal?: AbortSignal) => Promise<void>;
};
export type EnsureAttemptVerdict = "done" | "wait" | "stop" | "wake";

export async function waitForRuntimeCondition(options: {
  workspaceID: string;
  hub?: RuntimeUpdateWaiter | undefined;
  timeoutMS: number;
  signal?: AbortSignal | undefined;
  initialDelayMS?: number;
  maxDelayMS?: number;
  nextDelayMS?: (delayMS: number) => number;
  minWaitMS?: number;
  sleep?: ((ms: number) => Promise<unknown>) | undefined;
  now?: () => number;
  check: () => Promise<"done" | "stop" | "wait"> | "done" | "stop" | "wait";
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
    const waitMS =
      delayMS !== undefined
        ? Math.min(delayMS, Math.max(options.minWaitMS ?? 0, remaining))
        : remaining;
    await (options.sleep?.(waitMS) ??
      options.hub?.waitForUpdate?.(options.workspaceID, waitMS, options.signal) ??
      sleepAbortable(waitMS, options.signal));
    if (delayMS !== undefined)
      delayMS = Math.min(
        options.nextDelayMS ? options.nextDelayMS(delayMS) : delayMS,
        options.maxDelayMS ?? Infinity,
      );
  }
}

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
  let [woke, lastObservedAt] = [false, Number.NEGATIVE_INFINITY];
  return waitForRuntimeCondition({
    workspaceID: options.attemptID,
    hub: options.hub,
    timeoutMS: options.timeoutMS ?? nativeLifecycleWindowMS,
    signal: options.signal,
    initialDelayMS: options.initialDelayMS ?? 250,
    maxDelayMS: options.maxDelayMS ?? 1_500,
    nextDelayMS: options.nextDelayMS ?? ((d) => d * 2),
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

export function createRuntimeDemand(
  runtime: {
    get(
      workspaceID: string,
    ): Promise<{ state: string; failure?: string | null | undefined } | null>;
    resumeForApp(workspaceID: string, userID: string): Promise<unknown>;
  },
  hub: {
    ready?(workspaceID: string): boolean;
    use(workspaceID: string): boolean;
    waitForUpdate?(workspaceID: string, timeoutMS: number): Promise<void>;
  },
  sleepFn?: (ms: number) => Promise<unknown>,
  now = () => performance.now(),
) {
  const inflight = new Map<
    string,
    Promise<{ state: string; failure?: string | null | undefined } | null>
  >();
  const getWorkspace = (id: string) => {
    const existing = inflight.get(id);
    if (existing) return existing;
    const p = runtime.get(id).finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  };
  return (workspaceID: string, userID: string) =>
    ensureAttemptReady({
      attemptID: workspaceID,
      hub,
      initialDelayMS: 250,
      maxDelayMS: 1_000,
      nextDelayMS: (d) => d + 250,
      observeIntervalMS: !sleepFn && hub.ready && hub.waitForUpdate ? 2_500 : 0,
      sleep: sleepFn,
      now,
      fastReady: () => Boolean(hub.ready?.(workspaceID) && hub.use(workspaceID)),
      wake: async () => void (await runtime.resumeForApp(workspaceID, userID)),
      observe: async (_elapsed, woke) => {
        const cur = await getWorkspace(workspaceID);
        if (!cur || cur.failure) return "stop";
        if (cur.state === "ready") return hub.use(workspaceID) ? "done" : "stop";
        if (!woke && cur.state === "paused") return "wake";
        return cur.state === "starting" ? "wait" : "stop";
      },
    });
}
