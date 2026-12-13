import { and, eq, isNotNull, isNull, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { agentTurn, change, project, runtimeAttempt } from "#db/schema";
import { substrateRepositoryCloneURL } from "#domain/runtime";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import {
  activeBuildTurnPredicate,
  assertActiveBuildTurnIn,
  LIVE_TURN_STATES,
} from "../turn-authority/api";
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
              await assertActiveBuildTurnIn(sql, {
                turnID,
                attemptID,
                ownerToken,
                turnStates: LIVE_TURN_STATES,
                sessionStates: ["starting", "working", "failed"],
                requireLiveLeaseWindow: true,
                errorMessage: "Build runtime authority changed before dispatch",
              });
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
        const turn = alias(agentTurn, "turn");
        const lockedChange = alias(change, "change");
        const lockedProject = alias(project, "project");
        const attempt = alias(runtimeAttempt, "attempt");
        const [current] = await drizzleTransaction(sql)
          .select({
            id: turn.id,
            repositoryURL: lockedProject.repositoryUrl,
            nativeIntent: query<unknown>`NULLIF(${attempt.meta}->'bindingIntent', 'null'::jsonb)`,
          })
          .from(turn)
          .innerJoin(lockedChange, eq(lockedChange.id, turn.changeId))
          .innerJoin(lockedProject, eq(lockedProject.id, lockedChange.projectId))
          .innerJoin(attempt, eq(attempt.id, lockedChange.runtimeAttemptId))
          .where(
            and(
              activeBuildTurnPredicate({
                turnID: operation.operationId,
                attemptID,
                sessionStates: ["waiting"],
                tables: { turn, change: lockedChange, attempt },
              }),
              isNotNull(attempt.atespace),
              isNull(attempt.deletedAt),
              query`COALESCE(${lockedChange.headSha}, ${lockedChange.baseSha}) = ${operation.expectedSha ?? ""}`,
              operation.action === "git-push"
                ? eq(lockedChange.branchName, operation.branch ?? "")
                : undefined,
            ),
          )
          .for("share", { of: [attempt, lockedProject] });
        if (!current)
          throw new CommandError(
            "conflict",
            "Build commit runtime authority changed before dispatch",
          );
        if (operation.action === "git-push") {
          const destination = substrateRepositoryCloneURL(
            current.repositoryURL,
            current.nativeIntent,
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
