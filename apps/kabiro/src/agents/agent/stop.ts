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
import type { RuntimeAttemptView } from "../../coding/runtime/types";
import { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import { CommandError } from "../../shared/command-error";
import {
  cancelQueuedOpenCodeInput,
  confirmEmptyOpenCodeSession,
  confirmSettledOpenCodeInput,
  createOpenCodeClient,
  interruptOpenCodeSession,
} from "./opencode-adapter";
import { createStopTransport } from "./transport";

type Database = ReturnType<typeof createDatabase>;
type SqlExecutor = Database["client"] | DatabaseTransaction;
type StopOrigin = "user" | "authority-loss";
type StopConfirmMode = "interrupt" | "observe";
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
  bootstrap: boolean | null;
  intendedSessionID: string | null;
  sessionConfirmed: boolean;
  implementationConfirmed: boolean;
  turnState: string | null;
};

type StopSettlement = "live" | "offline" | "unsubmitted-bootstrap" | "paused-bootstrap";

// Caller attribution exists only while its publication is in flight;
// recovery after a restart stays neutral.
const publishingOrigins = new Map<string, { changeID: string; origin: StopOrigin }>();

const STOP_OUTCOME_SUMMARIES: Record<StopOrigin, string> = {
  user: "Stopped by the user",
  "authority-loss": "Stopped because execution authority could not be renewed",
};

