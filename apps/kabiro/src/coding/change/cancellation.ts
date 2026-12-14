import { and, eq, inArray, sql as query } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { changeInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { change as changeTable, runtimeAttempt } from "#db/schema";
import { reportFailure } from "../../platform/server/failure-log";
import type { RuntimeAttemptView } from "../runtime/types";

type Database = ReturnType<typeof createDatabase>;
type RuntimeController = {
  stop(attemptID: string): Promise<RuntimeAttemptView | null>;
};

export async function stopChangeWork(tasks: Array<Promise<unknown>>): Promise<void> {
  const settled = await Promise.allSettled(tasks);
  const failed = settled.find((item) => item.status === "rejected");
  if (failed) throw failed.reason;
}

export function createChangeCancellation(database: Database, runtime: RuntimeController) {
  async function settleCancellation(changeID: string) {
    const [current] = await database.db
      .select({
        state: changeTable.state,
        runtimeState: runtimeAttempt.state,
        failure: runtimeAttempt.failure,
      })
      .from(changeTable)
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
      .where(eq(changeTable.id, changeID));
    if (current?.state !== "cancelling") return;
    const values =
      current.runtimeState === null || current.runtimeState === "stopped"
        ? { state: "cancelled" as const, cancelledAt: query`now()` }
        : {
            state: "failed" as const,
            failure:
              current.runtimeState === "failed"
                ? (current.failure ?? "Runtime cleanup failed")
                : "Change cancellation did not settle",
          };
    const [updated] = await database.db
      .update(changeTable)
      .set({ ...values, version: query`${changeTable.version} + 1` })
      .where(and(eq(changeTable.id, changeID), eq(changeTable.state, "cancelling")))
      .returning({ projectId: changeTable.projectId, ticketId: changeTable.ticketId });
    if (updated) {
      await notifyInvalidation(
        database.db,
        changeInvalidationEvents({
          projectId: updated.projectId,
          changeId: changeID,
          ticketId: updated.ticketId,
        }),
      );
    }
  }

  return {
    recoverCancellation(changeID: string, attemptID: string | null) {
      void stopChangeWork(attemptID ? [runtime.stop(attemptID)] : [])
        .catch(reportFailure("Cancelled change runtime stop"))
        .then(() => settleCancellation(changeID))
        .catch(reportFailure("Cancelled change settlement"));
    },
    async cancel(changeID: string) {
      const [change] = await database.db
        .update(changeTable)
        .set({
          state: "cancelling",
          cancelRequestedAt: query`now()`,
          version: query`${changeTable.version} + 1`,
        })
        .where(
          and(
            eq(changeTable.id, changeID),
            inArray(changeTable.state, ["starting", "active", "failed"]),
          ),
        )
        .returning({
          attemptID: changeTable.runtimeAttemptId,
          projectId: changeTable.projectId,
          ticketId: changeTable.ticketId,
        });
      if (!change) return;
      await notifyInvalidation(
        database.db,
        changeInvalidationEvents({
          projectId: change.projectId,
          changeId: changeID,
          ticketId: change.ticketId,
        }),
      );
      if (change.attemptID) await stopChangeWork([runtime.stop(change.attemptID)]);
      await settleCancellation(changeID);
    },
  };
}
