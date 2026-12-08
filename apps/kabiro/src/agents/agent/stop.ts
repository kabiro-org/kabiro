import { and, eq, inArray, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { drizzleTransaction } from "#db/client";
import { agentTurn, change as changeTable, runtimeAttempt } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import type { RuntimeAttemptView } from "../../coding/runtime/types";
import { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import {
  cancelQueuedOpenCodeInput,
  confirmEmptyOpenCodeSession,
  confirmSettledOpenCodeInput,
  createOpenCodeClient,
  interruptOpenCodeSession,
} from "./opencode-adapter";
import {
  confirmUndispatchedReviewStopsIn,
  type Database,
  getPublishingOrigin,
  isConfirmedPausedBootstrap,
  isFreshUnconfirmedBootstrap,
  type PendingWriterHandoff,
  pendingStopSessionPredicate,
  publishStopBarrierIn,
  type StopCandidate,
  type StopConfirmationProof,
  type StopConfirmMode,
  type StopOrigin,
  settleStopTurnIn,
  withPublishingOrigin,
} from "./stop-state";
import { createStopTransport } from "./stop-transport";

export {
  confirmUndispatchedReviewStopsIn,
  type PendingWriterHandoff,
  requirePendingWriterHandoffIn,
  requireStoppedAgentInputsIn,
} from "./stop-state";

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
    async persist(changeID: string, handoff?: PendingWriterHandoff, origin: StopOrigin = "user") {
      const stopID = crypto.randomUUID();
      await withPublishingOrigin(stopID, changeID, origin, async () => {
        // Admission locks Change/Ticket before reading the barrier. Publish it
        // without waiting for any Turn lock: execution locks Turn before Change.
        const target = await database.client.begin((sql) =>
          publishStopBarrierIn(sql, changeID, stopID, origin, handoff),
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
      if (
        currentStopID &&
        (await database.client.begin((sql) =>
          confirmUndispatchedReviewStopsIn(sql, { changeID, stopID: currentStopID }),
        ))
      )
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
