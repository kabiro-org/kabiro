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
                  AND change.writer_state = 'agent' AND (change.meta->>'writerTurnId')::uuid = turn.id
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
  const transport = (
    attemptID: string,
    operation: Record<string, string> & {
      operationId: string;
      action: "git-prepare-commit" | "git-observe-commit" | "git-push";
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
          SELECT operation.id,project.repository_url AS "repositoryURL",
            NULLIF(attempt.meta->'bindingIntent', 'null'::jsonb) AS "nativeIntent" FROM kabiro.change_commit_operation operation
          JOIN kabiro.change change ON change.id = operation.change_id
          JOIN kabiro.project project ON project.id=change.project_id
          JOIN kabiro.agent_turn turn ON turn.id = operation.id AND turn.coding_prompt_id IS NOT NULL
          JOIN kabiro.runtime_attempt attempt ON attempt.id = operation.runtime_attempt_id
          WHERE operation.id = ${operation.operationId} AND operation.source = 'agent'
            AND operation.runtime_attempt_id = ${attemptID} AND change.runtime_attempt_id = ${attemptID}
            AND change.writer_state='agent' AND (change.meta->>'writerTurnId')::uuid=operation.id
            AND attempt.state = 'ready' AND attempt.stop_intended_at IS NULL AND turn.coding_runtime_attempt_id = ${attemptID}
            AND attempt.atespace IS NOT NULL AND attempt.delete_intended_at IS NULL AND attempt.deleted_at IS NULL
            AND change.session_runtime_attempt_id = ${attemptID} AND change.session_active_turn_id = operation.id
            AND change.opencode_session_id = turn.coding_session_id AND change.session_state = 'waiting'
            AND NOT change.session_stop_pending AND (operation.meta->>'expectedParentSha') = ${operation.expectedSha ?? ""}
            AND CASE WHEN COALESCE((operation.meta->>'isMerge')::boolean, false) THEN operation.meta->>'integrationBaseSha' ELSE '' END = ${operation["mergeParentSha"] ?? ""}
            AND operation.state = ${operation.action !== "git-push" ? "commit-intended" : "push-intended"}
            AND (${operation.action !== "git-push"} OR
              (operation.commit_sha = ${operation.commitSha ?? ""} AND (operation.meta->>'branchName') = ${operation.branch ?? ""}))
          FOR SHARE OF attempt,project`;
        if (!current[0])
          throw new CommandError(
            "conflict",
            "Build commit runtime authority changed before dispatch",
          );
        if (operation.action === "git-push") {
          const repository = current[0].repositoryURL;
          const destination = substrateRepositoryCloneURL(repository, current[0].nativeIntent);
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
  return Object.assign(transport, {
    async observeRetainedCheckout(
      attemptID: string,
      operation: {
        operationId: string;
        action: "git-observe-commit";
        expectedSha: string;
        mergeParentSha?: string;
        commitMessage: string;
        authorName: string;
        authorEmail: string;
      },
    ) {
      const [replacement] = await database.client<Array<{ id: string }>>`
        SELECT current.id FROM kabiro.change_commit_operation operation
        JOIN kabiro.runtime_attempt original ON original.id = operation.runtime_attempt_id
        JOIN kabiro.change change ON change.id = operation.change_id
        JOIN kabiro.runtime_attempt current ON current.id = change.runtime_attempt_id
        WHERE operation.id = ${operation.operationId} AND operation.runtime_attempt_id = ${attemptID}
          AND operation.state = 'commit-intended' AND operation.source = 'agent'
          AND original.state IN ('stopped', 'failed') AND original.workspace_id IS NOT NULL
          AND current.workspace_id = original.workspace_id AND current.change_id = operation.change_id
          AND current.project_id = original.project_id AND current.generation > original.generation AND current.state = 'ready'`;
      if (!replacement) return transport(attemptID, operation);
      // A replacement may observe the same durable checkout, never prepare or push
      // under an old generation. The original intent and Session remain immutable.
      return hub.parentOperation(replacement.id, operation, async (send) => {
        const allowed = await turns.validateCommit(operation.operationId, async (sql) => {
          const [current] = await sql<Array<{ id: string }>>`
            SELECT current.id FROM kabiro.change_commit_operation operation
            JOIN kabiro.change change ON change.id = operation.change_id
            JOIN kabiro.agent_turn turn ON turn.id = operation.id AND turn.coding_prompt_id IS NOT NULL
            JOIN kabiro.runtime_attempt original ON original.id = operation.runtime_attempt_id
            JOIN kabiro.runtime_attempt current ON current.id = change.runtime_attempt_id
            WHERE operation.id = ${operation.operationId} AND operation.runtime_attempt_id = ${attemptID}
              AND operation.source = 'agent' AND operation.state = 'commit-intended' AND (operation.meta->>'expectedParentSha') = ${operation.expectedSha}
              AND CASE WHEN COALESCE((operation.meta->>'isMerge')::boolean, false) THEN operation.meta->>'integrationBaseSha' ELSE '' END = ${operation.mergeParentSha ?? ""}
              AND change.session_active_turn_id = operation.id AND change.session_state = 'waiting' AND NOT change.session_stop_pending
              AND change.session_runtime_attempt_id = original.id AND turn.coding_runtime_attempt_id = original.id
              AND change.opencode_session_id = turn.coding_session_id AND original.state IN ('stopped', 'failed')
              AND original.workspace_id IS NOT NULL AND current.workspace_id = original.workspace_id
              AND current.id = ${replacement.id} AND current.state = 'ready' AND current.generation > original.generation
              AND current.change_id = operation.change_id AND current.project_id = original.project_id`;
          if (!current)
            throw new CommandError(
              "conflict",
              "Retained checkout observation authority changed before dispatch",
            );
          send();
        });
        if (!allowed)
          throw new CommandError(
            "conflict",
            "Retained checkout approval changed before observation",
          );
      });
    },
  });
}
