import {
  and,
  asc,
  eq,
  sql as expression,
  inArray,
  isNotNull,
  notExists,
  notInArray,
} from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  agentTurn,
  change,
  developmentWorkspace,
  installationSetting,
  projectMembership,
  runtimeAttempt,
} from "#db/schema";
import { reportFailure } from "../server/failure-log";

const DEFERRED_REVOCATION_KEY = "access_revocation_deferred";

type Database = ReturnType<typeof createDatabase>;
type TransactionDB = ReturnType<typeof drizzleTransaction>;
type Revocation = { userID: string; version: string; disabled: boolean };

async function flushDeferredRevocations(database: Database) {
  const [deferred] = await database.db
    .select({ payload: installationSetting.payload })
    .from(installationSetting)
    .where(eq(installationSetting.key, DEFERRED_REVOCATION_KEY));
  if (!deferred || !Object.keys(deferred.payload).length) return false;
  return database.client.begin(async (sql) => {
    const [row] = await sql<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM kabiro.installation_setting
      WHERE key = ${DEFERRED_REVOCATION_KEY}
      FOR UPDATE`;
    const entries = Object.entries(row?.payload ?? {}).filter(
      ([, count]) => typeof count === "number" || typeof count === "string",
    );
    if (!entries.length) return false;
    const ids = entries.map(([id]) => id);
    const flushed = await sql<{ user_id: string }[]>`
      WITH counts AS (
        SELECT key::uuid AS user_id, value::bigint AS delta
        FROM jsonb_each_text(${JSON.stringify(Object.fromEntries(entries))}::jsonb)
      ),
      locked AS (
        SELECT a.user_id, counts.delta
        FROM kabiro.account_access a
        JOIN counts ON counts.user_id = a.user_id
        WHERE a.user_id = ANY(${ids}::uuid[])
        ORDER BY a.user_id
        FOR NO KEY UPDATE OF a SKIP LOCKED
      )
      UPDATE kabiro.account_access a
      SET revocation = jsonb_build_object(
        'state', 'pending',
        'version', COALESCE((a.revocation->>'version')::bigint, 0) + locked.delta,
        'processedVersion', COALESCE((a.revocation->>'processedVersion')::bigint, 0),
        'updatedAt', now()::text,
        'completedAt', NULL
      )
      FROM locked
      WHERE a.user_id = locked.user_id
      RETURNING a.user_id`;
    const existing = await sql<{ user_id: string }[]>`
      SELECT user_id FROM kabiro.account_access WHERE user_id = ANY(${ids}::uuid[])`;
    const existingSet = new Set(existing.map((item) => item.user_id));
    const flushedSet = new Set(flushed.map((item) => item.user_id));
    const remaining: Record<string, unknown> = {};
    for (const [id, count] of entries) {
      if (existingSet.has(id) && !flushedSet.has(id)) remaining[id] = count;
    }
    const hasRemaining = Object.keys(remaining).length > 0;
    await sql`
      UPDATE kabiro.installation_setting
      SET state = ${hasRemaining ? "pending" : "idle"},
          payload = ${JSON.stringify(remaining)}::jsonb,
          updated_at = now()
      WHERE key = ${DEFERRED_REVOCATION_KEY}`;
    return hasRemaining;
  });
}

function loadPendingRevocations(db: TransactionDB, attempted: string[]) {
  return db
    .select({
      userID: accountAccess.userId,
      // Keep the native bigint exact across the external acknowledgement boundary.
      version: expression<string>`${accountAccess.revocation}->>'version'`,
      disabled: expression<boolean>`${accountAccess.disabledAt} IS NOT NULL OR ${accountAccess.directoryDisabledAt} IS NOT NULL`,
    })
    .from(accountAccess)
    .where(
      and(
        isNotNull(accountAccess.revocation),
        expression`${accountAccess.revocation}->>'state' = 'pending'`,
        expression`COALESCE((${accountAccess.revocation}->>'processedVersion')::bigint, 0) < COALESCE((${accountAccess.revocation}->>'version')::bigint, 0)`,
        attempted.length ? notInArray(accountAccess.userId, attempted) : undefined,
      ),
    )
    .orderBy(
      asc(
        expression`COALESCE((${accountAccess.revocation}->>'updatedAt')::timestamptz, ${accountAccess.updatedAt})`,
      ),
      asc(accountAccess.userId),
    )
    .limit(64);
}

async function processRevocationRow(
  db: TransactionDB,
  row: Revocation,
  revoke: (userID: string, disabled: boolean) => Promise<void>,
) {
  await revoke(row.userID, row.disabled);
  // Recheck the version after external work. A newer revocation stays pending.
  const version = expression`${row.version}::bigint`;
  await db
    .update(accountAccess)
    .set({
      revocation: expression`${accountAccess.revocation} || jsonb_build_object(
        'state', 'processed',
        'processedVersion', to_jsonb(${version}),
        'completedAt', now()::text,
        'updatedAt', now()::text
      )`,
    })
    .where(
      and(
        eq(accountAccess.userId, row.userID),
        isNotNull(accountAccess.revocation),
        expression`(${accountAccess.revocation}->>'version')::bigint = ${version}`,
        expression`COALESCE((${accountAccess.revocation}->>'processedVersion')::bigint, 0) < ${version}`,
      ),
    );
}

// SQL commits intent and NOTIFY together. Startup/fallback reads repair a lost notification.
export function createAccessRevocation(
  database: Database,
  revoke: (userID: string, disabled: boolean) => Promise<void>,
) {
  let running: Promise<void> | undefined;
  let wakeAgain = false;
  let closed = false;
  let listener: Awaited<ReturnType<Database["client"]["listen"]>> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  async function drainBatch(failedUsers: string[], failures: unknown[]) {
    const deferredRemaining = await flushDeferredRevocations(database);
    if (deferredRemaining && !closed && !retryTimer) {
      retryTimer = setTimeout(() => {
        retryTimer = undefined;
        wake();
      }, 75);
      retryTimer.unref?.();
    }
    const db = drizzleTransaction(database.client);
    const rows: Revocation[] = await loadPendingRevocations(db, failedUsers);
    for (const row of rows) {
      if (closed) return false;
      try {
        await processRevocationRow(db, row, revoke);
      } catch (cause) {
        failedUsers.push(row.userID);
        failures.push(cause);
      }
    }
    return rows.length === 64;
  }
  async function drain() {
    if (closed) return;
    if (running) {
      wakeAgain = true;
      return running;
    }
    running = (async () => {
      const failures: unknown[] = [];
      const failedUsers: string[] = [];
      do {
        wakeAgain = false;
        if (await drainBatch(failedUsers, failures)) wakeAgain = true;
      } while (wakeAgain && !closed);
      if (failures.length) throw failures[0];
    })().finally(() => {
      running = undefined;
    });
    return running;
  }
  function wake() {
    void drain().catch(reportFailure("Access revocation remains pending"));
  }
  return {
    drain,
    async start() {
      listener = await database.client.listen("kabiro_access_revoked", wake);
      timer = setInterval(wake, 30_000);
      timer.unref();
      await drain().catch(reportFailure("Access revocation remains pending"));
    },
    async close() {
      closed = true;
      if (timer) clearInterval(timer);
      if (retryTimer) clearTimeout(retryTimer);
      await listener?.unlisten();
      await running?.catch(() => {});
    },
  };
}

export function createAccountRevocation(options: {
  database: ReturnType<typeof createDatabase>;
  sweepRuntime: () => Promise<void>;
  reconcileEditor: (userID: string) => Promise<void>;
  reconcileSources: (userID: string) => Promise<void>;
  revokeRealtime?: (userID: string) => void | Promise<void>;
  stopRuntime: (attemptID: string) => Promise<unknown>;
  stopAgent: (changeID: string) => Promise<unknown>;
  reconcileForge: (userID: string) => Promise<unknown>;
}) {
  return async (userID: string, disabled: boolean) => {
    await options.sweepRuntime();
    // Forge reconciliation may remain pending and be retried. Only lost
    // authority invalidates newly opened editing access on those retries.
    await options.reconcileEditor(userID);
    await options.reconcileSources(userID);
    await options.revokeRealtime?.(userID);
    const db = drizzleTransaction(options.database.client);
    const administratorAccess = db
      .select({ userID: accountAccess.userId })
      .from(accountAccess)
      .where(and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)));
    const humanWork = await db
      .select({ attemptID: change.runtimeAttemptId })
      .from(change)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.runtimeAttemptId))
      .where(
        and(
          eq(runtimeAttempt.createdBy, userID),
          isNotNull(change.runtimeAttemptId),
          disabled
            ? undefined
            : and(
                notExists(administratorAccess),
                notExists(
                  db
                    .select({ userID: projectMembership.userId })
                    .from(projectMembership)
                    .where(
                      and(
                        eq(projectMembership.projectId, change.projectId),
                        eq(projectMembership.userId, userID),
                        eq(projectMembership.role, "developer"),
                      ),
                    ),
                ),
              ),
        ),
      );
    for (const work of humanWork) if (work.attemptID) await options.stopRuntime(work.attemptID);
    const personalWork = await db
      .select({ attemptID: runtimeAttempt.id })
      .from(runtimeAttempt)
      .innerJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
      .where(
        and(
          eq(developmentWorkspace.kind, "personal"),
          eq(developmentWorkspace.ownerUserId, userID),
          notInArray(runtimeAttempt.state, ["stopped", "failed"]),
          disabled
            ? undefined
            : and(
                notExists(administratorAccess),
                notExists(
                  db
                    .select({ userID: projectMembership.userId })
                    .from(projectMembership)
                    .where(
                      and(
                        eq(projectMembership.projectId, developmentWorkspace.projectId),
                        eq(projectMembership.userId, userID),
                        eq(projectMembership.role, "developer"),
                      ),
                    ),
                ),
              ),
        ),
      );
    for (const work of personalWork) await options.stopRuntime(work.attemptID);
    const changes = await db
      .selectDistinct({ id: change.id })
      .from(agentTurn)
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .where(
        and(
          eq(agentTurn.createdBy, userID),
          inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
          disabled
            ? undefined
            : and(
                notExists(administratorAccess),
                notExists(
                  db
                    .select({ userID: projectMembership.userId })
                    .from(projectMembership)
                    .where(
                      and(
                        eq(projectMembership.projectId, change.projectId),
                        eq(projectMembership.userId, userID),
                      ),
                    ),
                ),
              ),
        ),
      );
    for (const change of changes) await options.stopAgent(change.id);
    await options.reconcileForge(userID);
  };
}
