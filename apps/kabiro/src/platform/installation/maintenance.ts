import { and, asc, eq, sql as expression, inArray, isNotNull, isNull, lte, or } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurnInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { agentTurn, change, installationSetting, runtimeAttempt } from "#db/schema";
import { createKeyedQueue } from "../../shared/singleflight";
import { createUsageJournal } from "../usage/api";

export {
  assertInstallationAdmittingIn,
  assertUntrashedChangeTicketIn,
  assertUntrashedTicketIn,
} from "../access/authority";

const INSTALLATION_MAINTENANCE_KEY = "maintenance";
const MAINTENANCE_CACHE_TTL_MS = 2_000;
const maintenanceCache = new WeakMap<Database, { value: boolean; expiresAt: number }>();

const runtimeQueue = createKeyedQueue();

export function withRuntimeSingleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return runtimeQueue.run(key, fn);
}

export async function withTryRuntimeSingleflight<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const release = runtimeQueue.tryAcquire(key);
  if (!release) return { acquired: false };
  try {
    return { acquired: true, value: await fn() };
  } finally {
    release();
  }
}

function tryLockRuntimeWorkspace(workspaceID: string, heldLocks: Map<string, () => void>): boolean {
  const key = `runtime:${workspaceID}`;
  if (heldLocks.has(key)) return true;
  const release = runtimeQueue.tryAcquire(key);
  if (!release) return false;
  heldLocks.set(key, release);
  return true;
}

type Database = ReturnType<typeof createDatabase>;
export type RetainedMaintenanceStop = {
  changeID: string;
  stopID: string;
  attemptID: string;
  workspaceID: string;
  projectID: string;
};

export async function quarantineExpiredProjectTurn(
  database: Database,
  id: string,
): Promise<boolean> {
  // The provider has no recoverable operation identity. Lease loss permits
  // recording uncertainty, never submitting the admitted input again.
  const rows = await database.db
    .update(agentTurn)
    .set({
      state: "uncertain",
      outcomeSummary:
        "The provider outcome was lost after dispatch. Retry requires a new explicit attempt.",
      ownerToken: null,
      ownerExpiresAt: null,
      updatedAt: expression`now()`,
    })
    .where(
      and(
        isNull(agentTurn.changeId),
        eq(agentTurn.id, id),
        inArray(agentTurn.state, ["dispatching", "running"]),
        or(
          isNull(agentTurn.ownerToken),
          lte(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
        ),
      ),
    )
    .returning();
  if (rows[0]) await notifyInvalidation(database.db, agentTurnInvalidationEvents(rows[0]));
  return rows.length === 1;
}

export async function installationInMaintenance(database: Database) {
  const now = Date.now();
  const cached = maintenanceCache.get(database);
  if (cached && now < cached.expiresAt) return cached.value;
  const [state] = await database.db
    .select({ state: installationSetting.state })
    .from(installationSetting)
    .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY));
  if (!state) throw new Error("Installation maintenance state is unavailable");
  const value = state.state === "enabled";
  maintenanceCache.set(database, { value, expiresAt: now + MAINTENANCE_CACHE_TTL_MS });
  return value;
}

