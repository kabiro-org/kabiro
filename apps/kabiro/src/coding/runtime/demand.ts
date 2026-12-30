import type { createDatabase } from "#db/client";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import {
  type AuthorizedWorkspaceRow,
  resolveAuthorizedWorkspaceIn,
} from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { waitAbortable } from "../../shared/event-stream";
import type { createRuntimeController } from "./controller";
import type { RuntimeHub } from "./hub";

export const runtimeDocumentRequest = (request: Request) =>
  request.method === "GET" && request.headers.get("sec-fetch-mode") === "navigate";

type RuntimeUpdateWaiter = {
  waitForUpdate?: (workspaceID: string, timeoutMS: number, signal?: AbortSignal) => Promise<void>;
};
type WaitOptions = {
  hub?: RuntimeUpdateWaiter | undefined;
  timeoutMS?: number;
  signal?: AbortSignal | undefined;
  initialDelayMS?: number;
  maxDelayMS?: number;
  nextDelayMS?: (delayMS: number) => number;
  minWaitMS?: number;
  sleep?: ((ms: number) => Promise<unknown>) | undefined;
  now?: () => number;
};
type EnsureAttemptVerdict = "done" | "wait" | "stop" | "wake";

export async function waitForRuntimeCondition(
  options: WaitOptions & {
    workspaceID: string;
    timeoutMS: number;
    check: () => Promise<"done" | "stop" | "wait"> | "done" | "stop" | "wait";
  },
): Promise<boolean> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutMS;
  let delayMS = options.initialDelayMS;
  for (;;) {
    if (options.signal?.aborted) return false;
    const verdict = await options.check();
    if (options.signal?.aborted) return false;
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
      (options.signal ? waitAbortable(options.signal, waitMS) : Bun.sleep(waitMS)));
    if (delayMS !== undefined)
      delayMS = Math.min(
        options.nextDelayMS ? options.nextDelayMS(delayMS) : delayMS,
        options.maxDelayMS ?? Infinity,
      );
  }
}

