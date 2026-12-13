import { readFileSync } from "node:fs";
import { substrateKabiroURL } from "#domain/runtime";
import { closePersistentSubstrateBridges } from "#runtime-kubernetes/substrate-control";
import { shutdownMastraRuntime } from "../../agents/mastra/api";
import { drainNativeOperations } from "../../coding/runtime/native-lock";
import { sweepOrphanedBlobs } from "../storage/blob-gc";
import { createUsageJournal } from "../usage/journal";
import type { KabiroApplication } from "./application";
import { logFailure } from "./failure-log";

type LifecycleServices = Pick<
  KabiroApplication,
  | "database"
  | "agentController"
  | "attachmentStore"
  | "buildBrowserController"
  | "developerIDEEdge"
  | "deliveryController"
  | "environmentSecrets"
  | "idleCompute"
  | "knowledgeController"
  | "learningWorker"
  | "monitoringWorker"
  | "observeRecoveredRuntimes"
  | "projectAgentController"
  | "projectSetup"
  | "setupReadiness"
  | "releaseController"
  | "reviewMedia"
  | "runtimeAccess"
  | "runtimeController"
  | "wikiSourceUpdates"
  | "accessRevocation"
  | "workspaceCommands"
  | "workspaceFiles"
  | "workspaceSubmission"
> &
  Partial<
    Pick<
      KabiroApplication,
      | "workspaceSources"
      | "workspaceSSHGateway"
      | "readInvalidationHub"
      | "sweepDesktopVnc"
      | "sweepVoiceStreams"
    >
  >;

