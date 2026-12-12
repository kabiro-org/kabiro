import { and, eq, inArray, isNotNull, notInArray } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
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

async function flushDeferredRevocations(database: Database): Promise<boolean> {
  return database.client.begin(async (sql) => {
    const [row] = await sql<{ payload: Record<string, unknown> }[]>`
      SELECT payload FROM kabiro.installation_setting
      WHERE key = 'access_revocation_deferred' AND payload <> '{}'::jsonb FOR UPDATE`;
    if (!row) return false;
    const [updated] = await sql<{ hasRemaining: boolean }[]>`
      WITH counts AS (
        SELECT key::uuid AS user_id, value::bigint AS delta
        FROM jsonb_each_text(${JSON.stringify(row.payload)}::jsonb)
      ),
      bumped AS (
        UPDATE kabiro.account_access a
        SET revocation = jsonb_build_object(
          'state', 'pending',
          'version', COALESCE((a.revocation->>'version')::bigint, 0) + c.delta,
          'processedVersion', COALESCE((a.revocation->>'processedVersion')::bigint, 0),
          'updatedAt', now()::text, 'completedAt', NULL
        )
        FROM (
          SELECT a.user_id, counts.delta FROM kabiro.account_access a
          JOIN counts ON counts.user_id = a.user_id ORDER BY a.user_id FOR NO KEY UPDATE OF a SKIP LOCKED
        ) c
        WHERE a.user_id = c.user_id RETURNING a.user_id
      ),
      rem AS (
        SELECT COALESCE(jsonb_object_agg(c.user_id::text, c.delta), '{}'::jsonb) AS payload
        FROM counts c JOIN kabiro.account_access a ON a.user_id = c.user_id
        WHERE c.user_id NOT IN (SELECT user_id FROM bumped)
      )
      UPDATE kabiro.installation_setting s
      SET state = CASE WHEN rem.payload = '{}'::jsonb THEN 'idle' ELSE 'pending' END,
          payload = rem.payload, updated_at = now()
      FROM rem WHERE s.key = 'access_revocation_deferred'
      RETURNING rem.payload <> '{}'::jsonb AS "hasRemaining"`;
    return Boolean(updated?.hasRemaining);
  });
}

async function processRevocationBatch(
  sql: Database["client"],
  failedUsers: string[],
  failures: unknown[],
  isClosed: () => boolean,
  revoke: (userID: string, disabled: boolean) => Promise<void>,
) {
  const rows = await sql<{ userID: string; version: string; disabled: boolean }[]>`
    SELECT user_id::text AS "userID", revocation->>'version' AS version,
           (disabled_at IS NOT NULL OR directory_disabled_at IS NOT NULL) AS disabled
    FROM kabiro.account_access
    WHERE revocation IS NOT NULL AND revocation->>'state' = 'pending'
      AND COALESCE((revocation->>'processedVersion')::bigint, 0) < COALESCE((revocation->>'version')::bigint, 0)
      AND NOT (user_id = ANY(${failedUsers}::uuid[]))
    ORDER BY COALESCE((revocation->>'updatedAt')::timestamptz, updated_at), user_id
    LIMIT 64`;
  for (const row of rows) {
    if (isClosed()) return false;
    try {
      await revoke(row.userID, row.disabled);
      await sql`
        UPDATE kabiro.account_access
        SET revocation = revocation || jsonb_build_object(
          'state', 'processed', 'processedVersion', to_jsonb(${row.version}::bigint),
          'completedAt', now()::text, 'updatedAt', now()::text
        )
        WHERE user_id = ${row.userID}::uuid AND revocation IS NOT NULL
          AND (revocation->>'version')::bigint = ${row.version}::bigint
          AND COALESCE((revocation->>'processedVersion')::bigint, 0) < ${row.version}::bigint`;
    } catch (cause) {
      failedUsers.push(row.userID);
      failures.push(cause);
    }
  }
  return rows.length === 64;
}

// SQL commits revocation intent and NOTIFY together; startup and periodic drain repair missed notifications.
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

  function scheduleDeferredRetry() {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      wake();
    }, 75);
    retryTimer.unref();
  }

  async function drain() {
    if (closed) return;
    if (running) {
      wakeAgain = true;
      return running;
    }
    running = (async () => {
      const failedUsers: string[] = [];
      const failures: unknown[] = [];
      do {
        wakeAgain = false;
        const hasDeferred = await flushDeferredRevocations(database);
        if (hasDeferred) scheduleDeferredRetry();
        if (
          await processRevocationBatch(database.client, failedUsers, failures, () => closed, revoke)
        )
          wakeAgain = true;
      } while (wakeAgain && !closed);
      if (failures.length) throw failures[0];
    })().finally(() => {
      running = undefined;
    });
    return running;
  }

  const wake = () => void drain().catch(reportFailure("Access revocation remains pending"));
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
          notInArray(runtimeAttempt.state, ["stopped", "failed"]),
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
