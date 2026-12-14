import { readFileSync } from "node:fs";
import { substrateKabiroURL } from "#domain/runtime";
import { closePersistentSubstrateBridges } from "#runtime-kubernetes/substrate-control";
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

type LaneSpec = readonly [
  delay: number,
  tasks: readonly (readonly [failure: string, run: () => Promise<unknown>, everyMs?: number])[],
  options?: BackgroundJobOptions,
];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function startKabiroLifecycle(
  app: LifecycleServices,
  dispatchReady: () => Promise<boolean> = async () => true,
) {
  let stopping = false;
  let activated = false;
  const jobs = createBackgroundJobs(async () => {
    if (stopping || !(await dispatchReady()) || stopping) return false;
    if (!activated) {
      activated = true;
      app.observeRecoveredRuntimes();
      if (!app.idleCompute.sweep) app.idleCompute.start();
    }
    return true;
  });

  // Consolidate periodic work into 4 non-overlapping lanes instead of spawning
  // dozens of independent timers competing for the PostgreSQL pool.
  const lanes: readonly LaneSpec[] = [
    [
      5_000,
      [
        ["Delivery observation failed", () => app.deliveryController.sweep()],
        [
          "Retained Build admission failed",
          async () => (await app.agentController?.dispatchReadyPending()) ?? false,
        ],
        [
          "Retained Stop settlement is unavailable",
          async () => (await app.agentController?.recoverRetainedStops()) ?? false,
        ],
      ],
      { maxIdleDelayMs: 30_000 },
    ],
    [
      10_000,
      [
        ["Input observation failed", () => app.monitoringWorker.sweep()],
        [
          "Browser cleanup observation is unavailable",
          () => app.buildBrowserController.reconcileCleanup(),
        ],
        ["Wiki event admission failed", () => app.wikiSourceUpdates.drain()],
        [
          "Recorded runtime Stop cleanup is unavailable",
          () => app.runtimeController.reconcileStops(),
          15_000,
        ],
        ["Release observation is unavailable", () => app.releaseController.recover(), 15_000],
        // Observe admitted creates. Never repeat an unconfirmed external repository write.
        ["Project setup observation is unavailable", () => app.projectSetup.recover(), 15_000],
      ],
    ],
    [
      30_000,
      [
        [
          "Idle compute reconciliation failed",
          async () => (await app.idleCompute.sweep?.()) ?? false,
        ],
        ["Access revocation remains pending", () => app.accessRevocation.drain()],
        ["Editor access refresh failed", () => app.developerIDEEdge.sweep()],
        [
          "Project preparation recovery is unavailable",
          async () => (await app.setupReadiness.recover?.()) ?? false,
        ],
        ["Runtime access refresh failed", () => app.runtimeAccess.sweep(), MINUTE],
        [
          "Desktop VNC access refresh failed",
          async () => (await app.sweepDesktopVnc?.()) ?? false,
          MINUTE,
        ],
        [
          "Voice stream access refresh failed",
          async () => (await app.sweepVoiceStreams?.()) ?? false,
          MINUTE,
        ],
        ["Work review is unavailable", () => app.learningWorker.sweep(), MINUTE],
        ["Review media retention is unavailable", () => app.reviewMedia.sweep(), MINUTE],
        ["Attachment cleanup is unavailable", () => app.attachmentStore.sweep(), MINUTE],
        [
          "Worker watchdog check failed",
          async () => app.agentController?.sweepWatchdog?.(),
          2 * MINUTE,
        ],
      ],
    ],
    [
      15 * MINUTE,
      [
        ["Wiki reconciliation failed", () => app.knowledgeController.reconcile()],
        ["Wiki hook reconciliation failed", () => app.wikiSourceUpdates.repair()],
        [
          "Environment secret store renewal failed",
          async () => app.environmentSecrets.renew?.(),
          HOUR,
        ],
        [
          "Production trace retention cleanup failed",
          async () => (await app.monitoringWorker.pruneRetention?.()) ?? false,
          HOUR,
        ],
        ["Orphaned S3 blob cleanup failed", () => sweepOrphanedBlobs(app.database), 6 * HOUR],
        [
          "Usage journal retention cleanup failed",
          () => (app.database ? createUsageJournal(app.database).prune() : Promise.resolve(false)),
          6 * HOUR,
        ],
      ],
    ],
  ];

  for (const [delay, entries, options] of lanes) {
    jobs.lane(
      delay,
      entries.map(([failure, run, everyMs]) => ({
        failure,
        run,
        ...(everyMs !== undefined ? { everyMs } : {}),
      })),
      true,
      options,
    );
  }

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
        app.workspaceCommands.close(),
        app.workspaceFiles.close(),
        app.workspaceSSHGateway?.close(),
        app.workspaceSubmission.close(),
        app.monitoringWorker.close(),
        app.deliveryController.close(),
        app.learningWorker.close(),
        app.projectAgentController.shutdown(),
        app.knowledgeController.close(),
        app.projectSetup.close?.(),
        app.setupReadiness.close(),
      ]);
      await Promise.all([
        app.idleCompute.close(),
        app.readInvalidationHub?.close(),
        app.accessRevocation.close(),
        app.workspaceSources?.close(),
        app.agentController?.shutdown(),
      ]);
      closePersistentSubstrateBridges();
    })();
    return closing;
  };
}