export async function beginInstallationMaintenance(
  database: Database,
  observeRetainedStop?: (
    sql: DatabaseTransaction,
    target: RetainedMaintenanceStop,
  ) => Promise<boolean>,
) {
  // Older processes could leave a dispatched Project turn behind after losing
  // its lease. Reconcile only that already-expired Project execution, through
  // the normal recovery boundary. This neither retries inference nor stops a
  // live owner. The fenced admission check below still rejects all active work.
  const expired = await database.db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        isNull(agentTurn.changeId),
        inArray(agentTurn.state, ["dispatching", "running"]),
        or(
          isNull(agentTurn.ownerToken),
          lte(agentTurn.ownerExpiresAt, expression`clock_timestamp()`),
        ),
      ),
    );
  const usage = createUsageJournal(database);
  for (const { id } of expired)
    if (await quarantineExpiredProjectTurn(database, id)) await usage.abandon(`turn:${id}`);
  const singleflightReleases = new Map<string, () => void>();
  try {
    await database.client.begin(async (sql) => {
      const [state] = await drizzleTransaction(sql)
        .update(installationSetting)
        .set({
          state: "enabled",
          payload: expression`jsonb_build_object('enabled', true, 'requestedAt', now())`,
          updatedAt: expression`now()`,
        })
        .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY))
        .returning({ key: installationSetting.key });
      if (!state) throw new Error("Installation maintenance state is unavailable");
      const retained: RetainedMaintenanceStop[] = [];
      if (observeRetainedStop) {
        const candidates: RetainedMaintenanceStop[] = await drizzleTransaction(sql)
          .select({
            changeID: change.id,
            stopID: expression<string>`${change.meta}->>'sessionStopId'`,
            attemptID: runtimeAttempt.id,
            workspaceID: expression<string>`${runtimeAttempt.workspaceId}`,
            projectID: runtimeAttempt.projectId,
          })
          .from(change)
          .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, change.sessionRuntimeAttemptId))
          .where(
            and(
              eq(change.sessionState, "stopped"),
              eq(change.sessionStopPending, true),
              expression`(${change.meta}->>'sessionStopId') IS NOT NULL`,
              inArray(runtimeAttempt.state, ["paused", "ready"]),
              isNotNull(runtimeAttempt.workspaceId),
            ),
          )
          .orderBy(asc(runtimeAttempt.workspaceId), asc(change.id));
        for (const target of candidates) {
          // Native lifecycle owns this same lock. Never wait for it while holding
          // the installation admission fence, or use cached state as native proof.
          if (
            tryLockRuntimeWorkspace(target.workspaceID, singleflightReleases) &&
            (await observeRetainedStop(sql, target))
          )
            retained.push(target);
        }
      }
      const [work] = await sql<{ active: boolean }[]>`
      SELECT
        EXISTS(SELECT 1 FROM kabiro.agent_turn WHERE state IN ('pending','dispatching','running')
          OR (change_id IS NOT NULL AND state='uncertain'))
        OR EXISTS(
          SELECT 1 FROM kabiro.project p,
            jsonb_array_elements(COALESCE(p.knowledge_state->'generations', '[]'::jsonb)) AS gen
          WHERE gen->>'state' IN ('pending','running')
        )
        OR EXISTS(
          SELECT 1 FROM kabiro.project p,
            jsonb_array_elements(COALESCE(p.setup_state->'inspections', '[]'::jsonb)) AS insp
          WHERE insp->>'state' IN ('inspecting','confirming')
        )
        OR EXISTS(SELECT 1 FROM kabiro.change session WHERE session.session_stop_pending
          AND NOT EXISTS(
            SELECT 1 FROM jsonb_to_recordset(${JSON.stringify(retained)}::text::jsonb)
              AS retained("changeID" uuid,"stopID" uuid,"attemptID" uuid)
            WHERE retained."changeID"=session.id AND retained."stopID"=(session.meta->>'sessionStopId')::uuid
              AND retained."attemptID"=session.session_runtime_attempt_id)
          AND NOT EXISTS(
            SELECT 1 FROM kabiro.agent_turn t
            WHERE session.session_state='stopped'
              AND session.runtime_attempt_id=session.session_runtime_attempt_id
              AND NOT COALESCE((session.meta->>'sessionStopDispatched')::boolean, false)
              AND (session.meta->>'sessionNativeSessionConfirmedAt') IS NULL
              AND session.opencode_session_id IS NOT NULL
              AND (session.meta->>'sessionImplementationSessionId') IS DISTINCT FROM session.opencode_session_id
              AND t.id=(session.meta->>'sessionStopTurnId')::uuid
              AND t.change_id=session.id
              AND t.state IN ('stopped','failed')
              AND t.input->>'kind'='change-review'
              AND t.coding_runtime_attempt_id=session.session_runtime_attempt_id
              AND t.coding_session_id=session.opencode_session_id
          ))
        AS active`;
      if (work?.active)
        throw new Error(
          "Finish or explicitly stop active and unresolved work before upgrading. The running installation was not changed.",
        );
    });
  } finally {
    maintenanceCache.delete(database);
    for (const release of singleflightReleases.values()) release();
  }
}

export async function finishInstallationMaintenance(database: Database) {
  try {
    await database.db
      .update(installationSetting)
      .set({
        state: "disabled",
        payload: { enabled: false, requestedAt: null },
        updatedAt: expression`now()`,
      })
      .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY));
  } finally {
    maintenanceCache.delete(database);
  }
}
