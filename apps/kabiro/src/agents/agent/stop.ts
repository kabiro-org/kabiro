import { and, desc, eq, inArray, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurnInvalidationEvents,
  notifyChangeById,
  notifyInvalidation,
} from "#db/invalidation";
import { agentTurn, change as changeTable, runtimeAttempt, ticket } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import { CommandError } from "../../shared/command-error";
import {
  cancelQueuedOpenCodeInput,
  confirmSettledOpenCodeInput,
  createOpenCodeClient,
  interruptOpenCodeSession,
} from "./opencode-adapter";
import { createStopTransport } from "./transport";

type Database = ReturnType<typeof createDatabase>;
type SqlExecutor = Database["client"] | DatabaseTransaction;
type StopOrigin = "user" | "authority-loss";
type OpenCodeUsageRecorder = ReturnType<typeof createRecordedOpenCodeUsage>;

const ACTIVE_TURN_STATES = ["pending", "dispatching", "running", "uncertain"] as const;

type StopCandidate = {
  attemptID: string;
  sessionID: string | null;
  runtimeState: string;
  dispatched: boolean;
  stopID: string | null;
  turnID: string | null;
  promptID: string | null;
  intentAttemptID: string | null;
  currentAttemptID: string | null;
  turnState: string | null;
};

const STOP_OUTCOME_SUMMARIES: Record<StopOrigin, string> = {
  user: "Stopped by the user",
  "authority-loss": "Stopped because execution authority could not be renewed",
};

function stopOutcomeSummary(origin?: StopOrigin): string {
  return origin ? STOP_OUTCOME_SUMMARIES[origin] : "Execution stopped";
}

const pendingStopWhere = (
  changeID: string,
  ...extra: Array<ReturnType<typeof eq> | ReturnType<typeof query> | undefined>
) =>
  and(
    eq(changeTable.id, changeID),
    eq(changeTable.sessionState, "stopped"),
    eq(changeTable.sessionStopPending, true),
    ...extra,
  );

async function settleStopTurnIn(
  sql: SqlExecutor,
  changeID: string,
  turnID: string | null,
  origin?: StopOrigin,
): Promise<void> {
  if (!turnID) return;
  const stopped = await drizzleTransaction(sql)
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
        eq(agentTurn.id, turnID),
        eq(agentTurn.changeId, changeID),
        inArray(agentTurn.state, [...ACTIVE_TURN_STATES]),
      ),
    )
    .returning();
  if (stopped[0]) await notifyInvalidation(sql, agentTurnInvalidationEvents(stopped[0]));
}

