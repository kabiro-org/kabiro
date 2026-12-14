import { and, eq, inArray } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn, change } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { LIVE_TURN_STATES } from "../turn-authority/api";

// Trust internal mTLS between Kabiro and Substrate; authorize once at command entry.
export function createChangeAgentTransport(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  attemptID: string,
  turnID: string,
  _ownerToken: string,
) {
  return async (request: Request, path: string) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      const [active] = await database.db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .innerJoin(change, eq(change.id, agentTurn.changeId))
        .where(
          and(
            eq(agentTurn.id, turnID),
            inArray(agentTurn.state, LIVE_TURN_STATES),
            eq(change.sessionActiveTurnId, turnID),
            eq(change.sessionStopPending, false),
          ),
        );
      if (!active) throw new CommandError("conflict", "Build authority changed before dispatch");
    }
    return hub.request(attemptID, "agent", request, path);
  };
}

export function createAgentCommitTransport(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
) {
  return async (
    attemptID: string,
    operation: Record<string, string> & {
      operationId: string;
      action: "git-prepare-commit" | "git-push";
      expectedSha: string;
      commitSha?: string;
      branch?: string;
    },
  ) => {
    const [active] = await database.db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .innerJoin(change, eq(change.id, agentTurn.changeId))
      .where(
        and(
          eq(agentTurn.id, operation.operationId),
          eq(agentTurn.state, "completed"),
          eq(change.sessionActiveTurnId, operation.operationId),
          eq(change.sessionState, "waiting"),
          eq(change.sessionStopPending, false),
        ),
      );
    if (!active)
      throw new CommandError("conflict", "Build commit authority changed before dispatch");
    return hub.parentOperation(attemptID, operation);
  };
}
