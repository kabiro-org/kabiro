import {
  and,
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
import type { RuntimeHub } from "../../coding/runtime/api";
import type { RuntimeAttemptView } from "../../coding/runtime/types";
import { confirmUndispatchedReviewStopsIn } from "../../platform/installation/maintenance";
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
type StopTarget = { stopID: string | null; turnID: string | null };
type StopOrigin = "user" | "authority-loss";

type StopConfirmMode = "interrupt" | "observe";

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

type StopConfirmationProof = {
  unsubmittedBootstrap: boolean;
  pausedBootstrap: boolean;
  offlineSettled: boolean;
};

// Caller attribution is available only while its exact publication is in flight.
// A process restart loses this context; recovery must then remain neutral.
const publishingOrigins = new Map<string, { changeID: string; origin: StopOrigin }>();

async function withPublishingOrigin<T>(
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

function getPublishingOrigin(stopID: string | null, changeID: string): StopOrigin | undefined {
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

function pendingStopSessionPredicate(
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

async function settleStopTurnIn(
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

function isFreshUnconfirmedBootstrap(candidate: StopCandidate): boolean {
  return (
    candidate.bootstrap === true &&
    !candidate.sessionConfirmed &&
    candidate.sessionID === candidate.intendedSessionID
  );
}

function isConfirmedPausedBootstrap(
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

async function publishStopBarrierIn(
  sql: DatabaseTransaction,
  changeID: string,
  stopID: string,
  origin: StopOrigin,
): Promise<{ stopID: string | null; turnID: string | null; pendingTurnID: string | null }> {
  const db = drizzleTransaction(sql);
  const lockedChange = alias(changeTable, "change");
  const lockedTicket = alias(ticket, "ticket");
  await db
    .select({ attemptID: lockedChange.runtimeAttemptId })
    .from(lockedChange)
    .innerJoin(lockedTicket, eq(lockedTicket.id, lockedChange.ticketId))
    .where(eq(lockedChange.id, changeID))
    .for("update", { of: [lockedChange, lockedTicket] });
  // A pending admission may not yet have prepared the Session. With no active
  // turn, retain this exact Session's last assigned input: a failed outcome
  // does not prove that its native Inbox entry was removed.
  const [pending] = await db
    .select({
      id: agentTurn.id,
      unbound: query<boolean>`${agentTurn.state}='pending' AND ${agentTurn.codingPromptId} IS NOT NULL AND ${agentTurn.codingRuntimeAttemptId} IS NULL`,
    })
    .from(agentTurn)
    .where(and(eq(agentTurn.changeId, changeID), inArray(agentTurn.state, [...ACTIVE_TURN_STATES])))
    .orderBy(desc(agentTurn.createdAt))
    .limit(1);
  if (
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
    pendingTurnID: pending?.id ?? null,
  };
}

// Substrate teardown must not turn a lost/queued OpenCode input into apparent
// cancellation. A fresh bootstrap whose native confirmation was fenced cannot
// have submitted input; every confirmed/reused Session needs actual settlement.
export async function requireStoppedAgentInputsIn(sql: SqlExecutor, attemptID: string) {
  const [unsettled] = await sql`
    SELECT attempt.id FROM kabiro.runtime_attempt attempt
    WHERE attempt.id=${attemptID} AND attempt.change_id IS NOT NULL AND (
      EXISTS(SELECT 1 FROM kabiro.agent_turn turn
        WHERE turn.change_id=attempt.change_id AND turn.state IN ('pending','dispatching','running','uncertain'))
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

type OpenCodeUsageRecorder = ReturnType<typeof createRecordedOpenCodeUsage>;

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
    .where(pendingStopSessionPredicate(changeID, { stopID: expectedStopID }));
  return row;
}

async function dispatchAndInterruptLiveStop(
  database: Database,
  client: ReturnType<typeof createOpenCodeClient>,
  changeID: string,
  current: StopCandidate & { stopID: string; sessionID: string },
): Promise<{ confirmed: boolean; absent: boolean }> {
  // Commit the CAS before HTTP. It elects one dispatcher without holding
  // a pool connection. Unknown external outcomes are never replayed.
  const dispatched = await database.db
    .update(changeTable)
    .set({
      meta: query`${changeTable.meta} || jsonb_build_object('sessionStopDispatched', true)`,
      sessionUpdatedAt: query`now()`,
    })
    .where(
      pendingStopSessionPredicate(changeID, {
        dispatched: false,
        stopID: current.stopID,
        attemptID: current.attemptID,
        sessionID: current.sessionID,
        matchSessionID: true,
      }),
    )
    .returning({ id: changeTable.id });
  if (!dispatched[0]) return { confirmed: false, absent: false };
  const interruption = await interruptOpenCodeSession(client, current.sessionID);
  if (interruption === "unconfirmed") return { confirmed: false, absent: false };
  const absent = interruption === "absent";
  if (
    !absent &&
    current.promptID &&
    current.intentAttemptID &&
    !(await cancelQueuedOpenCodeInput(client, current.sessionID, current.promptID))
  )
    return { confirmed: false, absent: false };
  if (
    !absent &&
    !(await confirmSettledOpenCodeInput(client, current.sessionID, current.promptID ?? ""))
  )
    return { confirmed: false, absent: false };
  return { confirmed: true, absent };
}

async function dispatchLiveStop(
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
  )
    return false;
  const transport = createStopTransport(database, hub, {
    changeID,
    stopID: current.stopID,
    attemptID: current.attemptID,
    sessionID: current.sessionID,
  });
  const client = createOpenCodeClient((request, path) => {
    if (mode === "observe" && !["GET", "HEAD"].includes(request.method))
      throw new Error("Stop confirmation cannot mutate OpenCode");
    return transport(request, path);
  });
  let absent = false;
  if (current.dispatched) {
    const confirmed =
      (await confirmEmptyOpenCodeSession(client, current.sessionID)) ||
      (current.promptID &&
        current.intentAttemptID &&
        (await confirmSettledOpenCodeInput(client, current.sessionID, current.promptID)));
    if (!confirmed) return false;
  } else {
    const result = await dispatchAndInterruptLiveStop(database, client, changeID, {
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
  proof: StopConfirmationProof,
): Promise<boolean> {
  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    // Serialize proof publication with runtime replacement and admission.
    // No external I/O or Turn lock is held while Change is locked.
    const [lockedChange] = await db
      .select({ id: changeTable.id })
      .from(changeTable)
      .where(and(eq(changeTable.id, changeID), eq(changeTable.runtimeAttemptId, current.attemptID)))
      .for("update");
    if (!lockedChange) return false;
    if (proof.pausedBootstrap || proof.offlineSettled) {
      const [matched] = await db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.id, current.attemptID),
            ...(proof.pausedBootstrap
              ? [eq(runtimeAttempt.changeId, changeID), eq(runtimeAttempt.state, "paused")]
              : [inArray(runtimeAttempt.state, ["stopped", "paused"])]),
          ),
        );
      if (!matched) return false;
    }
    const confirmed = await db
      .update(changeTable)
      .set({
        sessionStopPending: false,
        meta: query`${changeTable.meta} || jsonb_build_object(
          'sessionStopDispatched', false,
          'sessionLastError', NULL::text
        )`,
        sessionUpdatedAt: query`now()`,
      })
      .where(
        pendingStopSessionPredicate(changeID, {
          stopID: current.stopID,
          matchNullStopID: true,
          attemptID: current.attemptID,
          sessionID: current.sessionID,
          matchSessionID: true,
          requireUnconfirmedNative: proof.unsubmittedBootstrap,
          requireUnconfirmedImplementation: proof.pausedBootstrap,
        }),
      )
      .returning({ id: changeTable.id });
    return confirmed.length === 1;
  });
}

async function confirmUndispatchedStop(
  database: Database,
  changeID: string,
  stopID: string,
): Promise<boolean> {
  const heldLocks = new Map<string, () => void>();
  try {
    return (
      (await database.client.begin((sql) =>
        confirmUndispatchedReviewStopsIn(sql, { changeID, stopID }, heldLocks),
      )) > 0
    );
  } finally {
    for (const release of heldLocks.values()) release();
  }
}

export function createChangeAgentStop(
  database: Database,
  hub: RuntimeHub,
  observeRuntime?: (attemptID: string) => Promise<RuntimeAttemptView | null>,
) {
  const usage = createRecordedOpenCodeUsage(database);

  async function evaluateStopProof(
    changeID: string,
    current: StopCandidate,
    mode: StopConfirmMode,
  ) {
    // A fresh Session cannot receive its prompt before native confirmation
    // is durable. Stop fences late confirmation. With exact compute teardown,
    // an unconfirmed bootstrap therefore has no queued input to cancel.
    const freshBootstrap = isFreshUnconfirmedBootstrap(current);
    const paused =
      freshBootstrap && !current.implementationConfirmed && current.runtimeState === "paused"
        ? await observeRuntime?.(current.attemptID)
        : null;
    const pausedBootstrap = isConfirmedPausedBootstrap(paused, current.attemptID, changeID);
    const unsubmittedBootstrap =
      freshBootstrap && (current.runtimeState === "stopped" || pausedBootstrap);
    // When compute is already suspended or stopped, no OpenCode server is
    // running to interrupt — settle the turn/stop directly on interrupt.
    const offlineSettled =
      mode === "interrupt" &&
      !unsubmittedBootstrap &&
      (current.runtimeState === "stopped" || current.runtimeState === "paused");
    return { unsubmittedBootstrap, pausedBootstrap, offlineSettled };
  }

  return {
    async persist(changeID: string, origin: StopOrigin = "user") {
      const stopID = crypto.randomUUID();
      await withPublishingOrigin(stopID, changeID, origin, async () => {
        // Admission locks Change/Ticket before reading the barrier. Publish it
        // without waiting for any Turn lock: execution locks Turn before Change.
        const target = await database.client.begin((sql) =>
          publishStopBarrierIn(sql, changeID, stopID, origin),
        );
        const targetOrigin = target.stopID ? getPublishingOrigin(target.stopID, changeID) : origin;
        await settleStopTurnIn(database.client, changeID, target, targetOrigin);
        // A writer handoff may already be settling its old Session. An explicit
        // Stop must also cancel the captured new admission, without replacing
        // that original native-input Stop identity.
        if (target.pendingTurnID && target.pendingTurnID !== target.turnID) {
          await settleStopTurnIn(
            database.client,
            changeID,
            { stopID: null, turnID: target.pendingTurnID },
            origin,
          );
        }
      });
    },

    async recordUnconfirmed(
      changeID: string,
      target: { stopID: string; attemptID: string; sessionID: string | null },
    ) {
      // One compact recovery outcome after the observer's finite budget, not
      // persistent polling history. A late observer cannot overwrite a new Stop.
      const current = alias(changeTable, "current");
      await database.db
        .update(changeTable)
        .set({
          meta: query`${changeTable.meta} || jsonb_build_object('sessionLastError', 'Stop remains unconfirmed. The last confirmation check ended without confirmation. ' || CASE
            WHEN ${changeTable.runtimeAttemptId} IS DISTINCT FROM ${changeTable.sessionRuntimeAttemptId}
              OR (${agentTurn.codingRuntimeAttemptId} IS NOT NULL AND ${agentTurn.codingRuntimeAttemptId} <> ${changeTable.sessionRuntimeAttemptId})
              THEN 'The stopped input belongs to a different Workspace generation; its outcome still needs confirmation.'
            WHEN ${runtimeAttempt.state} = 'stopped' AND ${agentTurn.codingRuntimeAttemptId} IS NOT NULL
              THEN 'Stopped compute cannot prove that assigned input was canceled. Restarting alone does not confirm Stop.'
            WHEN ${runtimeAttempt.state} = 'paused' AND ${agentTurn.codingRuntimeAttemptId} IS NOT NULL
              THEN 'Paused compute retains assigned input. A durable Source checkpoint does not confirm its cancellation.'
            WHEN ${changeTable.opencodeSessionId} IS NULL
              THEN 'The OpenCode Session is not yet identifiable; its create outcome still needs confirmation.'
            WHEN ${runtimeAttempt.state} <> 'ready' OR NOT ${hub.connected(target.attemptID)}
              THEN 'Live Workspace status is unavailable; execution and queued input still need confirmation.'
            WHEN NOT COALESCE((${changeTable.meta}->>'sessionStopDispatched')::boolean, false)
              THEN 'Interruption has not been dispatched. A read-only check will not send it.'
            ELSE 'Ordered history has not proved that execution and queued input are settled.'
          END)`,
          sessionUpdatedAt: query`now()`,
        })
        .from(current)
        .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, current.sessionRuntimeAttemptId))
        .leftJoin(agentTurn, eq(agentTurn.id, query`(${current.meta}->>'sessionStopTurnId')::uuid`))
        .where(
          and(
            pendingStopSessionPredicate(changeID, {
              stopID: target.stopID,
              attemptID: target.attemptID,
              sessionID: target.sessionID,
              matchSessionID: true,
            }),
            eq(current.id, changeTable.id),
            eq(runtimeAttempt.id, changeTable.sessionRuntimeAttemptId),
          ),
        );
    },

    async confirm(changeID: string, expectedStopID?: string, mode: StopConfirmMode = "interrupt") {
      const current = await readPendingStopCandidate(database, changeID, expectedStopID);
      if (!current) return true;
      // Recovery fences the captured Turn after a crash between publication
      // and settlement. An in-flight publisher can supply its known origin;
      // recovery without that exact caller context must stay neutral.
      await settleStopTurnIn(
        database.client,
        changeID,
        current,
        getPublishingOrigin(current.stopID, changeID),
      );
      const currentStopID = current.stopID;
      if (currentStopID && (await confirmUndispatchedStop(database, changeID, currentStopID)))
        return true;
      if (current.currentAttemptID !== current.attemptID) return false;
      const proof = await evaluateStopProof(changeID, current, mode);
      if (
        current.runtimeState === "stopped" &&
        current.intentAttemptID &&
        !proof.unsubmittedBootstrap &&
        !proof.offlineSettled
      )
        return false;
      if (current.intentAttemptID && current.intentAttemptID !== current.attemptID) return false;
      if (
        current.runtimeState !== "stopped" &&
        !proof.offlineSettled &&
        !proof.unsubmittedBootstrap
      ) {
        if (!(await dispatchLiveStop(database, hub, usage, changeID, current, mode))) return false;
      }
      if (proof.offlineSettled && current.turnID && current.turnState === "stopped") {
        // Compute is already stopped/paused, so preserve the existing journal
        // and mark any unobserved consumption unknown, never zero.
        await usage.settle(current.turnID, "interrupted");
      }
      return commitStopConfirmation(database, changeID, current, proof);
    },
  };
}