async function publishStopBarrierIn(
  sql: DatabaseTransaction,
  changeID: string,
  stopID: string,
  origin: StopOrigin,
): Promise<{ stopID: string | null; turnID: string | null; pendingTurnID: string | null }> {
  const db = drizzleTransaction(sql);
  const lockedChange = alias(changeTable, "change");
  const lockedTicket = alias(ticket, "ticket");
  const [locked] = await db
    .select({
      sessionState: lockedChange.sessionState,
      stopPending: lockedChange.sessionStopPending,
      activeTurnId: lockedChange.sessionActiveTurnId,
    })
    .from(lockedChange)
    .innerJoin(lockedTicket, eq(lockedTicket.id, lockedChange.ticketId))
    .where(eq(lockedChange.id, changeID))
    .for("update", { of: [lockedChange, lockedTicket] });

  const activeTurns = await db
    .select({
      id: agentTurn.id,
      unbound: query<boolean>`${agentTurn.state} = 'pending' AND ${agentTurn.codingPromptId} IS NOT NULL AND ${agentTurn.codingRuntimeAttemptId} IS NULL`,
    })
    .from(agentTurn)
    .where(and(eq(agentTurn.changeId, changeID), inArray(agentTurn.state, [...ACTIVE_TURN_STATES])))
    .orderBy(desc(agentTurn.createdAt))
    .limit(2);

  const pending = activeTurns[0];
  // If the Session is already cleanly stopped and the only active turn is an
  // unbound pending admission, cancel it atomically without inventing a new Stop.
  if (
    pending?.unbound &&
    activeTurns.length === 1 &&
    locked?.sessionState === "stopped" &&
    !locked.stopPending &&
    locked.activeTurnId !== pending.id
  ) {
    const cancelled = await sql<
      Array<{
        id: string;
        projectId: string;
        ticketId: string | null;
        changeId: string | null;
        createdBy: string;
        authority: Record<string, unknown>;
        input: Record<string, unknown>;
      }>
    >`
      UPDATE kabiro.agent_turn
      SET state = 'stopped',
          owner_token = NULL,
          owner_expires_at = NULL,
          outcome_summary = ${stopOutcomeSummary(origin)},
          updated_at = now()
      WHERE id = (
        SELECT id FROM kabiro.agent_turn
        WHERE id = ${pending.id}
          AND change_id = ${changeID}
          AND state = 'pending'
          AND coding_prompt_id IS NOT NULL
          AND coding_runtime_attempt_id IS NULL
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id, project_id AS "projectId", ticket_id AS "ticketId", change_id AS "changeId",
        created_by AS "createdBy", authority, input`;
    if (cancelled[0]) {
      await notifyInvalidation(sql, agentTurnInvalidationEvents(cancelled[0]));
      return { stopID: null, turnID: pending.id, pendingTurnID: null };
    }
  }

  const [row] = await sql<{ stopID: string | null; turnID: string | null }[]>`
    UPDATE kabiro.change c
    SET session_state = 'stopped',
        session_stop_pending = true,
        session_updated_at = now(),
        meta = c.meta || jsonb_build_object(
          'sessionStopId', CASE WHEN c.session_stop_pending THEN c.meta->>'sessionStopId' ELSE ${stopID}::text END,
          'sessionStopTurnId', CASE WHEN c.session_stop_pending THEN c.meta->>'sessionStopTurnId' ELSE COALESCE(
            ${pending?.id ?? null}::uuid,
            (
              SELECT t.id FROM kabiro.agent_turn t
              WHERE t.id = c.session_active_turn_id
                AND t.change_id = c.id
                AND t.coding_prompt_id IS NOT NULL
                AND t.coding_session_id = c.opencode_session_id
                AND (t.coding_runtime_attempt_id IS NULL OR t.coding_runtime_attempt_id = c.session_runtime_attempt_id)
            )
          )::text END,
          'sessionActiveInboxId', NULL::text
        )
    WHERE c.id = ${changeID}
      AND c.session_state IS NOT NULL
      AND (c.session_stop_pending OR c.session_state <> 'stopped' OR ${pending?.id ?? null}::uuid IS NOT NULL)
    RETURNING c.meta->>'sessionStopId' AS "stopID", c.meta->>'sessionStopTurnId' AS "turnID"`;
  if (row) await notifyChangeById(sql, changeID);
  return {
    ...(row ?? { stopID: null, turnID: pending?.id ?? null }),
    pendingTurnID: pending?.id ?? null,
  };
}

// Substrate teardown must not turn a lost/queued OpenCode input into apparent
// cancellation. Active turns or pending stops must settle before stopping compute.
export async function requireStoppedAgentInputsIn(sql: SqlExecutor, attemptID: string) {
  const [unsettled] = await sql`
    SELECT attempt.id FROM kabiro.runtime_attempt attempt
    WHERE attempt.id = ${attemptID} AND attempt.change_id IS NOT NULL AND (
      EXISTS(SELECT 1 FROM kabiro.agent_turn turn
        WHERE turn.change_id = attempt.change_id AND turn.state IN ('pending','dispatching','running','uncertain'))
      OR EXISTS(SELECT 1 FROM kabiro.change session
        WHERE session.id = attempt.change_id AND session.session_runtime_attempt_id = attempt.id
          AND session.session_state IS NOT NULL
          AND NOT (session.session_state IN ('committed','stopped') AND NOT session.session_stop_pending))
    )`;
  if (unsettled) {
    throw new CommandError(
      "conflict",
      "Confirm the current Coding input and queued work before stopping compute. The original Actor and Source were retained.",
    );
  }
}

async function readPendingStopCandidate(
  database: Database,
  changeID: string,
  expectedStopID?: string,
): Promise<StopCandidate | undefined> {
  const [row] = await database.db
    .select({
      attemptID: runtimeAttempt.id,
      sessionID: changeTable.opencodeSessionId,
      runtimeState: runtimeAttempt.state,
      dispatched: query<boolean>`COALESCE((${changeTable.meta}->>'sessionStopDispatched')::boolean, false)`,
      stopID: query<string | null>`${changeTable.meta}->>'sessionStopId'`,
      turnID: query<string | null>`${changeTable.meta}->>'sessionStopTurnId'`,
      promptID: agentTurn.codingPromptId,
      intentAttemptID: agentTurn.codingRuntimeAttemptId,
      currentAttemptID: changeTable.runtimeAttemptId,
      turnState: agentTurn.state,
    })
    .from(changeTable)
    .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.sessionRuntimeAttemptId))
    .leftJoin(agentTurn, eq(agentTurn.id, query`(${changeTable.meta}->>'sessionStopTurnId')::uuid`))
    .where(
      pendingStopWhere(
        changeID,
        expectedStopID
          ? query`(${changeTable.meta}->>'sessionStopId')::uuid = ${expectedStopID}::uuid`
          : undefined,
      ),
    );
  return row;
}

