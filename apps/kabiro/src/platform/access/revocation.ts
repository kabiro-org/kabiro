import { and, eq, inArray, isNotNull, notInArray } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  agentTurn,
  change,
  developmentWorkspace,
  projectMembership,
  runtimeAttempt,
} from "#db/schema";
import { reportFailure } from "../server/failure-log";

type Database = ReturnType<typeof createDatabase>;

async function markAccessRevocationsPending(
  sql: Database["client"] | DatabaseTransaction,
  userIds?: readonly string[],
): Promise<void> {
  const filter = userIds ? sql`WHERE user_id = ANY(${userIds}::uuid[])` : sql``;
  await sql`
    WITH locked AS (
      SELECT user_id
      FROM kabiro.account_access
      ${filter}
      ORDER BY user_id
      FOR NO KEY UPDATE
    )
    UPDATE kabiro.account_access a
    SET revocation = jsonb_build_object(
      'state', 'pending',
      'version', COALESCE((a.revocation->>'version')::bigint, 0) + 1,
      'processedVersion', COALESCE((a.revocation->>'processedVersion')::bigint, 0),
      'updatedAt', now()::text
    )
    FROM locked
    WHERE a.user_id = locked.user_id`;
}

/**
 * Atomically marks the target `account_access` rows for access revocation/reconciliation
 * inside the caller's transaction. Locks rows in ascending `user_id` order to prevent deadlocks.
 */
