import { closePersistentSubstrateBridges } from "#runtime-kubernetes/substrate-control";
import { drainNativeOperations } from "../../coding/runtime/substrate-config";
import { createUsageJournal } from "../usage/journal";
import type { KabiroApplication } from "./application";
import { logFailure } from "./failure-log";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export function startKabiroLifecycle(app: KabiroApplication) {
  app.observeRecoveredRuntimes();
  if (!app.idleCompute.sweep) app.idleCompute.start();

  let stopping = false;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const running = new Set<Promise<void>>();

  const tasks: ReadonlyArray<readonly [string, () => Promise<unknown>, number]> = [
    ["Delivery observation failed", () => app.deliveryController.sweep(), 5_000],
    [
      "Retained Build admission failed",
      async () => (await app.agentController?.dispatchPending()) ?? false,
      5_000,
    ],
    ["Input observation failed", () => app.monitoringWorker.sweep(), 10_000],
    [
      "Browser cleanup observation is unavailable",
      () => app.buildBrowserController.reconcileCleanup(),
      10_000,
    ],
    [
      "Change branch recovery failed",
      async () => (await app.changeController?.recover()) ?? false,
      10_000,
    ],
    ["Release observation is unavailable", () => app.releaseController.recover(), 15_000],
    [
      "Idle compute reconciliation failed",
      async () => (await app.idleCompute.sweep?.()) ?? false,
      30_000,
    ],
    ["Editor access refresh failed", () => app.developerIDEEdge.sweep(), 30_000],
    ["Review media retention is unavailable", () => app.reviewMedia.sweep(), MINUTE],
    ["Attachment cleanup is unavailable", () => app.attachmentStore.sweep(), MINUTE],
    ["Wiki reconciliation failed", () => app.knowledgeController.reconcile(), 15 * MINUTE],
    ["Wiki hook reconciliation failed", () => app.wikiSourceUpdates.repair(), 15 * MINUTE],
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
