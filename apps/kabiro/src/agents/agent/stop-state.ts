import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql as query,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { agentTurn, change as changeTable, runtimeAttempt, ticket } from "#db/schema";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttemptView } from "../../coding/runtime/types";

export type Database = ReturnType<typeof createDatabase>;
export type SqlExecutor = Database["client"] | DatabaseTransaction;
export type StopTarget = { stopID: string | null; turnID: string | null };
export type StopOrigin = "user" | "authority-loss";

export type PendingWriterHandoff = { turnID: string; epoch: string };
export type StopConfirmMode = "interrupt" | "observe";

const ACTIVE_TURN_STATES = ["pending", "dispatching", "running", "uncertain"] as const;

export type StopCandidate = {
  attemptID: string;
  sessionID: string | null;
  runtimeState: string;
  dispatched: boolean;
  stopID: string | null;
  turnID: string | null;
  promptID: string | null;
  intentAttemptID: string | null;
  currentAttemptID: string | null;
  bootstrap: boolean | null;
  intendedSessionID: string | null;
  sessionConfirmed: boolean;
  implementationConfirmed: boolean;
  turnState: string | null;
};

export type StopConfirmationProof = {
  unsubmittedBootstrap: boolean;
  pausedBootstrap: boolean;
  offlineSettled: boolean;
};

// Caller attribution is available only while its exact publication is in flight.
// A process restart loses this context; recovery must then remain neutral.
const publishingOrigins = new Map<string, { changeID: string; origin: StopOrigin }>();

export async function withPublishingOrigin<T>(
  stopID: string,
  changeID: string,
  origin: StopOrigin,
  work: () => Promise<T>,
): Promise<T> {
  publishingOrigins.set(stopID, { changeID, origin });
  try {
    return await work();
  } finally {
    publishingOrigins.delete(stopID);
  }
}

export function getPublishingOrigin(
  stopID: string | null,
  changeID: string,
): StopOrigin | undefined {
  if (!stopID) return undefined;
  const caller = publishingOrigins.get(stopID);
  return caller?.changeID === changeID ? caller.origin : undefined;
}

function stopOutcomeSummary(origin?: StopOrigin): string {
  if (origin === "user") return "Stopped by the user";
  if (origin === "authority-loss")
    return "Stopped because execution authority could not be renewed";
  return "Execution stopped";
}

export function pendingStopSessionPredicate(
  changeID: string,
  filters: {
    stopID?: string | null | undefined;
    matchNullStopID?: boolean | undefined;
    attemptID?: string | undefined;
    sessionID?: string | null | undefined;
    matchSessionID?: boolean | undefined;
    dispatched?: boolean | undefined;
    requireUnconfirmedNative?: boolean | undefined;
    requireUnconfirmedImplementation?: boolean | undefined;
  } = {},
) {
  return and(
    eq(changeTable.id, changeID),
    eq(changeTable.sessionState, "stopped"),
    eq(changeTable.sessionStopPending, true),
    filters.dispatched === undefined
      ? undefined
      : query`COALESCE((${changeTable.meta}->>'sessionStopDispatched')::boolean, false) = ${filters.dispatched}::boolean`,
    filters.matchNullStopID
      ? query`(${changeTable.meta}->>'sessionStopId')::uuid IS NOT DISTINCT FROM ${filters.stopID ?? null}::uuid`
      : filters.stopID !== undefined && filters.stopID !== null
        ? query`(${changeTable.meta}->>'sessionStopId')::uuid = ${filters.stopID}::uuid`
        : undefined,
    filters.attemptID === undefined
      ? undefined
      : eq(changeTable.sessionRuntimeAttemptId, filters.attemptID),
    filters.matchSessionID
      ? query`${changeTable.opencodeSessionId} IS NOT DISTINCT FROM ${filters.sessionID ?? null}`
      : undefined,
    filters.requireUnconfirmedNative
      ? query`(${changeTable.meta}->>'sessionNativeSessionConfirmedAt') IS NULL`
      : undefined,
    filters.requireUnconfirmedImplementation
      ? query`(${changeTable.meta}->>'sessionImplementationSessionConfirmedAt') IS NULL`
      : undefined,
  );
}