export function startKabiroLifecycle(
  application: LifecycleServices,
  dispatchReady: () => Promise<boolean> = async () => true,
) {
  const {
    agentController,
    attachmentStore,
    buildBrowserController,
    developerIDEEdge,
    deliveryController,
    environmentSecrets,
    idleCompute,
    knowledgeController,
    learningWorker,
    monitoringWorker,
    observeRecoveredRuntimes,
    projectAgentController,
    projectSetup,
    releaseController,
    reviewMedia,
    runtimeAccess,
    runtimeController,
    wikiSourceUpdates,
  } = application;
  let stopping = false;
  let activated = false;
  const jobs = createBackgroundJobs(async () => {
    if (stopping || !(await dispatchReady()) || stopping) return false;
    if (!activated) {
      activated = true;
      observeRecoveredRuntimes();
      if (!idleCompute.sweep) idleCompute.start();
    }
    return true;
  });
  // Consolidate periodic work into 4 non-overlapping lanes instead of spawning
  // dozens of independent timers competing for the PostgreSQL pool.
  jobs.lane(
    5_000,
    [
      { failure: "Delivery observation failed", run: () => deliveryController.sweep() },
      {
        failure: "Retained Build admission failed",
        run: async () => (agentController ? agentController.dispatchReadyPending() : false),
      },
      {
        failure: "Retained Stop settlement is unavailable",
        run: async () => (agentController ? agentController.recoverRetainedStops() : false),
      },
    ],
    true,
    { maxIdleDelayMs: 30_000 },
  );
  jobs.lane(
    10_000,
    [
      { failure: "Input observation failed", run: () => monitoringWorker.sweep() },
      {
        failure: "Browser cleanup observation is unavailable",
        run: () => buildBrowserController.reconcileCleanup(),
      },
      { failure: "Wiki event admission failed", run: () => wikiSourceUpdates.drain() },
      {
        failure: "Recorded runtime Stop cleanup is unavailable",
        run: () => runtimeController.reconcileStops(),
        everyMs: 15_000,
      },
      {
        failure: "Release observation is unavailable",
        run: () => releaseController.recover(),
        everyMs: 15_000,
      },
      // Observe admitted creates. Never repeat an unconfirmed external repository write.
      {
        failure: "Project setup observation is unavailable",
        run: () => projectSetup.recover(),
        everyMs: 15_000,
      },
    ],
    true,
  );
  jobs.lane(
    30_000,
    [
      {
        failure: "Idle compute reconciliation failed",
        run: async () => (await idleCompute.sweep?.()) ?? false,
      },
      {
        failure: "Access revocation remains pending",
        run: () => application.accessRevocation.drain(),
      },
      { failure: "Editor access refresh failed", run: () => developerIDEEdge.sweep() },
      {
        failure: "Project preparation recovery is unavailable",
        run: async () => (await application.setupReadiness.recover?.()) ?? false,
      },
      {
        failure: "Runtime access refresh failed",
        run: () => runtimeAccess.sweep(),
        everyMs: 60_000,
      },
      {
        failure: "Desktop VNC access refresh failed",
        run: async () => (await application.sweepDesktopVnc?.()) ?? false,
        everyMs: 60_000,
      },
      {
        failure: "Voice stream access refresh failed",
        run: async () => (await application.sweepVoiceStreams?.()) ?? false,
        everyMs: 60_000,
      },
      {
        failure: "Work review is unavailable",
        run: () => learningWorker.sweep(),
        everyMs: 60_000,
      },
      {
        failure: "Review media retention is unavailable",
        run: () => reviewMedia.sweep(),
        everyMs: 60_000,
      },
      {
        failure: "Attachment cleanup is unavailable",
        run: () => attachmentStore.sweep(),
        everyMs: 60_000,
      },
      {
        failure: "Worker watchdog check failed",
        run: () => Promise.resolve(agentController?.sweepWatchdog?.()),
        everyMs: 2 * 60_000,
      },
    ],
    true,
  );
  jobs.lane(
    15 * 60_000,
    [
      { failure: "Wiki reconciliation failed", run: () => knowledgeController.reconcile() },
      { failure: "Wiki hook reconciliation failed", run: () => wikiSourceUpdates.repair() },
      {
        failure: "Environment secret store renewal failed",
        run: async () => environmentSecrets.renew?.(),
        everyMs: 60 * 60_000,
      },
      {
        failure: "Production trace retention cleanup failed",
        run: async () => (await monitoringWorker.pruneRetention?.()) ?? false,
        everyMs: 60 * 60_000,
      },
      {
        failure: "Orphaned S3 blob cleanup failed",
        run: () => sweepOrphanedBlobs(application.database),
        everyMs: 6 * 60 * 60_000,
      },
      {
        failure: "Usage journal retention cleanup failed",
        run: () =>
          application.database
            ? createUsageJournal(application.database).prune()
            : Promise.resolve(false),
        everyMs: 6 * 60 * 60_000,
      },
    ],
    true,
  );
  let closing: Promise<void> | undefined;
  return () => {
    stopping = true;
    closing ??= (async () => {
      // Stop admitting ticks synchronously, then abort and join owned work.
      // An irreversible Delivery already in flight is observed, never replayed.
      await Promise.all([
        // A restart during Pause or Resume leaves that outcome unconfirmed; wait for it first.
        drainNativeOperations(100_000),
        jobs.close(),
        application.workspaceCommands.close(),
        application.workspaceFiles.close(),
        application.workspaceSSHGateway?.close(),
        application.workspaceSubmission.close(),
        monitoringWorker.close(),
        deliveryController.close(),
        learningWorker.close(),
        projectAgentController.shutdown(),
        knowledgeController.close(),
        application.projectSetup.close?.(),
        application.setupReadiness.close(),
      ]);
      await Promise.all([
        idleCompute.close(),
        application.readInvalidationHub?.close(),
        application.accessRevocation.close(),
        application.workspaceSources?.close(),
        agentController?.shutdown(),
        shutdownMastraRuntime(),
      ]);
      closePersistentSubstrateBridges();
    })();
    return closing;
  };
}

const MAX_IDLE_BACKOFF_MS = 60_000;

export type BackgroundJobHandle = {
  /** Schedule an immediate coalesced run and snap backoff back to the base cadence (no-op if stopping). */
  wake(): void;
};

export type BackgroundJobOptions = {
  /** Upper bound in ms for adaptive idle backoff (defaults to max(delay, 60_000)). */
  readonly maxIdleDelayMs?: number;
};

