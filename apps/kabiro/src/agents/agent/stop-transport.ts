import { and, eq, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { change, runtimeAttempt } from "#db/schema";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../../coding/runtime/api";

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