function noOtherActiveTurnPredicate(
  db: ReturnType<typeof drizzleTransaction>,
  excludeTurnId: string | typeof agentTurn.id,
) {
  const other = alias(agentTurn, "other");
  return notExists(
    db
      .select({ id: other.id })
      .from(other)
      .where(
        and(
          eq(other.changeId, changeTable.id),
          ne(other.id, excludeTurnId),
          inArray(other.state, [...ACTIVE_TURN_STATES]),
        ),
      ),
  );
}

export async function settleStopTurnIn(
  sql: SqlExecutor,
  changeID: string,
  target: StopTarget,
  origin?: StopOrigin,
): Promise<void> {
  if (!target.turnID) return;
  // Never hold Change while waiting on Turn: execution locks Turn first.
  // A delayed caller can affect only the Turn captured when its Stop began.
  await drizzleTransaction(sql)
    .update(agentTurn)
    .set({
      state: "stopped",
      ownerToken: null,
      ownerExpiresAt: null,
      outcomeSummary: stopOutcomeSummary(origin),
      updatedAt: query`now()`,
    })
    .where(
      and(
        eq(agentTurn.id, target.turnID),
        eq(agentTurn.changeId, changeID),
        inArray(agentTurn.state, [...ACTIVE_TURN_STATES]),
      ),
    );
}

export function isFreshUnconfirmedBootstrap(candidate: StopCandidate): boolean {
  return (
    candidate.bootstrap === true &&
    !candidate.sessionConfirmed &&
    candidate.sessionID === candidate.intendedSessionID
  );
}

export function isConfirmedPausedBootstrap(
  paused: RuntimeAttemptView | null | undefined,
  attemptID: string,
  changeID: string,
): boolean {
  return Boolean(
    paused?.id === attemptID &&
      paused.changeId === changeID &&
      paused.workspaceKind === "ticket" &&
      paused.state === "paused" &&
      paused.native?.engine === "substrate" &&
      Boolean(paused.native.actorUID) &&
      paused.native.state === "ACTOR_STATE_SUSPENDED",
  );
}

async function tryCancelUnboundPendingTurnIn(
  sql: DatabaseTransaction,
  changeID: string,
  pendingTurnID: string,
  origin: StopOrigin,
): Promise<boolean> {
  const db = drizzleTransaction(sql);
  const stoppedBase = (turnRef: string | typeof agentTurn.id) => [
    eq(changeTable.id, changeID),
    eq(changeTable.sessionState, "stopped"),
    eq(changeTable.sessionStopPending, false),
    query`${changeTable.sessionActiveTurnId} IS DISTINCT FROM ${turnRef}::uuid`,
    noOtherActiveTurnPredicate(db, turnRef),
  ];
  const [settled] = await db
    .select({ changeId: changeTable.id })
    .from(changeTable)
    .where(and(...stoppedBase(pendingTurnID)));
  if (!settled) return false;
  // Never wait on Turn while holding Change. If execute already owns it, publish
  // the normal Stop barrier below. Otherwise this lock makes cancellation atomic
  // with runtime binding/dispatch.
  const [unbound] = await sql`SELECT turn.id FROM kabiro.agent_turn turn
    WHERE turn.id=${pendingTurnID} AND turn.change_id=${changeID} AND turn.state='pending'
      AND turn.coding_prompt_id IS NOT NULL
      AND turn.coding_runtime_attempt_id IS NULL
    FOR UPDATE OF turn SKIP LOCKED`;
  if (!unbound) return false;
  // Binding can commit after the locking statement took its snapshot without
  // updating Turn itself. Recheck both records in a fresh statement, now that
  // the Turn lock excludes it.
  const [cancellable] = await db
    .select({ changeId: changeTable.id })
    .from(changeTable)
    .innerJoin(
      agentTurn,
      and(
        eq(agentTurn.id, pendingTurnID),
        eq(agentTurn.changeId, changeTable.id),
        eq(agentTurn.state, "pending"),
        isNotNull(agentTurn.codingPromptId),
      ),
    )
    .where(and(...stoppedBase(agentTurn.id), isNull(agentTurn.codingRuntimeAttemptId)));
  if (!cancellable) return false;
  await settleStopTurnIn(sql, changeID, { stopID: null, turnID: pendingTurnID }, origin);
  return true;
}

