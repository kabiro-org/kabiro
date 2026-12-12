import { and, asc, eq, sql as expression, inArray, isNotNull, isNull, lte, or } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurnInvalidationEvents,
  changeInvalidationEvents,
  notifyInvalidation,
} from "#db/invalidation";
import { agentTurn, change, installationSetting, runtimeAttempt } from "#db/schema";
import { createKeyedQueue } from "../../shared/singleflight";
import { createUsageJournal } from "../usage/api";

export {
  assertInstallationAdmittingIn,
  assertUntrashedChangeTicketIn,
  assertUntrashedTicketIn,
} from "../access/authority";

const INSTALLATION_MAINTENANCE_KEY = "maintenance";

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

// Confirm undispatched review stops whose dedicated review Session was never
// natively confirmed, so neither normal Stop nor maintenance gets stuck on
// unsubmitted review startup failures.
export async function confirmUndispatchedReviewStopsIn(
  sql: DatabaseTransaction,
  target?: { changeID: string; stopID: string },
  heldLocks?: Map<string, () => void>,
) {
  const db = drizzleTransaction(sql);
  const candidates = await db
    .select({
      changeID: change.id,
      stopID: expression<string>`${change.meta}->>'sessionStopId'`,
      workspaceID: expression<string>`${runtimeAttempt.workspaceId}`,
    })
    .from(change)
    .innerJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.id, change.sessionRuntimeAttemptId),
        eq(change.runtimeAttemptId, change.sessionRuntimeAttemptId),
        isNotNull(runtimeAttempt.workspaceId),
      ),
    )
    .innerJoin(
      agentTurn,
      eq(agentTurn.id, expression`(${change.meta}->>'sessionStopTurnId')::uuid`),
    )
    .where(
      and(
        eq(change.sessionState, "stopped"),
        eq(change.sessionStopPending, true),
        expression`(${change.meta}->>'sessionStopId') IS NOT NULL`,
        expression`(${change.meta}->>'sessionNativeSessionConfirmedAt') IS NULL`,
        inArray(agentTurn.state, ["stopped", "failed"]),
        expression`${agentTurn.input}->>'kind' = 'change-review'`,
        target ? eq(change.id, target.changeID) : undefined,
        target
          ? expression`(${change.meta}->>'sessionStopId')::uuid = ${target.stopID}::uuid`
          : undefined,
      ),
    )
    .orderBy(asc(runtimeAttempt.workspaceId), asc(change.id));
  const localLocks = heldLocks ?? new Map<string, () => void>();
  let count = 0;
  try {
    for (const candidate of candidates) {
      if (!tryLockRuntimeWorkspace(candidate.workspaceID, localLocks)) continue;
      const confirmed = await sql<{ changeID: string; projectID: string; ticketID: string }[]>`
        UPDATE kabiro.change c
        SET session_stop_pending = false,
            meta = c.meta || jsonb_build_object('sessionStopDispatched', false, 'sessionLastError', NULL::text),
            session_updated_at = now()
        FROM kabiro.agent_turn t
        WHERE c.id = ${candidate.changeID}
          AND c.runtime_attempt_id = c.session_runtime_attempt_id
          AND c.session_state = 'stopped'
          AND c.session_stop_pending
          AND NOT COALESCE((c.meta->>'sessionStopDispatched')::boolean, false)
          AND (c.meta->>'sessionStopId')::uuid = ${candidate.stopID}::uuid
          AND (c.meta->>'sessionNativeSessionConfirmedAt') IS NULL
          AND c.opencode_session_id IS NOT NULL
          AND (c.meta->>'sessionImplementationSessionId') IS DISTINCT FROM c.opencode_session_id
          AND t.id = (c.meta->>'sessionStopTurnId')::uuid
          AND t.change_id = c.id
          AND t.state IN ('stopped', 'failed')
          AND t.input->>'kind' = 'change-review'
          AND t.coding_runtime_attempt_id = c.session_runtime_attempt_id
          AND t.coding_session_id = c.opencode_session_id
          AND NOT EXISTS (
            SELECT 1 FROM kabiro.agent_turn other
            WHERE other.change_id = c.id
              AND other.id <> t.id
              AND other.state IN ('pending', 'dispatching', 'running', 'uncertain')
          )
        RETURNING c.id AS "changeID", c.project_id AS "projectID", c.ticket_id AS "ticketID"`;
      if (confirmed[0]) {
        await notifyInvalidation(
          sql,
          changeInvalidationEvents({
            projectId: confirmed[0].projectID,
            changeId: confirmed[0].changeID,
            ticketId: confirmed[0].ticketID,
          }),
        );
      }
      count += confirmed.length;
    }
  } finally {
    if (!heldLocks) {
      for (const release of localLocks.values()) release();
    }
  }
  return count;
}

export async function installationInMaintenance(database: Database) {
  const [state] = await database.db
    .select({ state: installationSetting.state })
    .from(installationSetting)
    .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY));
  if (!state) throw new Error("Installation maintenance state is unavailable");
  return state.state === "enabled";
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
          payload: expression`jsonb_build_object('singleton', true, 'enabled', true, 'requestedAt', now())`,
          updatedAt: expression`now()`,
        })
        .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY))
        .returning({ key: installationSetting.key });
      if (!state) throw new Error("Installation maintenance state is unavailable");
      // Only the same pure, fenced no-input proof used by normal Stop. Never
      // interrupt native work or equate an unknown Session with an empty one.
      // A later rejection rolls this publication back with the admission fence.
      await confirmUndispatchedReviewStopsIn(sql, undefined, singleflightReleases);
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
              AND retained."attemptID"=session.session_runtime_attempt_id))
        AS active`;
      if (work?.active)
        throw new Error(
          "Finish or explicitly stop active and unresolved work before upgrading. The running installation was not changed.",
        );
    });
  } finally {
    for (const release of singleflightReleases.values()) release();
  }
}

export async function finishInstallationMaintenance(database: Database) {
  await database.db
    .update(installationSetting)
    .set({
      state: "disabled",
      payload: { singleton: true, enabled: false, requestedAt: null },
      updatedAt: expression`now()`,
    })
    .where(eq(installationSetting.key, INSTALLATION_MAINTENANCE_KEY));
}