const MAX_IDLE_BACKOFF_MS = 60_000;

type BackgroundJobOptions = {
  readonly maxIdleDelayMs?: number;
};

type LaneTask = {
  readonly failure: string;
  readonly run: () => Promise<unknown>;
  readonly everyMs?: number;
};

function isActiveSweepOutcome(outcome: unknown): boolean {
  if (outcome === true) return true;
  if (typeof outcome === "number") return Number.isFinite(outcome) && outcome > 0;
  if (Array.isArray(outcome)) return outcome.length > 0;
  if (outcome && typeof outcome === "object") {
    if ("active" in outcome && typeof outcome.active === "boolean") return outcome.active;
    return Object.values(outcome).some((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
  }
  return false;
}

// One process owns these observations. Skipped ticks are not queued or replayed.
// Clean idle sweeps back off smoothly up to maxIdleDelayMs (default 60s) and snap
// immediately back to the fast base cadence on active work or failures.
export function createBackgroundJobs(ready: () => Promise<boolean> = async () => true) {
  const cancelTimers = new Set<() => void>();
  const running = new Set<Promise<void>>();
  const immediateRunners = new Set<() => void>();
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
  ): void {
    const baseDelay = Math.max(1, delay);
    const maxIdleDelay = Math.max(baseDelay, options?.maxIdleDelayMs ?? MAX_IDLE_BACKOFF_MS);
    let active = false;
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
        run();
      }, waitMs);
      scheduledTimer.unref();
    };

    const run = () => {
      if (stopping || active) return;
      clearScheduled();
      active = true;
      let ran = false;
      let hadError = false;
      let foundWork = false;
      const task = Promise.resolve()
        .then(async () => {
          if (stopping || !(await checkReady()) || stopping) return;
          ran = true;
          foundWork = isActiveSweepOutcome(await operation());
        })
        .catch((cause) => {
          hadError = true;
          logFailure(failure, cause);
        })
        .finally(() => {
          active = false;
          running.delete(task);
          if (stopping) return;
          if (!ran) return scheduleNext(baseDelay);
          if (hadError || foundWork) {
            idleStreak = 0;
            currentDelay = baseDelay;
          } else {
            idleStreak += 1;
            currentDelay = idleStreak > 1 ? Math.min(maxIdleDelay, currentDelay * 2) : baseDelay;
          }
          scheduleNext(currentDelay);
        });
      running.add(task);
    };

    if (immediate) {
      immediateRunners.add(() => {
        idleStreak = 0;
        currentDelay = baseDelay;
        run();
      });
      run();
    } else {
      scheduleNext(baseDelay);
    }
  }

  function lane(
    delay: number,
    tasks: readonly LaneTask[],
    immediate = false,
    options?: BackgroundJobOptions,
  ): void {
    const lastRunAt = new WeakMap<LaneTask, number>();
    every(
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

  const readyProbe = setInterval(() => {
    if (stopping || isReady) return clearReadyProbe();
    void checkReady().then((ok) => {
      if (!ok || stopping) return;
      clearReadyProbe();
      for (const trigger of immediateRunners) trigger();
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
    immediateRunners.clear();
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
  const ca = input.caFile ? readFileSync(input.caFile, "utf8") : undefined;
  if (input.caFile && !ca?.trim())
    throw new Error("Installation dispatch requires its nonempty public CA");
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