export async function publishStopBarrierIn(
  sql: DatabaseTransaction,
  changeID: string,
  stopID: string,
  origin: StopOrigin,
  handoff?: PendingWriterHandoff,
): Promise<{ stopID: string | null; turnID: string | null; pendingTurnID: string | null }> {
  const db = drizzleTransaction(sql);
  const lockedChange = alias(changeTable, "change");
  const lockedTicket = alias(ticket, "ticket");
  const [change] = await db
    .select({ attemptID: lockedChange.runtimeAttemptId })
    .from(lockedChange)
    .innerJoin(lockedTicket, eq(lockedTicket.id, lockedChange.ticketId))
    .where(eq(lockedChange.id, changeID))
    .for("update", { of: [lockedChange, lockedTicket] });
  if (handoff) {
    if (!change?.attemptID)
      throw new CommandError(
        "conflict",
        "Pending writer handoff no longer owns cleanup of the original Workspace.",
      );
    await requirePendingWriterHandoffIn(sql, change.attemptID, handoff);
  }
  // A pending admission may not yet have prepared the Session. With no active
  // turn, retain this exact Session's last assigned input: a failed outcome
  // does not prove that its native Inbox entry was removed.
  const [pending] = await db
    .select({
      id: agentTurn.id,
      unbound: query<boolean>`${agentTurn.state}='pending' AND ${agentTurn.codingPromptId} IS NOT NULL AND ${agentTurn.codingRuntimeAttemptId} IS NULL`,
    })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, changeID),
        inArray(agentTurn.state, [...ACTIVE_TURN_STATES]),
        query`${agentTurn.id} IS DISTINCT FROM ${handoff?.turnID ?? null}::uuid`,
      ),
    )
    .orderBy(desc(agentTurn.createdAt))
    .limit(1);
  if (
    !handoff &&
    pending?.unbound &&
    (await tryCancelUnboundPendingTurnIn(sql, changeID, pending.id, origin))
  ) {
    // There is no new native input. Preserve the previous Session's confirmed
    // Stop instead of inventing a target.
    return { stopID: null, turnID: pending.id, pendingTurnID: null };
  }
  const [row] = await db
    .update(changeTable)
    .set({
      sessionState: "stopped",
      sessionStopPending: true,
      sessionUpdatedAt: query`now()`,
      meta: query`${changeTable.meta} || jsonb_build_object(
        'sessionStopId', CASE WHEN ${changeTable.sessionStopPending} THEN ${changeTable.meta}->>'sessionStopId' ELSE ${stopID}::text END,
        'sessionStopTurnId', CASE WHEN ${changeTable.sessionStopPending} THEN ${changeTable.meta}->>'sessionStopTurnId' ELSE COALESCE(
            ${pending?.id ?? null}::uuid,
            ${db
              .select({ turnId: agentTurn.id })
              .from(agentTurn)
              .where(
                and(
                  eq(agentTurn.id, changeTable.sessionActiveTurnId),
                  eq(agentTurn.changeId, changeTable.id),
                  isNotNull(agentTurn.codingPromptId),
                  eq(agentTurn.codingSessionId, changeTable.opencodeSessionId),
                  or(
                    isNull(agentTurn.codingRuntimeAttemptId),
                    eq(agentTurn.codingRuntimeAttemptId, changeTable.sessionRuntimeAttemptId),
                  ),
                ),
              )}
          )::text END,
        'sessionActiveInboxId', NULL::text
      )`,
    })
    .where(
      and(
        eq(changeTable.id, changeID),
        isNotNull(changeTable.sessionState),
        or(
          eq(changeTable.sessionStopPending, true),
          ne(changeTable.sessionState, "stopped"),
          query`${pending?.id ?? null}::uuid IS NOT NULL`,
        ),
      ),
    )
    .returning({
      stopID: query<string | null>`${changeTable.meta}->>'sessionStopId'`,
      turnID: query<string | null>`${changeTable.meta}->>'sessionStopTurnId'`,
    });
  return {
    ...(row ?? { stopID: null, turnID: pending?.id ?? null }),
    pendingTurnID: handoff ? null : (pending?.id ?? null),
  };
}