async function interruptAndSettleLiveStop(
  database: Database,
  client: ReturnType<typeof createOpenCodeClient>,
  changeID: string,
  current: StopCandidate & { stopID: string; sessionID: string },
): Promise<{ confirmed: boolean; absent: boolean }> {
  // Commit the dispatch CAS before HTTP so unknown outcomes are never replayed.
  const claimed = await database.db
    .update(changeTable)
    .set({
      meta: query`${changeTable.meta} || jsonb_build_object('sessionStopDispatched', true)`,
      sessionUpdatedAt: query`now()`,
    })
    .where(
      pendingStopWhere(
        changeID,
        query`NOT COALESCE((${changeTable.meta}->>'sessionStopDispatched')::boolean, false)`,
        query`(${changeTable.meta}->>'sessionStopId')::uuid = ${current.stopID}::uuid`,
        eq(changeTable.sessionRuntimeAttemptId, current.attemptID),
        eq(changeTable.opencodeSessionId, current.sessionID),
      ),
    )
    .returning({ id: changeTable.id });
  if (!claimed[0]) return { confirmed: false, absent: false };
  await notifyChangeById(database.db, changeID);

  const interruption = await interruptOpenCodeSession(client, current.sessionID);
  if (interruption === "unconfirmed") return { confirmed: false, absent: false };
  if (interruption === "absent") return { confirmed: true, absent: true };

  if (
    current.promptID &&
    current.intentAttemptID &&
    !(await cancelQueuedOpenCodeInput(client, current.sessionID, current.promptID))
  ) {
    return { confirmed: false, absent: false };
  }
  const settled = await confirmSettledOpenCodeInput(
    client,
    current.sessionID,
    current.promptID ?? "",
  );
  return { confirmed: settled, absent: false };
}

async function confirmLiveStop(
  database: Database,
  hub: RuntimeHub,
  usage: OpenCodeUsageRecorder,
  changeID: string,
  current: StopCandidate,
): Promise<boolean> {
  if (
    !current.stopID ||
    !current.sessionID ||
    current.runtimeState !== "ready" ||
    !hub.connected(current.attemptID)
  ) {
    return false;
  }

  const client = createOpenCodeClient(
    createStopTransport(database, hub, {
      changeID,
      stopID: current.stopID,
      attemptID: current.attemptID,
      sessionID: current.sessionID,
    }),
  );

  let absent = false;
  if (current.dispatched) {
    const settled = await confirmSettledOpenCodeInput(
      client,
      current.sessionID,
      current.promptID ?? "",
      { requireEmpty: !(current.promptID && current.intentAttemptID) },
    );
    if (!settled) return false;
  } else {
    const result = await interruptAndSettleLiveStop(database, client, changeID, {
      ...current,
      stopID: current.stopID,
      sessionID: current.sessionID,
    });
    if (!result.confirmed) return false;
    absent = result.absent;
  }

  if (current.turnID && current.turnState === "stopped") {
    if (!absent) await usage.drain(current.turnID, client, current.sessionID);
    await usage.settle(current.turnID, "interrupted");
  }
  return true;
}

async function commitStopConfirmation(
  database: Database,
  changeID: string,
  current: StopCandidate,
  offline: boolean,
): Promise<boolean> {
  return database.client.begin(async (sql) => {
    const [locked] = await sql<{ runtimeState: string }[]>`
      SELECT ra.state AS "runtimeState"
      FROM kabiro.change c
      INNER JOIN kabiro.runtime_attempt ra ON ra.id = c.runtime_attempt_id
      WHERE c.id = ${changeID} AND c.runtime_attempt_id = ${current.attemptID}
      FOR UPDATE OF c`;
    if (!locked) return false;
    if (offline && locked.runtimeState !== "stopped" && locked.runtimeState !== "paused") {
      return false;
    }

    const confirmed = await drizzleTransaction(sql)
      .update(changeTable)
      .set({
        sessionStopPending: false,
        meta: query`${changeTable.meta} || jsonb_build_object('sessionStopDispatched', false, 'sessionLastError', NULL::text)`,
        sessionUpdatedAt: query`now()`,
      })
      .where(
        pendingStopWhere(
          changeID,
          query`(${changeTable.meta}->>'sessionStopId')::uuid IS NOT DISTINCT FROM ${current.stopID ?? null}::uuid`,
          eq(changeTable.sessionRuntimeAttemptId, current.attemptID),
          query`${changeTable.opencodeSessionId} IS NOT DISTINCT FROM ${current.sessionID ?? null}`,
        ),
      )
      .returning({ id: changeTable.id });
    if (confirmed.length === 1) await notifyChangeById(sql, changeID);
    return confirmed.length === 1;
  });
}

