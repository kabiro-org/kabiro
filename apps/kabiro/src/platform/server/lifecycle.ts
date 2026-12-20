import { closePersistentSubstrateBridges } from "#runtime-kubernetes/substrate-control";
import { drainNativeOperations } from "../../coding/runtime/substrate-config";
import { createUsageJournal } from "../usage/journal";
import type { KabiroApplication } from "./application";
import { logFailure } from "./failure-log";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function startKabiroLifecycle(app: KabiroApplication) {
  app.observeRecoveredRuntimes();

  let stopping = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const running = new Set<Promise<void>>();

  // 1x startup crash-recovery pass for active event-driven controllers (zero ongoing idle polling).
  const startupRecovery: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
    ["Delivery startup recovery failed", () => app.deliveryController.sweep()],
    [
      "Retained Build startup recovery failed",
      async () => (await app.agentController?.dispatchPending()) ?? false,
    ],
    ["Input startup recovery failed", () => app.monitoringWorker.sweep()],
    [
      "Browser cleanup startup recovery failed",
      () => app.buildBrowserController.reconcileCleanup(),
    ],
    [
      "Change branch startup recovery failed",
      async () => (await app.changeController?.recover()) ?? false,
    ],
    ["Release startup recovery failed", () => app.releaseController.recover()],
  ];
  for (const [failure, run] of startupRecovery) {
    const p: Promise<void> = Promise.resolve()
      .then(run)
      .then(
        () => {},
        (cause) => logFailure(failure, cause),
      )
      .finally(() => {
        running.delete(p);
      });
    running.add(p);
  }

  // Only low-frequency retention GC and slow safety-net maintenance run periodically.
  // All active workflows (delivery, agent, monitoring, browser cleanup, change, release, idle compute)
  // are event-/webhook-/timer-driven -> 0 idle DB queries per minute.
  const tasks: ReadonlyArray<readonly [string, () => Promise<unknown>, number]> = [
    ["Editor access refresh failed", () => app.developerIDEEdge.sweep(), 5 * MINUTE],
    ["Review media retention is unavailable", () => app.reviewMedia.sweep(), HOUR],
    ["Attachment cleanup is unavailable", () => app.attachmentStore.sweep(), HOUR],
    ["Wiki reconciliation failed", () => app.knowledgeController.reconcile(), HOUR],
    ["Wiki hook reconciliation failed", () => app.wikiSourceUpdates.repair(), HOUR],
    ["Environment secret store renewal failed", async () => app.environmentSecrets.renew?.(), HOUR],
    [
      "Usage journal retention cleanup failed",
      () => (app.database ? createUsageJournal(app.database).prune() : Promise.resolve(false)),
      6 * HOUR,
    ],
  ];

  for (const [failure, run, everyMs] of tasks) {
    const tick = () => {
      if (stopping) return;
      const p: Promise<void> = Promise.resolve()
        .then(run)
        .then(
          () => {},
          (cause) => logFailure(failure, cause),
        )
        .finally(() => {
          running.delete(p);
          if (stopping) return;
          const timer = setTimeout(() => {
            timers.delete(timer);
            tick();
          }, everyMs);
          timer.unref();
          timers.add(timer);
        });
      running.add(p);
    };
    tick();
  }

  let closing: Promise<void> | undefined;
  return () => {
    closing ??= (async () => {
      stopping = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      await Promise.all([
        drainNativeOperations(100_000),
        Promise.all([...running]),
        app.workspaceCommands.close(),
        app.workspaceSSHGateway?.close(),
        app.workspaceSubmission.close(),
        app.monitoringWorker.close(),
        app.deliveryController.close(),
        app.buildBrowserController.close?.(),
        app.changeController?.close(),
        app.releaseController.close?.(),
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
