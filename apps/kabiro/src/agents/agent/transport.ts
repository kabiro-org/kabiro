import { and, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { agentTurn, change } from "#db/schema";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";

// Trust internal mTLS between Kabiro and Substrate; authorize once at command entry.
export function createChangeAgentTransport(
  _database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  attemptID: string,
  _turnID: string,
  _ownerToken: string,
) {
  return (request: Request, path: string) => hub.request(attemptID, "agent", request, path);
}

export function createAgentCommitTransport(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
) {
  return async (
    attemptID: string,
    operation: Record<string, string> & {
      operationId: string;
      action: "git-prepare-commit" | "git-prepare-integration" | "git-push";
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
        ),
      );
    if (!active)
      throw new CommandError("conflict", "Build commit authority changed before dispatch");
    return hub.parentOperation(attemptID, operation);
  };
}
