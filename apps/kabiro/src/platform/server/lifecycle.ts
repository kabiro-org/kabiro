import { drainNativeOperations } from "../../coding/runtime/substrate-config";
import { closePersistentSubstrateBridges } from "../../coding/runtime/substrate-control";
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

  const track = (failure: string, run: () => Promise<unknown>, onDone?: () => void) => {
    const p: Promise<void> = Promise.resolve()
      .then(run)
      .then(
        () => {},
        (cause) => logFailure(failure, cause),
      )
      .finally(() => {
        running.delete(p);
        onDone?.();
      });
    running.add(p);
  };

  const startup: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
    ["Delivery startup recovery failed", () => app.services.delivery.sweep()],
    ["Input startup recovery failed", () => app.monitoringWorker.sweep()],
    ["Release startup recovery failed", () => app.services.releases.recover()],
  ];
  for (const [failure, run] of startup) track(failure, run);

  const periodic: ReadonlyArray<readonly [string, () => Promise<unknown>, number]> = [
    ["Review media retention is unavailable", () => app.reviewMedia.sweep(), HOUR],
    ["Attachment cleanup is unavailable", () => app.services.attachments.sweep(), HOUR],
    ["Wiki reconciliation failed", () => app.services.knowledge.reconcile(), HOUR],
    ["Wiki hook reconciliation failed", () => app.wikiSourceUpdates.repair(), HOUR],
    ["Environment secret store renewal failed", async () => app.environmentSecrets.renew?.(), HOUR],
    [
      "Usage journal retention cleanup failed",
      () => createUsageJournal(app.database).prune(),
      6 * HOUR,
    ],
  ];
  for (const [failure, run, everyMs] of periodic) {
    const tick = () => {
      if (stopping) return;
      track(failure, run, () => {
        if (stopping) return;
        const timer = setTimeout(() => {
          timers.delete(timer);
          tick();
        }, everyMs);
        timer.unref();
        timers.add(timer);
      });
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
        app.services.sshGateway.close(),
        app.workspaceSubmission.close(),
        app.monitoringWorker.close(),
        app.services.delivery.close(),
        app.buildBrowserController.close(),
        app.services.releases.close(),
        app.services.conversations.shutdown(),
        app.services.knowledge.close(),
      ]);
      await Promise.all([
        app.idleCompute.close(),
        app.readInvalidationHub.close(),
        app.services.workspaces.sources.close(),
        app.services.workspaces.personalCoding.shutdown(),
        app.agentController.shutdown(),
        app.openCodeEvents.shutdown(),
      ]);
      closePersistentSubstrateBridges();
    })();
    return closing;
  };
}