export function createChangeAgentStop(database: Database, hub: RuntimeHub) {
  const usage = createRecordedOpenCodeUsage(database);

  return {
    async persist(changeID: string, origin: StopOrigin = "user") {
      const stopID = crypto.randomUUID();
      const target = await database.client.begin((sql) =>
        publishStopBarrierIn(sql, changeID, stopID, origin),
      );
      await settleStopTurnIn(database.client, changeID, target.turnID, origin);
      if (target.pendingTurnID && target.pendingTurnID !== target.turnID) {
        await settleStopTurnIn(database.client, changeID, target.pendingTurnID, origin);
      }
    },

    async recordUnconfirmed(
      changeID: string,
      target: { stopID: string; attemptID: string; sessionID: string | null },
    ) {
      await database.client`
        UPDATE kabiro.change c
        SET meta = c.meta || jsonb_build_object(
              'sessionLastError',
              'Stop remains unconfirmed. The last confirmation check ended without confirmation. ' || CASE
                WHEN c.runtime_attempt_id IS DISTINCT FROM c.session_runtime_attempt_id
                  OR (t.coding_runtime_attempt_id IS NOT NULL AND t.coding_runtime_attempt_id <> c.session_runtime_attempt_id)
                  THEN 'The stopped input belongs to a different Workspace generation; its outcome still needs confirmation.'
                WHEN ra.state = 'stopped' AND t.coding_runtime_attempt_id IS NOT NULL
                  THEN 'Stopped compute cannot prove that assigned input was canceled. Restarting alone does not confirm Stop.'
                WHEN ra.state = 'paused' AND t.coding_runtime_attempt_id IS NOT NULL
                  THEN 'Paused compute retains assigned input. A durable Source checkpoint does not confirm its cancellation.'
                WHEN c.opencode_session_id IS NULL
                  THEN 'The OpenCode Session is not yet identifiable; its create outcome still needs confirmation.'
                WHEN ra.state <> 'ready' OR NOT ${hub.connected(target.attemptID)}
                  THEN 'Live Workspace status is unavailable; execution and queued input still need confirmation.'
                ELSE 'Ordered history has not proved that execution and queued input are settled.'
              END
            ),
            session_updated_at = now()
        FROM kabiro.runtime_attempt ra
        LEFT JOIN kabiro.agent_turn t ON t.id = (
          SELECT (meta->>'sessionStopTurnId')::uuid FROM kabiro.change WHERE id = ${changeID}
        )
        WHERE c.id = ${changeID}
          AND ra.id = c.session_runtime_attempt_id
          AND c.session_state = 'stopped'
          AND c.session_stop_pending
          AND (c.meta->>'sessionStopId')::uuid = ${target.stopID}::uuid
          AND c.session_runtime_attempt_id = ${target.attemptID}
          AND c.opencode_session_id IS NOT DISTINCT FROM ${target.sessionID ?? null}`;
      await notifyChangeById(database.client, changeID);
    },

    async confirm(changeID: string, expectedStopID?: string) {
      const current = await readPendingStopCandidate(database, changeID, expectedStopID);
      if (!current) return true;
      await settleStopTurnIn(database.client, changeID, current.turnID);
      if (current.currentAttemptID !== current.attemptID) return false;
      if (current.intentAttemptID && current.intentAttemptID !== current.attemptID) return false;

      if (current.runtimeState === "stopped" || current.runtimeState === "paused") {
        if (current.turnID && current.turnState === "stopped") {
          await usage.settle(current.turnID, "interrupted");
        }
        return commitStopConfirmation(database, changeID, current, true);
      }

      if (!(await confirmLiveStop(database, hub, usage, changeID, current))) return false;
      return commitStopConfirmation(database, changeID, current, false);
    },
  };
}
