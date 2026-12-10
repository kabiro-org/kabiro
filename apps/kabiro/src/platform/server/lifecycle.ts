import { readFileSync } from "node:fs";
import { substrateKabiroURL } from "#domain/runtime";
import { closePersistentSubstrateBridges } from "#runtime-kubernetes/substrate-control";
import { pruneMastraStorage, shutdownMastraRuntime } from "../../agents/mastra/api";
import { drainNativeOperations } from "../../coding/runtime/native-lock";
import { pruneCompletedOperations } from "../installation/retention";
import { sweepOrphanedBlobs } from "../storage/blob-gc";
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
  | "environmentController"
  | "environmentSecrets"
  | "idleCompute"
  | "knowledgeController"
  | "learningWorker"
  | "mcpConnections"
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
  | "workspaceCollaboration"
  | "workspaceSubmission"
> &
  Partial<
    Pick<
      KabiroApplication,
      | "workspaceSources"
      | "workspaceSSHGateway"
      | "developerEditors"
      | "deployTargetsController"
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
    environmentController,
    environmentSecrets,
    idleCompute,
    knowledgeController,
    learningWorker,
    mcpConnections,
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
      idleCompute.start();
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
        failure: "Deploy promotion observation is unavailable",
        run: async () => application.deployTargetsController?.recover(),
      },
      {
        failure: "Retained Build admission failed",
        run: async () => agentController?.dispatchReadyPending(),
      },
      {
        failure: "Retained Stop settlement is unavailable",
        run: async () => agentController?.recoverRetainedStops(),
      },
    ],
    true,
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
      {
        failure: "Shared submission observation is unavailable",
        run: () => application.workspaceSubmission.recover(),
        everyMs: 15_000,
      },
    ],
    true,
  );
  jobs.lane(
    30_000,
    [
      { failure: "Editor access refresh failed", run: () => developerIDEEdge.sweep() },
      {
        failure: "Editor recovery observation is unavailable",
        run: async () => application.developerEditors?.recover(),
      },
      {
        failure: "Project preparation recovery is unavailable",
        run: async () => application.setupReadiness.recover?.(),
      },
      {
        failure: "MCP credential recovery is unavailable",
        run: () => mcpConnections.recover(),
      },
      {
        failure: "Runtime access refresh failed",
        run: () => runtimeAccess.sweep(),
        everyMs: 60_000,
      },
      {
        failure: "Desktop VNC access refresh failed",
        run: async () => application.sweepDesktopVnc?.(),
        everyMs: 60_000,
      },
      {
        failure: "Voice stream access refresh failed",
        run: async () => application.sweepVoiceStreams?.(),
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
        run: async () => {
          await agentController?.sweepWatchdog?.();
        },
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
        failure: "Environment save recovery failed",
        run: () => environmentController.recover(),
        everyMs: 60 * 60_000,
      },
      {
        failure: "Mastra storage retention failed",
        run: () => pruneMastraStorage(),
        everyMs: 6 * 60 * 60_000,
      },
      {
        failure: "Completed operation retention failed",
        run: async () => {
          await pruneCompletedOperations(application.database);
        },
        everyMs: 6 * 60 * 60_000,
      },
      {
        failure: "Orphaned S3 blob cleanup failed",
        run: async () => {
          await sweepOrphanedBlobs(application.database);
        },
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
        application.workspaceCollaboration.close(),
        application.workspaceSubmission.close(),
        monitoringWorker.close(),
        deliveryController.close(),
        learningWorker.close(),
        projectAgentController.shutdown(),
        knowledgeController.close(),
        application.setupReadiness.close(),
      ]);
      await Promise.all([
        idleCompute.close(),
        application.readInvalidationHub?.close(),
        application.accessRevocation.close(),
        application.workspaceSources?.close(),
        application.developerEditors?.close(),
        agentController?.shutdown(),
        shutdownMastraRuntime(),
      ]);
      closePersistentSubstrateBridges();
    })();
    return closing;
  };
}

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