async function ensureAttemptReady(
  options: WaitOptions & {
    attemptID: string;
    observeIntervalMS?: number;
    fastReady: () => boolean;
    observe: (elapsedSinceObserveMS: number, woke: boolean) => Promise<EnsureAttemptVerdict>;
    wake?: () => Promise<void>;
  },
): Promise<boolean> {
  if (options.signal?.aborted) return false;
  if (options.fastReady()) return true;
  const now = options.now ?? Date.now;
  const interval = options.observeIntervalMS ?? 0;
  let [woke, lastObservedAt] = [false, Number.NEGATIVE_INFINITY];
  return waitForRuntimeCondition({
    initialDelayMS: 250,
    maxDelayMS: 1_500,
    nextDelayMS: (d) => d * 2,
    ...options,
    workspaceID: options.attemptID,
    timeoutMS: options.timeoutMS ?? nativeLifecycleWindowMS,
    now,
    check: async () => {
      if (options.fastReady()) return "done";
      const elapsed = now() - lastObservedAt;
      if (interval > 0 && elapsed < interval) return "wait";
      const verdict = await options.observe(elapsed, woke);
      if (verdict === "done" || verdict === "stop") return verdict;
      if (verdict === "wake" && !woke && options.wake && !options.signal?.aborted) {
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
    waitForUpdate?(workspaceID: string, timeoutMS: number, signal?: AbortSignal): Promise<void>;
  },
  sleepFn?: (ms: number) => Promise<unknown>,
  now = () => performance.now(),
) {
  const inflight = new Map<
    string,
    Promise<{ state: string; failure?: string | null | undefined } | null>
  >();
  const getWorkspace = (id: string) => {
    const p = inflight.get(id) ?? runtime.get(id).finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  };
  // Detach only this caller. The shared read is retained for other waiters.
  const waitForCaller = <T>(work: Promise<T>, signal?: AbortSignal): Promise<T | null> => {
    if (!signal) return work;
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const abort = () => resolve(null);
      signal.addEventListener("abort", abort, { once: true });
      void work.then(
        (value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        },
        (cause) => {
          signal.removeEventListener("abort", abort);
          reject(cause);
        },
      );
    });
  };
  return (workspaceID: string, userID: string, signal?: AbortSignal) =>
    ensureAttemptReady({
      signal,
      attemptID: workspaceID,
      hub,
      initialDelayMS: 250,
      maxDelayMS: 1_000,
      nextDelayMS: (d) => d + 250,
      observeIntervalMS: !sleepFn && hub.ready && hub.waitForUpdate ? 2_500 : 0,
      sleep: sleepFn,
      now,
      fastReady: () => Boolean(hub.ready?.(workspaceID) && hub.use(workspaceID)),
      wake: async () =>
        void (await waitForCaller(runtime.resumeForApp(workspaceID, userID), signal)),
      observe: async (_elapsed, woke) => {
        const cur = await waitForCaller(getWorkspace(workspaceID), signal);
        if (!cur || cur.failure) return "stop";
        if (cur.state === "ready") return hub.use(workspaceID) ? "done" : "stop";
        if (!woke && cur.state === "paused") return "wake";
        return cur.state === "starting" ? "wait" : "stop";
      },
    });
}

export type WorkspaceWakeRuntime = Pick<
  ReturnType<typeof createRuntimeController>,
  "start" | "startPersisted" | "resumeForSource" | "get"
>;
export type WorkspaceReadyOptions = {
  write?: boolean;
  signal?: AbortSignal;
  sourceOnly?: boolean;
  authorized?: AuthorizedWorkspaceRow;
};

const WAITABLE_STATES = new Set(["starting", "ready", "paused"]);

export function createEnsureWorkspaceReady(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "ready" | "sourceConnected"> & Partial<Pick<RuntimeHub, "waitForUpdate">>,
  runtime: WorkspaceWakeRuntime,
  closing: () => boolean = () => false,
) {
  const isConnected = (id: string, sourceOnly: boolean) =>
    sourceOnly ? hub.sourceConnected(id) : hub.ready(id);
  const accessReady = (id: string, state: string, sourceOnly: boolean) =>
    (sourceOnly ? state === "starting" || state === "ready" : state === "ready") &&
    isConnected(id, sourceOnly);

  async function waitUntilReady(
    workspaceID: string,
    sourceOnly: boolean,
    signal: AbortSignal | undefined,
  ) {
    const checkOpen = () => {
      signal?.throwIfAborted();
      if (closing())
        throw new CommandError("unavailable", "Kabiro is stopping. No operation was dispatched.");
    };
    const ready = await ensureAttemptReady({
      attemptID: workspaceID,
      hub,
      signal,
      minWaitMS: 10,
      observeIntervalMS: 5_000,
      fastReady: () => {
        checkOpen();
        return isConnected(workspaceID, sourceOnly);
      },
      observe: async () => {
        checkOpen();
        const observed = await runtime.get(workspaceID);
        signal?.throwIfAborted();
        if (!observed || !WAITABLE_STATES.has(observed.state))
          throw new CommandError(
            "conflict",
            "Compute is unavailable. Observe its recorded outcome before retrying.",
          );
        return accessReady(workspaceID, observed.state, sourceOnly) ? "done" : "wait";
      },
    });
    if (!ready) {
      signal?.throwIfAborted();
      throw new CommandError(
        "unavailable",
        "Compute preparation is not confirmed. No operation was dispatched.",
      );
    }
  }

  async function wakeWorkspace(
    access: AuthorizedWorkspaceRow,
    workspaceID: string,
    userID: string,
    state: string,
    sourceOnly: boolean,
    write: boolean,
    signal: AbortSignal | undefined,
  ) {
    if (sourceOnly) return void (await runtime.resumeForSource(workspaceID, userID));
    if (state !== "paused") return;
    if (!write)
      await resolveAuthorizedWorkspaceIn(database.db, { workspaceID, userID }, { write: true });
    signal?.throwIfAborted();
    await (access.changeID
      ? runtime.startPersisted(access.changeID, userID)
      : runtime.start(access.projectID, userID, workspaceID));
  }

  return async function ensureWorkspaceReady(
    workspaceID: string,
    userID: string,
    options: WorkspaceReadyOptions = {},
  ): Promise<string> {
    const { write = true, signal, sourceOnly = false } = options;
    signal?.throwIfAborted();
    const access =
      options.authorized ??
      (await resolveAuthorizedWorkspaceIn(database.db, { workspaceID, userID }, { write }));
    if (closing()) throw new CommandError("unavailable", "Kabiro is stopping");
    signal?.throwIfAborted();

    if (isConnected(workspaceID, sourceOnly)) return workspaceID;
    const attemptID = access.attemptID;
    // The Source command observes and validates the retained Actor itself.
    // Avoid a redundant passive native read before that command.
    if (sourceOnly && attemptID && access.attemptReadable) {
      await runtime.resumeForSource(workspaceID, userID);
      signal?.throwIfAborted();
      await waitUntilReady(workspaceID, true, signal);
      return workspaceID;
    }
    const attemptState = (await runtime.get(workspaceID))?.state ?? "unknown";
    if (sourceOnly && (!attemptID || attemptState === "stopped")) {
      await (access.changeID
        ? runtime.startPersisted(access.changeID, userID, write ? undefined : { sourceOnly: true })
        : runtime.start(access.projectID, userID, workspaceID));
      signal?.throwIfAborted();
      await waitUntilReady(workspaceID, true, signal);
      return workspaceID;
    }
    if (!attemptID || !WAITABLE_STATES.has(attemptState))
      throw new CommandError(
        "conflict",
        "Start this Workspace explicitly before accessing compute",
      );
    if (accessReady(workspaceID, attemptState, sourceOnly)) return workspaceID;
    await wakeWorkspace(access, workspaceID, userID, attemptState, sourceOnly, write, signal);
    signal?.throwIfAborted();
    await waitUntilReady(workspaceID, sourceOnly, signal);
    return workspaceID;
  };
}
