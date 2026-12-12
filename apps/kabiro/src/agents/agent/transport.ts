import { and, eq, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { change, runtimeAttempt } from "#db/schema";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { createAgentTurnStore } from "./turn-store";

// Recovery may confirm Stop while its original dispatcher is still awaiting a
// connection/body. Serialize the actual send with that exact pending Stop.
export function createStopTransport(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  target: { changeID: string; stopID: string; attemptID: string; sessionID: string },
) {
  return (request: Request, path: string) =>
    hub.request(
      target.attemptID,
      "agent",
      request,
      path,
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : async (send) => {
            await database.client.begin(async (sql) => {
              const lockedChange = alias(change, "change");
              const attempt = alias(runtimeAttempt, "attempt");
              const current = await drizzleTransaction(sql)
                .select({ id: lockedChange.id })
                .from(lockedChange)
                .innerJoin(attempt, eq(attempt.id, lockedChange.sessionRuntimeAttemptId))
                .where(
                  and(
                    eq(lockedChange.id, target.changeID),
                    eq(lockedChange.sessionState, "stopped"),
                    eq(lockedChange.sessionStopPending, true),
                    query`COALESCE((${lockedChange.meta}->>'sessionStopDispatched')::boolean, false)`,
                    query`(${lockedChange.meta}->>'sessionStopId')::uuid = ${target.stopID}::uuid`,
                    eq(lockedChange.sessionRuntimeAttemptId, target.attemptID),
                    eq(lockedChange.runtimeAttemptId, target.attemptID),
                    eq(lockedChange.opencodeSessionId, target.sessionID),
                    eq(attempt.state, "ready"),
                  ),
                )
                .for("update", { of: lockedChange });
              if (!current[0])
                throw new CommandError("conflict", "Stop authority changed before dispatch");
              send();
            });
          },
    );
}

// Kabiro serializes the frame send with persisted Stop, not the HTTP response.
// The Connector then retains that order through admission and control loss.
export function createChangeAgentTransport(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  attemptID: string,
  turnID: string,
  ownerToken: string,
) {
  const turns = createAgentTurnStore(database);
  return (request: Request, path: string) =>
    hub.request(
      attemptID,
      "agent",
      request,
      path,
      request.method === "GET" || request.method === "HEAD"
        ? undefined
        : async (send) => {
            const allowed = await turns.validateExecution(turnID, ownerToken, async (sql) => {
              const queryStarted = performance.now();
              const current = await sql<Array<{ id: string; leaseRemainingMS: number }>>`
                SELECT turn.id AS id,
                  EXTRACT(EPOCH FROM (turn.owner_expires_at - clock_timestamp()))::float8 * 1000 AS "leaseRemainingMS"
                FROM kabiro.agent_turn turn
                JOIN kabiro.change change ON change.id = turn.change_id
                JOIN kabiro.runtime_attempt attempt ON attempt.id = turn.coding_runtime_attempt_id
                WHERE turn.id = ${turnID} AND turn.coding_prompt_id IS NOT NULL
                  AND turn.coding_runtime_attempt_id = ${attemptID}
                  AND turn.owner_token = ${ownerToken} AND turn.owner_expires_at > clock_timestamp()
                  AND turn.state IN ('pending', 'dispatching', 'running')
                  AND change.runtime_attempt_id = ${attemptID} AND attempt.state = 'ready'
                  AND change.session_runtime_attempt_id = ${attemptID} AND change.session_active_turn_id = ${turnID}
                  AND change.opencode_session_id = turn.coding_session_id
                  AND change.session_state IN ('starting', 'working', 'failed') AND NOT change.session_stop_pending`;
              // Include SQL/result delivery time conservatively. This uses the
              // database lease clock without assuming the app clock matches it.
              if (!current[0] || performance.now() - queryStarted >= current[0].leaseRemainingMS)
                throw new CommandError(
                  "conflict",
                  "Build runtime authority changed before dispatch",
                );
              send();
            });
            if (!allowed)
              throw new CommandError("conflict", "Build authority changed before dispatch");
          },
    );
}

// Serialize only the frame send with Stop, approval/mode and runtime changes.
// The upstream response must never keep the authority locks or pool connection.
export function createAgentCommitTransport(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
) {
  const turns = createAgentTurnStore(database);
  return (
    attemptID: string,
    operation: Record<string, string> & {
      operationId: string;
      action: "git-prepare-commit" | "git-push";
      expectedSha: string;
      commitSha?: string;
      branch?: string;
    },
  ) =>
    hub.parentOperation(attemptID, operation, async (send) => {
      const allowed = await turns.validateCommit(operation.operationId, async (sql) => {
        const current = await sql<
          Array<{ id: string; repositoryURL: string; nativeIntent: unknown }>
        >`
          SELECT turn.id, project.repository_url AS "repositoryURL",
            NULLIF(attempt.meta->'bindingIntent', 'null'::jsonb) AS "nativeIntent"
          FROM kabiro.agent_turn turn
          JOIN kabiro.change change ON change.id = turn.change_id
          JOIN kabiro.project project ON project.id = change.project_id
          JOIN kabiro.runtime_attempt attempt ON attempt.id = change.runtime_attempt_id
          WHERE turn.id = ${operation.operationId} AND turn.coding_prompt_id IS NOT NULL
            AND turn.coding_runtime_attempt_id = ${attemptID} AND change.runtime_attempt_id = ${attemptID}
            AND attempt.state = 'ready' AND attempt.stop_intended_at IS NULL
            AND attempt.atespace IS NOT NULL AND attempt.delete_intended_at IS NULL AND attempt.deleted_at IS NULL
            AND change.session_runtime_attempt_id = ${attemptID} AND change.session_active_turn_id = turn.id
            AND change.opencode_session_id = turn.coding_session_id AND change.session_state = 'waiting'
            AND NOT change.session_stop_pending
            AND COALESCE(change.head_sha, change.base_sha) = ${operation.expectedSha ?? ""}
            AND (${operation.action !== "git-push"} OR change.branch_name = ${operation.branch ?? ""})
          FOR SHARE OF attempt, project`;
        if (!current[0])
          throw new CommandError(
            "conflict",
            "Build commit runtime authority changed before dispatch",
          );
        if (operation.action === "git-push") {
          const destination = substrateRepositoryCloneURL(
            current[0].repositoryURL,
            current[0].nativeIntent,
          );
          if (operation["repositoryURL"] !== destination)
            throw new CommandError(
              "conflict",
              "Build push destination no longer matches its Project",
            );
        }
        send();
      });
      if (!allowed)
        throw new CommandError("conflict", "Build commit authority changed before dispatch");
    });
}