// A review has its own deterministic native Session. Until native confirmation
// is durable, Kabiro cannot submit its input. A captured stopped/failed Turn fences
// late confirmation and forwarding. Retained implementation history is not
// confirmation of this different Session, nor proof that compute is stopped.
// Keep this proof pure so controlled maintenance can use the same transaction.
export async function confirmUndispatchedReviewStopsIn(
  sql: DatabaseTransaction,
  target?: { changeID: string; stopID: string },
) {
  const db = drizzleTransaction(sql);
  const candidates = await db
    .select({
      changeID: changeTable.id,
      stopID: query<string>`${changeTable.meta}->>'sessionStopId'`,
      workspaceID: query<string>`${runtimeAttempt.workspaceId}`,
    })
    .from(changeTable)
    .innerJoin(
      runtimeAttempt,
      and(
        eq(runtimeAttempt.id, changeTable.sessionRuntimeAttemptId),
        eq(changeTable.runtimeAttemptId, changeTable.sessionRuntimeAttemptId),
        isNotNull(runtimeAttempt.workspaceId),
      ),
    )
    .innerJoin(
      agentTurn,
      eq(agentTurn.id, query`(${changeTable.meta}->>'sessionStopTurnId')::uuid`),
    )
    .where(
      and(
        eq(changeTable.sessionState, "stopped"),
        eq(changeTable.sessionStopPending, true),
        query`(${changeTable.meta}->>'sessionStopId') IS NOT NULL`,
        query`(${changeTable.meta}->>'sessionNativeSessionConfirmedAt') IS NULL`,
        inArray(agentTurn.state, ["stopped", "failed"]),
        query`${agentTurn.input}->>'kind'='change-review'`,
        target ? eq(changeTable.id, target.changeID) : undefined,
        target
          ? query`(${changeTable.meta}->>'sessionStopId')::uuid = ${target.stopID}::uuid`
          : undefined,
      ),
    )
    .orderBy(asc(runtimeAttempt.workspaceId), asc(changeTable.id));
  let count = 0;
  for (const candidate of candidates) {
    // Native metadata-worker admission uses this same Workspace lock. Never
    // wait on it while holding maintenance's admission fence, or use the
    // pre-lock snapshot to decide whether an outstanding worker exists.
    const [lock] = await sql<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${`runtime:${candidate.workspaceID}`}, 0)) AS acquired`;
    if (!lock?.acquired) continue;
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
  return count;
}

// Read-only cleanup authority for the original Attempt, not permission to stop
// or dispatch the newly commissioned writer's unassigned input.
export async function requirePendingWriterHandoffIn(
  sql: SqlExecutor,
  attemptID: string,
  handoff: PendingWriterHandoff,
): Promise<void> {
  const [pending] = await sql`
    SELECT attempt.id FROM kabiro.runtime_attempt attempt
    JOIN kabiro.development_workspace workspace ON workspace.id=attempt.workspace_id
      AND workspace.project_id=attempt.project_id AND workspace.change_id=attempt.change_id
      AND workspace.kind='ticket'
    JOIN kabiro.change change ON change.id=attempt.change_id AND change.runtime_attempt_id=attempt.id
      AND change.project_id=change.project_id
    JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id AND ticket.id=workspace.ticket_id
      AND ticket.project_id=change.project_id
      AND ticket.requirement_approval_id=change.requirement_approval_id
    JOIN kabiro.agent_turn turn ON turn.id=(change.meta->>'writerTurnId')::uuid AND turn.change_id=change.id
      AND turn.project_id=change.project_id AND turn.ticket_id=ticket.id
      AND turn.coding_prompt_id IS NOT NULL
    WHERE attempt.id=${attemptID}
      AND change.state IN ('starting','active','failed') AND change.cancel_requested_at IS NULL
      AND ticket.trashed_at IS NULL
      AND change.writer_state='agent-preparing' AND (change.meta->>'writerTurnId')::uuid=${handoff.turnID}::uuid
      AND change.writer_epoch=${handoff.epoch}::bigint AND COALESCE((change.meta->>'writerFenceRequired')::boolean, false)
      AND change.writer_fence_attempt_id=attempt.id
      AND turn.state='pending' AND turn.owner_token IS NOT NULL
      AND turn.owner_expires_at>clock_timestamp() AND turn.authority->>'mode'='build'
      AND turn.authority->>'requirementRevisionId'=ticket.approved_requirement_revision_id::text
      AND ticket.approved_requirement_revision_id=(SELECT id FROM kabiro.requirement_revision
        WHERE ticket_id=ticket.id ORDER BY ordinal DESC LIMIT 1)
      AND turn.coding_runtime_attempt_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt newer
        WHERE newer.workspace_id=workspace.id AND newer.generation>attempt.generation)
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn active
        WHERE active.change_id=change.id AND active.id<>turn.id
          AND active.state IN ('pending','dispatching','running','uncertain'))`;
  if (!pending)
    throw new CommandError(
      "conflict",
      "Pending writer handoff no longer owns cleanup of the original Workspace.",
    );
}

// Substrate teardown must not turn a lost/queued OpenCode input into apparent
// cancellation. A fresh bootstrap whose native confirmation was fenced cannot
// have submitted input; every confirmed/reused Session needs actual settlement.
export async function requireStoppedAgentInputsIn(
  sql: SqlExecutor,
  attemptID: string,
  handoff?: PendingWriterHandoff,
) {
  if (handoff) await requirePendingWriterHandoffIn(sql, attemptID, handoff);
  const [unsettled] = await sql`
    SELECT attempt.id FROM kabiro.runtime_attempt attempt
    WHERE attempt.id=${attemptID} AND attempt.change_id IS NOT NULL AND (
      EXISTS(SELECT 1 FROM kabiro.agent_turn turn
        WHERE turn.change_id=attempt.change_id AND turn.state IN ('pending','dispatching','running','uncertain')
          AND turn.id IS DISTINCT FROM ${handoff?.turnID ?? null}::uuid)
      OR EXISTS(SELECT 1 FROM kabiro.change session
        LEFT JOIN kabiro.agent_turn stopped ON stopped.id=(session.meta->>'sessionStopTurnId')::uuid
        WHERE session.id=attempt.change_id AND session.session_runtime_attempt_id=attempt.id
          AND session.session_state IS NOT NULL
          AND NOT COALESCE((
            (session.session_state IN ('committed','stopped') AND NOT session.session_stop_pending)
            OR (session.session_state='stopped' AND session.session_stop_pending
              AND (session.meta->>'sessionNativeSessionConfirmedAt') IS NULL
              AND (session.meta->>'sessionImplementationSessionConfirmedAt') IS NULL
              AND stopped.coding_prompt_id IS NOT NULL
              AND (stopped.meta->>'codingBootstrap')::boolean AND stopped.coding_runtime_attempt_id=attempt.id
              AND stopped.coding_session_id=session.opencode_session_id AND stopped.state IN ('stopped','failed','completed'))
          ),false))
    )`;
  if (unsettled)
    throw new CommandError(
      "conflict",
      "Confirm the current Coding input and queued work before stopping compute. The original Actor and Source were retained.",
    );
}
