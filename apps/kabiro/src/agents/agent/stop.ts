import { and, eq, inArray, isNotNull, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  agentTurnInvalidationEvents,
  notifyChangeById,
  notifyInvalidation,
} from "#db/invalidation";
import { agentTurn, change as changeTable, runtimeAttempt } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import { createRecordedOpenCodeUsage } from "../../platform/usage/record-opencode";
import { CommandError } from "../../shared/command-error";
import {
  cancelQueuedOpenCodeInput,
  createAttemptOpenCodeClient,
  interruptOpenCodeSession,
} from "./opencode-adapter";

type Database = ReturnType<typeof createDatabase>;
type StopOrigin = "user" | "authority-loss";

const ACTIVE_TURN_STATES = ["pending", "dispatching", "running"] as const;
const stopOutcomeSummary = (origin?: StopOrigin) =>
  origin === "user"
    ? "Stopped by the user"
    : origin === "authority-loss"
      ? "Stopped because execution authority could not be renewed"
      : "Execution stopped";

export async function requireStoppedAgentInputsIn(db: DbExecutor, attemptID: string) {
  const [unsettled] = await db.execute<{ id: string }>(query`
    SELECT attempt.id FROM kabiro.runtime_attempt attempt
    WHERE attempt.id = ${attemptID} AND attempt.change_id IS NOT NULL AND (
      EXISTS(SELECT 1 FROM kabiro.agent_turn turn
        WHERE turn.change_id = attempt.change_id AND turn.state IN ('pending','dispatching','running'))
      OR EXISTS(SELECT 1 FROM kabiro.change session
        WHERE session.id = attempt.change_id AND session.session_runtime_attempt_id = attempt.id
          AND session.session_state IS NOT NULL
          AND session.session_state NOT IN ('committed','stopped'))
    )`);
  if (unsettled) {
    throw new CommandError(
      "conflict",
      "Confirm the current Coding input and queued work before stopping compute. The original Actor and Source were retained.",
    );
  }
}

export function createChangeAgentStop(database: Database, hub: RuntimeHub) {
  const usage = createRecordedOpenCodeUsage(database);

  async function settleActiveTurns(db: DbExecutor, changeID: string, origin?: StopOrigin) {
    const stopped = await db
      .update(agentTurn)
      .set({
        state: "stopped",
        outcomeSummary: stopOutcomeSummary(origin),
        updatedAt: query`now()`,
      })
      .where(
        and(eq(agentTurn.changeId, changeID), inArray(agentTurn.state, [...ACTIVE_TURN_STATES])),
      )
      .returning();
    for (const turn of stopped) await notifyInvalidation(db, agentTurnInvalidationEvents(turn));
    return stopped.some((turn) => !(turn.authority as { review?: unknown } | null)?.review);
  }

  return {
    async persist(changeID: string, origin: StopOrigin = "user") {
      await database.db.transaction(async (tx) => {
        const stoppedCoding = await settleActiveTurns(tx, changeID, origin);
        if (stoppedCoding) {
          await tx
            .update(changeTable)
            .set({ submittedCommitSha: null })
            .where(and(eq(changeTable.id, changeID), isNotNull(changeTable.submittedCommitSha)));
        }
        const [updated] = await tx
          .update(changeTable)
          .set({
            sessionState: "stopped",
            sessionUpdatedAt: query`now()`,
            submittedCommitSha: query`CASE
              WHEN ${stoppedCoding} THEN NULL
              WHEN ${changeTable.sessionState} = 'waiting'
                AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn wt
                  WHERE wt.id = ${changeTable.sessionActiveTurnId}
                    AND wt.meta->>'emptyCommitSummary' IS NOT NULL) THEN NULL
              ELSE ${changeTable.submittedCommitSha}
            END`,
            meta: query`${changeTable.meta} || jsonb_build_object('sessionActiveInboxId', NULL::text, 'sessionLastError', NULL::text)`,
          })
          .where(and(eq(changeTable.id, changeID), isNotNull(changeTable.sessionState)))
          .returning({ id: changeTable.id });
        if (updated || stoppedCoding) await notifyChangeById(tx, changeID);
      });
    },

    async confirm(changeID: string) {
      const [current] = await database.db
        .select({
          attemptID: runtimeAttempt.id,
          sessionID: changeTable.opencodeSessionId,
          sessionState: changeTable.sessionState,
          runtimeState: runtimeAttempt.state,
          turnID: changeTable.sessionActiveTurnId,
          promptID: agentTurn.codingPromptId,
          turnState: agentTurn.state,
        })
        .from(changeTable)
        .innerJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.sessionRuntimeAttemptId))
        .leftJoin(agentTurn, eq(agentTurn.id, changeTable.sessionActiveTurnId))
        .where(eq(changeTable.id, changeID));

      if (current?.sessionState !== "stopped") return;
      const stoppedCoding = await settleActiveTurns(database.db, changeID);
      if (stoppedCoding) {
        await database.db
          .update(changeTable)
          .set({ submittedCommitSha: null })
          .where(and(eq(changeTable.id, changeID), isNotNull(changeTable.submittedCommitSha)));
        await notifyChangeById(database.db, changeID);
      }
      if (
        current.sessionID &&
        current.runtimeState === "ready" &&
        hub.connected(current.attemptID)
      ) {
        const client = createAttemptOpenCodeClient(hub, current.attemptID);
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
    },
  };
}

type BuildSandboxObservation = {
  active: boolean;
  runtimeAttemptID: string | null;
  runtimeState: string | null;
};

export async function waitForBuildSandbox(
  attemptID: string,
  observe: () => Promise<BuildSandboxObservation>,
  closed: () => boolean,
  wait:
    | (() => Promise<unknown>)
    | { hub: Pick<RuntimeHub, "waitForUpdate">; signal?: AbortSignal; timeoutMS?: number } = () =>
    Bun.sleep(1_000),
) {
  const waitOnce =
    typeof wait === "function"
      ? wait
      : () => wait.hub.waitForUpdate(attemptID, wait.timeoutMS ?? 1_000, wait.signal);
  while (!closed()) {
    const current = await observe();
    if (!current.active) throw new CommandError("conflict", "Implementation startup was stopped");
    if (current.runtimeAttemptID !== attemptID)
      throw new CommandError(
        "conflict",
        "The recorded Sandbox generation changed before Build dispatch",
      );
    if (current.runtimeState === "ready")
      return { runtimeAttemptID: attemptID, runtimeState: "ready" as const };
    if (["failed", "stopped"].includes(current.runtimeState ?? ""))
      throw new Error("Ticket Sandbox failed before OpenCode became ready");
    await waitOnce();
  }
  throw new CommandError("conflict", "Implementation startup was stopped");
}

export type CodingRuntimeShutdown = (attemptID: string) => Promise<void>;

export function createCodingRuntimeShutdown(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  usage: Pick<
    ReturnType<typeof createRecordedOpenCodeUsage>,
    "drainAttempt" | "markUnavailable"
  > = createRecordedOpenCodeUsage(database),
): CodingRuntimeShutdown {
  return async (attemptID) => {
    if (hub.connected(attemptID)) {
      try {
        const client = createAttemptOpenCodeClient(hub, attemptID);
        await usage.drainAttempt(attemptID, client);
        return;
      } catch {
        // Missing or unreadable logs retain unknown coverage, never zero usage.
      }
    }
    await usage.markUnavailable(attemptID);
  };
}
