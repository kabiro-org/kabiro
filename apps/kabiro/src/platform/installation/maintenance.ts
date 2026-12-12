import { and, asc, eq, sql as expression, inArray, isNotNull, isNull, lte, or } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, change, installationSetting, runtimeAttempt } from "#db/schema";
import { createUsageJournal } from "../usage/api";

export {
  assertInstallationAdmittingIn,
  assertUntrashedChangeTicketIn,
  assertUntrashedTicketIn,
} from "../access/authority";

const INSTALLATION_MAINTENANCE_KEY = "maintenance";

const runtimeLocks = new Map<string, Promise<void>>();

export async function withRuntimeSingleflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = runtimeLocks.get(key) ?? Promise.resolve();
  let release = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  runtimeLocks.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (runtimeLocks.get(key) === tail) runtimeLocks.delete(key);
  }
}

function tryAcquireRuntimeSingleflight(key: string): (() => void) | null {
  if (runtimeLocks.has(key)) return null;
  let release = () => {};
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  runtimeLocks.set(key, current);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    if (runtimeLocks.get(key) === current) runtimeLocks.delete(key);
  };
}

export async function withTryRuntimeSingleflight<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const release = tryAcquireRuntimeSingleflight(key);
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
  const release = tryAcquireRuntimeSingleflight(key);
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
    .returning({ id: agentTurn.id });
  return rows.length === 1;
}

// A review has its own deterministic native Session. Until native confirmation
// is durable, Kabiro cannot submit its input. A captured stopped/failed Turn fences
// late confirmation and forwarding. Retained implementation history is not
// confirmation of this different Session, nor proof that compute is stopped.
// Keep this proof pure so controlled maintenance can use the same transaction.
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
        expression`${agentTurn.input}->>'kind'='change-review'`,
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
      // Native metadata-worker admission uses this same Workspace lock. Never
      // wait on it while holding maintenance's admission fence, or use the
      // pre-lock snapshot to decide whether an outstanding worker exists.
      if (!tryLockRuntimeWorkspace(candidate.workspaceID, localLocks)) continue;
      const confirmed = await sql<{ changeID: string }[]>`
    UPDATE kabiro.change change SET session_stop_pending=false,
      meta=change.meta || jsonb_build_object('sessionStopDispatched', false, 'sessionLastError', NULL::text),
      session_updated_at=now()
    FROM kabiro.runtime_attempt attempt,
      kabiro.agent_turn turn,
      kabiro.candidate_review review
    WHERE change.runtime_attempt_id=attempt.id
      AND attempt.id=change.session_runtime_attempt_id AND attempt.change_id=change.id
      AND attempt.project_id=change.project_id
      AND change.id=${candidate.changeID} AND (change.meta->>'sessionStopId')::uuid=${candidate.stopID}::uuid
      AND attempt.workspace_id=${candidate.workspaceID}
      AND change.session_state='stopped' AND change.session_stop_pending AND NOT COALESCE((change.meta->>'sessionStopDispatched')::boolean, false)
      AND (change.meta->>'sessionStopId') IS NOT NULL AND change.session_active_turn_id=(change.meta->>'sessionStopTurnId')::uuid
      AND (change.meta->>'sessionNativeSessionConfirmedAt') IS NULL
      AND (change.meta->>'sessionImplementationSessionConfirmedAt') IS NOT NULL
      AND (change.meta->>'sessionImplementationSessionId') IS NOT NULL
      AND (change.meta->>'sessionImplementationSessionId')<>change.opencode_session_id
      AND turn.id=(change.meta->>'sessionStopTurnId')::uuid AND turn.change_id=change.id AND turn.state IN ('stopped','failed')
      AND turn.project_id=change.project_id AND turn.ticket_id=change.ticket_id
      AND turn.input->>'kind'='change-review'
      AND turn.coding_prompt_id IS NOT NULL AND (turn.meta->>'codingBootstrap')::boolean
      AND turn.coding_runtime_attempt_id=attempt.id AND turn.coding_session_id=change.opencode_session_id
      AND review.id=turn.command_id AND review.turn_id=turn.id AND review.change_id=change.id
      AND (
        (turn.state='stopped' AND review.state='pending')
        OR (turn.state='failed' AND review.state IN ('pending','incomplete') AND review.result IS NULL
          AND turn.authority->>'mode'='build'
          AND turn.authority->'review'->>'verificationId'=review.verification_id::text
          AND turn.authority->'review'->>'commitSha'=review.commit_sha
          AND turn.authority->'review'->>'baseSha'=review.base_sha
          AND EXISTS(SELECT 1 FROM kabiro.ticket ticket
            WHERE ticket.id=change.ticket_id AND ticket.requirement_approval_id=change.requirement_approval_id
              AND turn.authority->>'requirementRevisionId'=ticket.approved_requirement_revision_id::text))
      )
      AND turn.input->>'reviewId'=review.id::text
      AND turn.authority->'review'->>'reviewId'=review.id::text
      AND change.opencode_session_id='ses_kabiro_review_'||replace(review.id::text,'-','')
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn other WHERE other.change_id=change.id
        AND other.id<>turn.id AND other.state IN ('pending','dispatching','running','uncertain'))
    RETURNING change.id AS "changeID"`;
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
