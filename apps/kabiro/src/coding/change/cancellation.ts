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

export function createChangeCancellation(database: Database, runtime: RuntimeController) {
  async function settleCancellingChange(
    changeID: string,
    values:
      | { state: "cancelled"; cancelledAt: ReturnType<typeof query> }
      | { state: "failed"; failure: string },
  ) {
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
    if (current.runtimeState === null || current.runtimeState === "stopped") {
      await settleCancellingChange(changeID, { state: "cancelled", cancelledAt: query`now()` });
    } else if (current.runtimeState === "failed") {
      await settleCancellingChange(changeID, {
        state: "failed",
        failure: current.failure ?? "Runtime cleanup failed",
      });
    } else {
      await settleCancellingChange(changeID, {
        state: "failed",
        failure: "Change cancellation did not settle",
      });
    }
  }

  function recoverCancellation(changeID: string, attemptID: string | null) {
    void (async () => {
      try {
        if (attemptID) await runtime.stop(attemptID);
      } catch (cause) {
        reportFailure("Cancelled change runtime stop")(cause);
      }
      await settleCancellation(changeID).catch(reportFailure("Cancelled change settlement"));
    })();
  }

  async function cancel(changeID: string) {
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
    if (change.attemptID) await runtime.stop(change.attemptID);
    await settleCancellation(changeID);
  }

  return { cancel, recoverCancellation };
}