const ALLOWED_SETTLEMENT_STATES: Record<StopSettlement, readonly string[] | null> = {
  live: null,
  offline: ["stopped", "paused"],
  "unsubmitted-bootstrap": ["stopped"],
  "paused-bootstrap": ["paused"],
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

function getPublishingOrigin(stopID: string | null, changeID: string): StopOrigin | undefined {
  if (!stopID) return undefined;
  const caller = publishingOrigins.get(stopID);
  return caller?.changeID === changeID ? caller.origin : undefined;
}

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
// cancellation. A fresh bootstrap whose native confirmation was fenced cannot
// have submitted input; every confirmed/reused Session needs actual settlement.
export async function requireStoppedAgentInputsIn(sql: SqlExecutor, attemptID: string) {
  const [unsettled] = await sql`
    SELECT attempt.id FROM kabiro.runtime_attempt attempt
    WHERE attempt.id = ${attemptID} AND attempt.change_id IS NOT NULL AND (
      EXISTS(SELECT 1 FROM kabiro.agent_turn turn
        WHERE turn.change_id = attempt.change_id AND turn.state IN ('pending','dispatching','running','uncertain'))
      OR EXISTS(SELECT 1 FROM kabiro.change session
        WHERE session.id = attempt.change_id AND session.session_runtime_attempt_id = attempt.id
          AND session.session_state IS NOT NULL
          AND NOT (session.session_state IN ('committed','stopped') AND NOT session.session_stop_pending)
          AND NOT (
            session.session_state = 'stopped' AND session.session_stop_pending
            AND (session.meta->>'sessionNativeSessionConfirmedAt') IS NULL
            AND (session.meta->>'sessionImplementationSessionConfirmedAt') IS NULL
            AND EXISTS(SELECT 1 FROM kabiro.agent_turn stopped
              WHERE stopped.id = (session.meta->>'sessionStopTurnId')::uuid
                AND (stopped.meta->>'codingBootstrap')::boolean
                AND stopped.coding_prompt_id IS NOT NULL
                AND stopped.coding_runtime_attempt_id = attempt.id
                AND stopped.coding_session_id = session.opencode_session_id
                AND stopped.state IN ('stopped','failed','completed'))
          ))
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
      bootstrap: query<boolean | null>`(${agentTurn.meta}->>'codingBootstrap')::boolean`,
      intendedSessionID: agentTurn.codingSessionId,
      sessionConfirmed: query<boolean>`(${changeTable.meta}->>'sessionNativeSessionConfirmedAt') IS NOT NULL`,
      implementationConfirmed: query<boolean>`(${changeTable.meta}->>'sessionImplementationSessionConfirmedAt') IS NOT NULL`,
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
  mode: StopConfirmMode,
): Promise<boolean> {
  if (
    (mode === "observe" && !current.dispatched) ||
    !current.stopID ||
    !current.sessionID ||
    current.runtimeState !== "ready" ||
    !hub.connected(current.attemptID)
  ) {
    return false;
  }

  const transport = createStopTransport(database, hub, {
    changeID,
    stopID: current.stopID,
    attemptID: current.attemptID,
    sessionID: current.sessionID,
  });
  const client = createOpenCodeClient((request, path) => {
    if (mode === "observe" && !["GET", "HEAD"].includes(request.method)) {
      throw new Error("Stop confirmation cannot mutate OpenCode");
    }
    return transport(request, path);
  });

  let absent = false;
  if (current.dispatched) {
    const settled =
      (await confirmEmptyOpenCodeSession(client, current.sessionID)) ||
      (current.promptID &&
        current.intentAttemptID &&
        (await confirmSettledOpenCodeInput(client, current.sessionID, current.promptID)));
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
  settlement: StopSettlement,
): Promise<boolean> {
  return database.client.begin(async (sql) => {
    const [locked] = await sql<{ runtimeState: string; attemptChangeId: string | null }[]>`
      SELECT ra.state AS "runtimeState", ra.change_id AS "attemptChangeId"
      FROM kabiro.change c
      INNER JOIN kabiro.runtime_attempt ra ON ra.id = c.runtime_attempt_id
      WHERE c.id = ${changeID} AND c.runtime_attempt_id = ${current.attemptID}
      FOR UPDATE OF c`;
    if (!locked) return false;
    const allowedStates = ALLOWED_SETTLEMENT_STATES[settlement];
    if (
      allowedStates &&
      (!allowedStates.includes(locked.runtimeState) ||
        (settlement === "paused-bootstrap" && locked.attemptChangeId !== changeID))
    ) {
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
          settlement === "unsubmitted-bootstrap" || settlement === "paused-bootstrap"
            ? query`(${changeTable.meta}->>'sessionNativeSessionConfirmedAt') IS NULL`
            : undefined,
          settlement === "paused-bootstrap"
            ? query`(${changeTable.meta}->>'sessionImplementationSessionConfirmedAt') IS NULL`
            : undefined,
        ),
      )
      .returning({ id: changeTable.id });
    if (confirmed.length === 1) await notifyChangeById(sql, changeID);
    return confirmed.length === 1;
  });
}

async function confirmUndispatchedReviewStop(
  database: Database,
  changeID: string,
  stopID: string,
): Promise<boolean> {
  const confirmed = await database.client<{ id: string }[]>`
    UPDATE kabiro.change c
    SET session_stop_pending = false,
        meta = c.meta || jsonb_build_object('sessionStopDispatched', false, 'sessionLastError', NULL::text),
        session_updated_at = now()
    FROM kabiro.agent_turn t
    WHERE c.id = ${changeID}
      AND c.runtime_attempt_id = c.session_runtime_attempt_id
      AND c.session_state = 'stopped'
      AND c.session_stop_pending
      AND NOT COALESCE((c.meta->>'sessionStopDispatched')::boolean, false)
      AND (c.meta->>'sessionStopId')::uuid = ${stopID}::uuid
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
    RETURNING c.id`;
  if (confirmed[0]) await notifyChangeById(database.client, changeID);
  return confirmed.length === 1;
}

function isSuspendedTicketActor(
  view: RuntimeAttemptView | null | undefined,
  attemptID: string,
  changeID: string,
): boolean {
  return Boolean(
    view?.id === attemptID &&
      view.changeId === changeID &&
      view.workspaceKind === "ticket" &&
      view.state === "paused" &&
      view.native?.engine === "substrate" &&
      view.native.actorUID &&
      view.native.state === "ACTOR_STATE_SUSPENDED",
  );
}

export function createChangeAgentStop(
  database: Database,
  hub: RuntimeHub,
  observeRuntime?: (attemptID: string) => Promise<RuntimeAttemptView | null>,
) {
  const usage = createRecordedOpenCodeUsage(database);

  async function resolveOfflineSettlement(
    changeID: string,
    current: StopCandidate,
    mode: StopConfirmMode,
  ): Promise<StopSettlement | null> {
    if (mode === "interrupt") {
      if (current.turnID && current.turnState === "stopped") {
        await usage.settle(current.turnID, "interrupted");
      }
      return "offline";
    }
    const freshBootstrap =
      current.bootstrap === true &&
      !current.sessionConfirmed &&
      current.sessionID === current.intendedSessionID;
    if (current.runtimeState === "stopped") {
      if (!current.intentAttemptID) return "offline";
      return freshBootstrap ? "unsubmitted-bootstrap" : null;
    }
    if (!freshBootstrap || current.implementationConfirmed) return null;
    const paused = await observeRuntime?.(current.attemptID);
    return isSuspendedTicketActor(paused, current.attemptID, changeID) ? "paused-bootstrap" : null;
  }

  return {
    async persist(changeID: string, origin: StopOrigin = "user") {
      const stopID = crypto.randomUUID();
      publishingOrigins.set(stopID, { changeID, origin });
      try {
        const target = await database.client.begin((sql) =>
          publishStopBarrierIn(sql, changeID, stopID, origin),
        );
        const targetOrigin = target.stopID ? getPublishingOrigin(target.stopID, changeID) : origin;
        await settleStopTurnIn(database.client, changeID, target.turnID, targetOrigin);
        if (target.pendingTurnID && target.pendingTurnID !== target.turnID) {
          await settleStopTurnIn(database.client, changeID, target.pendingTurnID, origin);
        }
      } finally {
        publishingOrigins.delete(stopID);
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
                WHEN NOT COALESCE((c.meta->>'sessionStopDispatched')::boolean, false)
                  THEN 'Interruption has not been dispatched. A read-only check will not send it.'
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

    async confirm(changeID: string, expectedStopID?: string, mode: StopConfirmMode = "interrupt") {
      const current = await readPendingStopCandidate(database, changeID, expectedStopID);
      if (!current) return true;
      await settleStopTurnIn(
        database.client,
        changeID,
        current.turnID,
        getPublishingOrigin(current.stopID, changeID),
      );
      if (
        !current.sessionConfirmed &&
        !current.dispatched &&
        current.stopID &&
        (await confirmUndispatchedReviewStop(database, changeID, current.stopID))
      ) {
        return true;
      }
      if (current.currentAttemptID !== current.attemptID) return false;
      if (current.intentAttemptID && current.intentAttemptID !== current.attemptID) return false;

      if (current.runtimeState === "stopped" || current.runtimeState === "paused") {
        const settlement = await resolveOfflineSettlement(changeID, current, mode);
        return settlement ? commitStopConfirmation(database, changeID, current, settlement) : false;
      }

      if (!(await confirmLiveStop(database, hub, usage, changeID, current, mode))) return false;
      return commitStopConfirmation(database, changeID, current, "live");
    },
  };
}
