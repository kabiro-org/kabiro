import { and, eq, inArray, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurnInvalidationEvents,
  notifyChangeById,
  notifyInvalidation,
} from "#db/invalidation";
import { agentTurn, change as changeTable, runtimeAttempt } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import { CommandError } from "../../shared/command-error";
import { opencode } from "./controller-types";
import { cancelQueuedOpenCodeInput, interruptOpenCodeSession } from "./opencode-adapter";

type Database = ReturnType<typeof createDatabase>;
type SqlExecutor = Database["client"] | DatabaseTransaction;
type StopOrigin = "user" | "authority-loss";

const ACTIVE_TURN_STATES = ["pending", "dispatching", "running"] as const;
const stopOutcomeSummary = (origin?: StopOrigin) =>
  origin === "user"
    ? "Stopped by the user"
    : origin === "authority-loss"
      ? "Stopped because execution authority could not be renewed"
      : "Execution stopped";

export async function requireStoppedAgentInputsIn(sql: SqlExecutor, attemptID: string) {
  const [unsettled] = await sql`
    SELECT attempt.id FROM kabiro.runtime_attempt attempt
    WHERE attempt.id = ${attemptID} AND attempt.change_id IS NOT NULL AND (
      EXISTS(SELECT 1 FROM kabiro.agent_turn turn
        WHERE turn.change_id = attempt.change_id AND turn.state IN ('pending','dispatching','running'))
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

export function createChangeAgentStop(database: Database, hub: RuntimeHub) {
  const usage = createRecordedOpenCodeUsage(database);

  async function settleActiveTurns(sql: SqlExecutor, changeID: string, origin?: StopOrigin) {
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
        and(eq(agentTurn.changeId, changeID), inArray(agentTurn.state, [...ACTIVE_TURN_STATES])),
      )
      .returning();
    for (const turn of stopped) await notifyInvalidation(sql, agentTurnInvalidationEvents(turn));
  }

  return {
    async persist(changeID: string, origin: StopOrigin = "user") {
      await database.client.begin(async (sql) => {
        await settleActiveTurns(sql, changeID, origin);
        const [updated] = await drizzleTransaction(sql)
          .update(changeTable)
          .set({
            sessionState: "stopped",
            sessionStopPending: false,
            sessionUpdatedAt: query`now()`,
            meta: query`${changeTable.meta} || jsonb_build_object('sessionActiveInboxId', NULL::text, 'sessionLastError', NULL::text, 'sessionStopDispatched', false)`,
          })
          .where(and(eq(changeTable.id, changeID), query`${changeTable.sessionState} IS NOT NULL`))
          .returning({ id: changeTable.id });
        if (updated) await notifyChangeById(sql, changeID);
      });
    },

    async confirm(changeID: string) {
      const [current] = await database.db
        .select({
          attemptID: runtimeAttempt.id,
          sessionID: changeTable.opencodeSessionId,
          sessionState: changeTable.sessionState,
          runtimeState: runtimeAttempt.state,
          stopPending: changeTable.sessionStopPending,
          turnID: changeTable.sessionActiveTurnId,
          promptID: agentTurn.codingPromptId,
          turnState: agentTurn.state,
        })
        .from(changeTable)
        .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.sessionRuntimeAttemptId))
        .leftJoin(agentTurn, eq(agentTurn.id, changeTable.sessionActiveTurnId))
        .where(eq(changeTable.id, changeID));

      if (!current) return true;
      // Never touch a newly admitted/resumed turn whose sessionState moved past "stopped".
      if (current.sessionState !== "stopped" && !current.stopPending) return true;
      await settleActiveTurns(database.client, changeID);
      if (current.stopPending) {
        await database.db
          .update(changeTable)
          .set({
            sessionStopPending: false,
            sessionUpdatedAt: query`now()`,
            meta: query`${changeTable.meta} || jsonb_build_object('sessionStopDispatched', false, 'sessionLastError', NULL::text)`,
          })
          .where(eq(changeTable.id, changeID));
        await notifyChangeById(database.db, changeID);
      }
      if (
        current.sessionID &&
        current.runtimeState === "ready" &&
        hub.connected(current.attemptID)
      ) {
        const client = opencode(hub, current.attemptID);
        try {
          const res = await interruptOpenCodeSession(client, current.sessionID);
          if (res !== "absent" && current.promptID) {
            await cancelQueuedOpenCodeInput(client, current.sessionID, current.promptID).catch(
              () => {},
            );
          }
          if (current.turnID && current.turnState === "stopped" && res !== "absent") {
            await usage.drain(current.turnID, client, current.sessionID).catch(() => {});
          }
        } catch {
          // Best-effort live interrupt; durable state is already settled as stopped.
        }
      }
      if (current.turnID && current.turnState === "stopped") {
        await usage.settle(current.turnID, "interrupted").catch(() => {});
      }
      return true;
    },
  };
}