export type LaneTask = {
  readonly failure: string;
  readonly run: () => Promise<unknown>;
  /** Optional minimum interval in ms between runs of this task within the lane. */
  readonly everyMs?: number;
};

function isActiveSweepOutcome(outcome: unknown): boolean {
  if (outcome === undefined) return false;
  if (outcome === true) return true;
  if (typeof outcome === "number") return Number.isFinite(outcome) && outcome > 0;
  if (Array.isArray(outcome)) return outcome.length > 0;
  if (outcome && typeof outcome === "object") {
    if ("active" in outcome && typeof outcome.active === "boolean") return outcome.active;
    return Object.values(outcome).some(
      (value) => typeof value === "number" && Number.isFinite(value) && value > 0,
    );
  }
  return false;
}

function nextBackoffState(input: {
  hadError: boolean;
  foundWork: boolean;
  baseDelay: number;
  currentDelay: number;
  maxIdleDelay: number;
  idleStreak: number;
}) {
  if (input.hadError || input.foundWork) {
    return { idleStreak: 0, currentDelay: input.baseDelay };
  }
  const idleStreak = input.idleStreak + 1;
  const currentDelay =
    idleStreak > 1 ? Math.min(input.maxIdleDelay, input.currentDelay * 2) : input.baseDelay;
  return { idleStreak, currentDelay };
}

// One process owns these observations. Skipped ticks are not queued or replayed.
// Clean idle sweeps back off smoothly up to maxIdleDelayMs (default 60s) and snap
// immediately back to the fast base cadence on active work, failures, or .wake().
export function createBackgroundJobs(ready: () => Promise<boolean> = async () => true) {
  const cancelTimers = new Set<() => void>();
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
    options?: BackgroundJobOptions,
  ): BackgroundJobHandle {
    const baseDelay = Math.max(1, delay);
    const maxIdleDelay = Math.max(baseDelay, options?.maxIdleDelayMs ?? MAX_IDLE_BACKOFF_MS);
    let active = false;
    let pendingWake = false;
    let wakeQueued = false;
    let idleStreak = 0;
    let currentDelay = baseDelay;
    let scheduledTimer: ReturnType<typeof setTimeout> | undefined;

    const clearScheduled = () => {
      if (scheduledTimer === undefined) return;
      clearTimeout(scheduledTimer);
      scheduledTimer = undefined;
    };
    cancelTimers.add(clearScheduled);

    const scheduleNext = (waitMs: number) => {
      clearScheduled();
      if (stopping) return;
      scheduledTimer = setTimeout(() => {
        scheduledTimer = undefined;
        run(false);
      }, waitMs);
      scheduledTimer.unref();
    };

    const finishRun = (ran: boolean, hadError: boolean, foundWork: boolean) => {
      if (stopping) return;
      if (pendingWake) {
        pendingWake = false;
        idleStreak = 0;
        currentDelay = baseDelay;
        queueMicrotask(() => run(true));
        return;
      }
      if (!ran) {
        scheduleNext(baseDelay);
        return;
      }
      const next = nextBackoffState({
        hadError,
        foundWork,
        baseDelay,
        currentDelay,
        maxIdleDelay,
        idleStreak,
      });
      idleStreak = next.idleStreak;
      currentDelay = next.currentDelay;
      scheduleNext(currentDelay);
    };

    const run = (fromWake = false) => {
      if (stopping) return;
      clearScheduled();
      if (fromWake) {
        idleStreak = 0;
        currentDelay = baseDelay;
      }
      if (active) {
        if (fromWake) pendingWake = true;
        return;
      }
      active = true;
      pendingWake = false;
      let ran = false;
      let hadError = false;
      let foundWork = false;
      const task = Promise.resolve()
        .then(async () => {
          if (stopping || !(await checkReady()) || stopping) return;
          ran = true;
          foundWork = isActiveSweepOutcome(await operation());
        })
        .then(
          () => {},
          (cause) => {
            hadError = true;
            logFailure(failure, cause);
          },
        )
        .finally(() => {
          active = false;
          running.delete(task);
          finishRun(ran, hadError, foundWork);
        });
      running.add(task);
    };

    const wake = () => {
      if (stopping) return;
      idleStreak = 0;
      currentDelay = baseDelay;
      clearScheduled();
      if (active) {
        pendingWake = true;
        return;
      }
      if (wakeQueued) return;
      wakeQueued = true;
      queueMicrotask(() => {
        wakeQueued = false;
        run(true);
      });
    };

    if (immediate) {
      wakes.add(wake);
      run(false);
    } else {
      scheduleNext(baseDelay);
    }
    return { wake };
  }

  function lane(
    delay: number,
    tasks: readonly LaneTask[],
    immediate = false,
    options?: BackgroundJobOptions,
  ): BackgroundJobHandle {
    const lastRunAt = new WeakMap<LaneTask, number>();
    return every(
      "Background job lane failed",
      async () => {
        const now = Date.now();
        let activeOrFailed = false;
        for (const task of tasks) {
          if (stopping) return activeOrFailed;
          if (task.everyMs !== undefined) {
            const previous = lastRunAt.get(task);
            if (previous !== undefined && now - previous < task.everyMs) continue;
            lastRunAt.set(task, now);
          }
          try {
            if (isActiveSweepOutcome(await task.run())) activeOrFailed = true;
          } catch (cause) {
            activeOrFailed = true;
            logFailure(task.failure, cause);
          }
        }
        return activeOrFailed;
      },
      delay,
      immediate,
      options,
    );
  }

  // While waiting for initial startup readiness, poll every 1s and immediately
  // trigger all immediate jobs the moment readiness flips true, then stop.
  const readyProbe = setInterval(() => {
    if (stopping || isReady) {
      clearReadyProbe();
      return;
    }
    void checkReady().then((ok) => {
      if (!ok || stopping) return;
      clearReadyProbe();
      for (const wake of wakes) wake();
    });
  }, 1_000);
  const clearReadyProbe = () => {
    clearInterval(readyProbe);
    cancelTimers.delete(clearReadyProbe);
  };
  readyProbe.unref();
  cancelTimers.add(clearReadyProbe);

  function close() {
    if (closing) return closing;
    stopping = true;
    for (const cancel of cancelTimers) cancel();
    cancelTimers.clear();
    wakes.clear();
    closing = Promise.all([...running]).then(() => {});
    return closing;
  }

  return { every, lane, close };
}

