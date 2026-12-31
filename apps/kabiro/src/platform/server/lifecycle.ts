import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { authSession, authVerification, inboxItem } from "#db/schema";
import { settleStaleConversations } from "../../agents/conversations/api";
import { drainNativeOperations } from "../../coding/runtime/substrate-config";
import { closePersistentSubstrateBridges } from "../../coding/runtime/substrate-control";
import { createTaskSupervisor } from "../../shared/supervisor";
import { pruneUsageOperations } from "../usage/journal";
import type { KabiroApplication } from "./application";
import { reportFailure } from "./failure-log";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

async function pruneExpiredAuthRows(app: KabiroApplication) {
  if (typeof app.database?.db?.select !== "function") return;
  const expiredSessions = app.database.db
    .select({ id: authSession.id })
    .from(authSession)
    .where(lt(authSession.expiresAt, sql`now()`))
    .limit(5000);
  await app.database.db.delete(authSession).where(inArray(authSession.id, expiredSessions));
  const expiredVerifications = app.database.db
    .select({ id: authVerification.id })
    .from(authVerification)
    .where(lt(authVerification.expiresAt, sql`now()`))
    .limit(5000);
  await app.database.db
    .delete(authVerification)
    .where(inArray(authVerification.id, expiredVerifications));
}

async function pruneStaleInboxItems(app: KabiroApplication) {
  if (typeof app.database?.db?.select !== "function") return;
  const stale = app.database.db
    .select({ id: inboxItem.id })
    .from(inboxItem)
    .where(
      and(
        eq(inboxItem.needsAction, false),
        lt(inboxItem.updatedAt, sql`now() - interval '90 days'`),
      ),
    )
    .limit(5000);
  await app.database.db.delete(inboxItem).where(inArray(inboxItem.id, stale));
}

export function startKabiroLifecycle(app: KabiroApplication) {
  app.observeRecoveredRuntimes();

  const timers = new Set<ReturnType<typeof setTimeout>>();
  const tasks = createTaskSupervisor();

  const track = (failure: string, run: () => Promise<unknown>, onDone?: () => void) => {
    void tasks.spawn(run).catch(reportFailure(failure)).finally(onDone);
  };

  const startup: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
    ["Read invalidation hub failed to start", () => app.readInvalidationHub.start()],
    ["Delivery startup recovery failed", () => app.services.delivery.sweep()],
    ["Release startup recovery failed", () => app.services.releases.recover()],
  ];
  for (const [failure, run] of startup) track(failure, run);

  const periodic: ReadonlyArray<readonly [string, () => Promise<unknown>, number]> = [
    ["Review media retention is unavailable", () => app.reviewMedia.sweep(), HOUR],
    ["Attachment cleanup is unavailable", () => app.services.attachments.sweep(), HOUR],
    ["Repository hook reconciliation failed", () => app.wikiSourceUpdates.repair(), HOUR],
    ["Environment secret store renewal failed", async () => app.environmentSecrets.renew?.(), HOUR],
    ["Usage journal retention cleanup failed", () => pruneUsageOperations(app.database), 6 * HOUR],
    ["Expired auth cleanup failed", () => pruneExpiredAuthRows(app), 6 * HOUR],
    ["Inbox retention cleanup failed", () => pruneStaleInboxItems(app), 6 * HOUR],
    [
      "Stale conversation auto-settle failed",
      () => settleStaleConversations(app.database),
      6 * HOUR,
    ],
  ];
  for (const [failure, run, everyMs] of periodic) {
    const tick = () => {
      if (tasks.isClosed()) return;
      track(failure, run, () => {
        if (tasks.isClosed()) return;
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
      const tasksClose = tasks.close();
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      const runtimeClose = app.runtimeHub.closeAll();
      const invalidationClose = app.readInvalidationHub.close();
      await Promise.all([
        runtimeClose,
        invalidationClose,
        app.services.epicRun.close(),
        app.services.setup.controller.close(),
        app.wikiSourceUpdates.close(),
        app.services.sshGateway.close(),
        app.services.pushNotifications.close(),
        app.idleCompute.close(),
        app.agentController.shutdown(),
        app.services.conversations.shutdown(),
        app.services.workspaces.personalCoding.shutdown(),
        tasksClose,
      ]);
      await app.buildBrowserController.close();
      await Promise.all([
        app.workspaceSubmission.close(),
        app.services.delivery.close(),
        app.services.releases.close(),
        app.services.workspaces.sources.close(),
        app.openCodeSessions.shutdown(),
      ]);
      await drainNativeOperations(100_000);
      await closePersistentSubstrateBridges();
    })();
    return closing;
  };
}