export async function enqueueAccessRevocationIn(
  tx: DatabaseTransaction,
  userIds: readonly string[],
  _notifyId?: string,
): Promise<void> {
  const sorted = [...new Set(userIds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.length === 0) return;
  await markAccessRevocationsPending(tx, sorted);
}

export async function enqueueAllAccessRevocations(
  sql: Database["client"] | DatabaseTransaction,
): Promise<void> {
  await markAccessRevocationsPending(sql);
}

/**
 * Commits access reconciliation for a newly created Project: synchronously marks the
 * creator and any unlocked System Managers inside the transaction, returning any
 * concurrently locked System Manager IDs for non-blocking post-commit enqueue.
 */
export async function enqueueProjectAccessIn(
  tx: DatabaseTransaction,
  projectId: string,
  creatorId: string,
): Promise<string[]> {
  await enqueueAccessRevocationIn(tx, [creatorId], projectId);
  const admins = await tx<{ userId: string }[]>`
    SELECT user_id::text AS "userId"
    FROM kabiro.account_access
    WHERE administrator_since IS NOT NULL AND user_id <> ${creatorId}::uuid
    ORDER BY user_id`;
  if (admins.length === 0) return [];
  const adminIds = admins.map((row) => row.userId);
  const bumped = await tx<{ userId: string }[]>`
    WITH locked AS (
      SELECT user_id
      FROM kabiro.account_access
      WHERE user_id = ANY(${adminIds}::uuid[])
      ORDER BY user_id
      FOR NO KEY UPDATE SKIP LOCKED
    )
    UPDATE kabiro.account_access a
    SET revocation = jsonb_build_object(
      'state', 'pending',
      'version', COALESCE((a.revocation->>'version')::bigint, 0) + 1,
      'processedVersion', COALESCE((a.revocation->>'processedVersion')::bigint, 0),
      'updatedAt', now()::text
    )
    FROM locked
    WHERE a.user_id = locked.user_id
    RETURNING a.user_id::text AS "userId"`;
  const bumpedSet = new Set(bumped.map((row) => row.userId));
  return adminIds.filter((id) => !bumpedSet.has(id));
}

async function processRevocationBatch(
  sql: Database["client"],
  failedUsers: Map<string, bigint>,
  failures: Map<string, unknown>,
  isClosed: () => boolean,
  revoke: (userID: string, disabled: boolean) => Promise<void>,
) {
  const failedIds = [...failedUsers.keys()];
  const failedVersions = [...failedUsers.values()].map(String);
  const rows = await sql<{ userID: string; version: string; disabled: boolean }[]>`
    SELECT user_id::text AS "userID", revocation->>'version' AS version,
           (disabled_at IS NOT NULL OR directory_disabled_at IS NOT NULL) AS disabled
    FROM kabiro.account_access
    WHERE revocation IS NOT NULL AND revocation->>'state' = 'pending'
      AND COALESCE((revocation->>'processedVersion')::bigint, 0) < COALESCE((revocation->>'version')::bigint, 0)
      AND NOT EXISTS (
        SELECT 1
        FROM unnest(${failedIds}::uuid[], ${failedVersions}::bigint[]) AS f(user_id, version)
        WHERE f.user_id = kabiro.account_access.user_id
          AND f.version = (kabiro.account_access.revocation->>'version')::bigint
      )
    ORDER BY COALESCE((revocation->>'updatedAt')::timestamptz, updated_at), user_id
    LIMIT 64`;
  for (const row of rows) {
    if (isClosed()) return { processed: rows.length, hasMore: false };
    try {
      await revoke(row.userID, row.disabled);
      await sql`
        UPDATE kabiro.account_access
        SET revocation = revocation || jsonb_build_object(
          'state', 'processed', 'processedVersion', to_jsonb(${row.version}::bigint),
          'updatedAt', now()::text
        )
        WHERE user_id = ${row.userID}::uuid AND revocation IS NOT NULL
          AND (revocation->>'version')::bigint = ${row.version}::bigint
          AND COALESCE((revocation->>'processedVersion')::bigint, 0) < ${row.version}::bigint`;
      failedUsers.delete(row.userID);
      failures.delete(row.userID);
    } catch (cause) {
      failedUsers.set(row.userID, BigInt(row.version));
      failures.set(row.userID, cause);
    }
  }
  return { processed: rows.length, hasMore: rows.length === 64 };
}

// Write paths commit revocation intent and trigger best-effort post-commit drain;
// startup and lifecycle's 30s background lane repair any pending or failed revocations.
export function createAccessRevocation(
  database: Database,
  revoke: (userID: string, disabled: boolean) => Promise<void>,
) {
  type DrainOutcome = { foundWork: boolean; failures: Map<string, unknown> };
  let running: Promise<DrainOutcome> | undefined;
  let wakeAgain = false;
  let closed = false;

  function drainInternal(): Promise<DrainOutcome> {
    if (running) {
      wakeAgain = true;
      return running;
    }
    running = (async (): Promise<DrainOutcome> => {
      const failedUsers = new Map<string, bigint>();
      const failures = new Map<string, unknown>();
      let foundWork = false;
      try {
        do {
          wakeAgain = false;
          const batch = await processRevocationBatch(
            database.client,
            failedUsers,
            failures,
            () => closed,
            revoke,
          );
          if (batch.processed > 0) foundWork = true;
          if (batch.hasMore) wakeAgain = true;
        } while (wakeAgain && !closed);
        return { foundWork, failures };
      } finally {
        running = undefined;
      }
    })();
    return running;
  }

  async function drain(): Promise<boolean> {
    if (closed) return false;
    const outcome = await drainInternal();
    const firstFailure = outcome.failures.values().next();
    if (!firstFailure.done) throw firstFailure.value;
    return outcome.foundWork;
  }

  async function drainUser(userID: string): Promise<boolean> {
    if (closed) return false;
    const outcome = await drainInternal();
    const userFailure = outcome.failures.get(userID);
    for (const [failedId, cause] of outcome.failures) {
      if (failedId !== userID) reportFailure("Access revocation remains pending")(cause);
    }
    if (userFailure !== undefined) throw userFailure;
    return outcome.foundWork;
  }

  const wake = () => void drain().catch(reportFailure("Access revocation remains pending"));
  return {
    drain,
    drainUser,
    wake,
    async start() {
      await drain().catch(reportFailure("Access revocation remains pending"));
    },
    async close() {
      closed = true;
      await running?.catch(() => {});
    },
  };
}

async function stopRevokedUserWork(
  db: ReturnType<typeof drizzleTransaction>,
  userID: string,
  disabled: boolean,
  stopRuntime: (attemptID: string) => Promise<unknown>,
  stopAgent: (changeID: string) => Promise<unknown>,
) {
  const memberships = disabled
    ? []
    : await db
        .select({ projectId: projectMembership.projectId, role: projectMembership.role })
        .from(projectMembership)
        .where(eq(projectMembership.userId, userID));
  const memberProjects = new Set(memberships.map((m) => m.projectId));
  const devProjects = new Set(
    memberships.filter((m) => m.role === "developer").map((m) => m.projectId),
  );
  const [humanWork, personalWork, changes] = await Promise.all([
    db
      .select({ attemptID: change.runtimeAttemptId, projectId: change.projectId })
      .from(change)
      .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.runtimeAttemptId))
      .where(and(eq(runtimeAttempt.createdBy, userID), isNotNull(change.runtimeAttemptId))),
    db
      .select({ attemptID: runtimeAttempt.id, projectId: developmentWorkspace.projectId })
      .from(runtimeAttempt)
      .innerJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
      .where(
        and(
          eq(developmentWorkspace.kind, "personal"),
          eq(developmentWorkspace.ownerUserId, userID),
          notInArray(runtimeAttempt.state, ["provisioning", "stopped", "failed"]),
        ),
      ),
    db
      .selectDistinct({ id: change.id, projectId: change.projectId })
      .from(agentTurn)
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .where(
        and(
          eq(agentTurn.createdBy, userID),
          inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
        ),
      ),
  ]);
  for (const work of [...humanWork, ...personalWork])
    if (work.attemptID && (disabled || !devProjects.has(work.projectId)))
      await stopRuntime(work.attemptID);
  for (const item of changes)
    if (disabled || !memberProjects.has(item.projectId)) await stopAgent(item.id);
}

export function createAccountRevocation(options: {
  database: Database;
  sweepRuntime: () => Promise<unknown>;
  reconcileEditor: (userID: string) => Promise<unknown>;
  reconcileSources: (userID: string) => Promise<unknown>;
  revokeRealtime?: (userID: string) => void | Promise<void>;
  stopRuntime: (attemptID: string) => Promise<unknown>;
  stopAgent: (changeID: string) => Promise<unknown>;
  reconcileForge: (userID: string) => Promise<unknown>;
}) {
  return async (userID: string, disabled: boolean) => {
    await options.sweepRuntime();
    await options.reconcileEditor(userID);
    await options.reconcileSources(userID);
    await options.revokeRealtime?.(userID);
    const db = drizzleTransaction(options.database.client);
    const [admin] = disabled
      ? []
      : await db
          .select({ userID: accountAccess.userId })
          .from(accountAccess)
          .where(
            and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)),
          );
    if (disabled || !admin)
      await stopRevokedUserWork(db, userID, disabled, options.stopRuntime, options.stopAgent);
    await options.reconcileForge(userID);
  };
}