// A listening process and a completed bootstrap marker precede Kubernetes
// endpoint publication. Cold Actors must not call an unrouted public origin.
export function createStartupDispatchGate(input: {
  required: boolean;
  origin: string;
  nativeBinding?: unknown;
  startupID: string;
  caFile?: string | undefined;
}) {
  if (!input.required) return async () => true;
  const target =
    input.nativeBinding === undefined
      ? input.origin
      : new URL(substrateKabiroURL("/internal/runtime-connect", input.nativeBinding)).origin;
  const origin = new URL(target);
  if (origin.protocol !== "https:" || target !== origin.origin)
    throw new Error("Installation dispatch requires its HTTPS origin");
  let ca: string | undefined;
  if (input.caFile) {
    ca = readFileSync(input.caFile, "utf8");
    if (!ca.trim()) throw new Error("Installation dispatch requires its nonempty public CA");
  }
  let ready = false;
  let waiting = false;
  let pending: Promise<boolean> | undefined;
  async function observe() {
    const response = await fetch(new URL("/health/ready?installation=complete", origin), {
      ...(ca ? { tls: { ca } } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    }).catch(() => null);
    ready = Boolean(
      response?.ok &&
        response.headers.get("x-open-kabiro") === "ready" &&
        response.headers.get("x-open-kabiro-startup") === input.startupID,
    );
    await response?.body?.cancel();
    if (ready) console.info("Kabiro public HTTPS startup route is ready for background work");
    else if (!waiting) {
      waiting = true;
      console.info("Kabiro background work is waiting for its public HTTPS startup route");
    }
    return ready;
  }
  return () => {
    if (ready) return Promise.resolve(true);
    pending ??= observe().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
