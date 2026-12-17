import { readFileSync } from "node:fs";
import { substrateKabiroURL } from "#domain/runtime";
import { closePersistentSubstrateBridges } from "#runtime-kubernetes/substrate-control";
import { drainNativeOperations } from "../../coding/runtime/native-lock";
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
  | "setupReadiness"
  | "releaseController"
  | "reviewMedia"
  | "runtimeAccess"
  | "wikiSourceUpdates"
  | "accessRevocation"
  | "workspaceCommands"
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

type LaneTask = readonly [failure: string, run: () => Promise<unknown>, everyMs?: number];
type LaneSpec = readonly [delay: number, tasks: readonly LaneTask[], maxIdleDelayMs?: number];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const MAX_IDLE_BACKOFF_MS = 60_000;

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

// One process owns these observations; skipped ticks are never queued, and idle sweeps back off smoothly.
function createLaneScheduler(ready: () => Promise<boolean>) {
  const cancelTimers = new Set<() => void>();
  const running = new Set<Promise<void>>();
  const triggers: Array<() => void> = [];
  let stopping = false;
  let isReady = false;
  let closing: Promise<void> | undefined;

  async function checkReady() {
    if (stopping) return false;
    if (isReady) return true;
    const ok = await ready();
    if (!stopping && ok) isReady = true;
    return !stopping && ok;
  }

  function scheduleLane([delay, tasks, maxIdleDelayMs]: LaneSpec) {
    const baseDelay = Math.max(1, delay);
    const maxIdleDelay = Math.max(baseDelay, maxIdleDelayMs ?? MAX_IDLE_BACKOFF_MS);
    const lastRunAt = new Map<number, number>();
    let active = false;
    let idleStreak = 0;
    let currentDelay = baseDelay;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const clear = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    cancelTimers.add(clear);

    const scheduleNext = (waitMs: number) => {
      clear();
      if (stopping) return;
      timer = setTimeout(() => {
        timer = undefined;
        run();
      }, waitMs);
      timer.unref();
    };

    const runTasks = async () => {
      let activeOrFailed = false;
      const now = Date.now();
      for (let i = 0; i < tasks.length; i++) {
        if (stopping) return activeOrFailed;
        const [failure, op, everyMs] = tasks[i] as LaneTask;
        const prev = lastRunAt.get(i);
        if (everyMs !== undefined) {
          if (prev !== undefined && now - prev < everyMs) continue;
          lastRunAt.set(i, now);
        }
        try {
          if (isActiveSweepOutcome(await op())) activeOrFailed = true;
        } catch (cause) {
          activeOrFailed = true;
          logFailure(failure, cause);
        }
      }
      return activeOrFailed;
    };

    const run = () => {
      if (stopping || active) return;
      clear();
      active = true;
      let ran = false;
      let activeOrFailed = false;
      const task = Promise.resolve()
        .then(async () => {
          if (!(await checkReady())) return;
          ran = true;
          activeOrFailed = await runTasks();
        })
        .catch((cause) => {
          activeOrFailed = true;
          logFailure("Background job lane failed", cause);
        })
        .finally(() => {
          active = false;
          running.delete(task);
          if (stopping) return;
          if (!ran) return scheduleNext(baseDelay);
          idleStreak = activeOrFailed ? 0 : idleStreak + 1;
          currentDelay = activeOrFailed
            ? baseDelay
            : idleStreak > 1
              ? Math.min(maxIdleDelay, currentDelay * 2)
              : baseDelay;
          scheduleNext(currentDelay);
        });
      running.add(task);
    };

    triggers.push(() => {
      idleStreak = 0;
      currentDelay = baseDelay;
      run();
    });
    run();
  }

  const probe = () => {
    if (stopping || isReady) return stopProbe();
    void checkReady().then((ok) => {
      if (!ok || stopping) return;
      stopProbe();
      for (const trigger of triggers) trigger();
    });
  };
  const readyProbe = setInterval(probe, 250);
  const stopProbe = () => {
    clearInterval(readyProbe);
    cancelTimers.delete(stopProbe);
  };
  readyProbe.unref();
  cancelTimers.add(stopProbe);
  probe();

  return {
    scheduleLane,
    close() {
      if (closing) return closing;
      stopping = true;
      for (const cancel of cancelTimers) cancel();
      cancelTimers.clear();
      triggers.length = 0;
      closing = Promise.all([...running]).then(() => {});
      return closing;
    },
  };
}

export function startKabiroLifecycle(
  app: LifecycleServices,
  dispatchReady: () => Promise<boolean> = async () => true,
) {
  let stopping = false;
  let activated = false;
  const scheduler = createLaneScheduler(async () => {
    if (stopping || !(await dispatchReady()) || stopping) return false;
    if (!activated) {
      activated = true;
      app.observeRecoveredRuntimes();
      if (!app.idleCompute.sweep) app.idleCompute.start();
    }
    return true;
  });

  // 4 non-overlapping lanes avoid spawning dozens of independent timers competing for PostgreSQL.
  const lanes: readonly LaneSpec[] = [
    [
      5_000,
      [
        ["Delivery observation failed", () => app.deliveryController.sweep()],
        [
          "Retained Build admission failed",
          async () => (await app.agentController?.dispatchReadyPending()) ?? false,
        ],
      ],
      30_000,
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
        ["Release observation is unavailable", () => app.releaseController.recover(), 15_000],
      ],
    ],
    [
      30_000,
      [
        [
          "Idle compute reconciliation failed",
          async () => (await app.idleCompute.sweep?.()) ?? false,
        ],
        ["Editor access refresh failed", () => app.developerIDEEdge.sweep()],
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
        [
          "Usage journal retention cleanup failed",
          () => (app.database ? createUsageJournal(app.database).prune() : Promise.resolve(false)),
          6 * HOUR,
        ],
      ],
    ],
  ];
  for (const lane of lanes) scheduler.scheduleLane(lane);

  let closing: Promise<void> | undefined;
  return () => {
    stopping = true;
    closing ??= (async () => {
      // Stop admitting ticks synchronously, drain native pause/resume ops, then join owned work.
      await Promise.all([
        drainNativeOperations(100_000),
        scheduler.close(),
        app.workspaceCommands.close(),
        app.workspaceSSHGateway?.close(),
        app.workspaceSubmission.close(),
        app.monitoringWorker.close(),
        app.deliveryController.close(),
        app.learningWorker.close(),
        app.projectAgentController.shutdown(),
        app.knowledgeController.close(),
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

// Cold Actors must not call an unrouted public origin before Kubernetes endpoint publication.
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
  const observe = async () => {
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
  };
  return () => {
    if (ready) return Promise.resolve(true);
    pending ??= observe().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
