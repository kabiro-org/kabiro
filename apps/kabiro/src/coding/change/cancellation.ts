import { and, eq, inArray, sql as query } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { changeInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { change as changeTable, runtimeAttempt } from "#db/schema";
import type { RuntimeAttemptView } from "../runtime/types";

type Database = ReturnType<typeof createDatabase>;
type RuntimeController = {
  stop(attemptID: string): Promise<RuntimeAttemptView | null>;
};

export function createChangeCancellation(database: Database, runtime: RuntimeController) {
  const cancellationObservers = new Set<string>();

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

  function observeCancellation(changeID: string) {
    if (cancellationObservers.has(changeID)) return;
    cancellationObservers.add(changeID);
    void (async () => {
      try {
        for (let observation = 0; observation < 360; observation += 1) {
          const rows = await database.db
            .select({
              state: changeTable.state,
              runtimeState: runtimeAttempt.state,
              failure: runtimeAttempt.failure,
            })
            .from(changeTable)
            .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, changeTable.runtimeAttemptId))
            .where(eq(changeTable.id, changeID));
          const current = rows[0];
          if (current?.state !== "cancelling") return;
          if (current.runtimeState === null || current.runtimeState === "stopped") {
            await settleCancellingChange(changeID, {
              state: "cancelled",
              cancelledAt: query`now()`,
            });
            return;
          }
          if (current.runtimeState === "failed" || current.runtimeState === "cleanup-failed") {
            await settleCancellingChange(changeID, {
              state: "failed",
              failure: current.failure ?? "Runtime cleanup failed",
            });
            return;
          }
          await Bun.sleep(1_000);
        }
        await settleCancellingChange(changeID, {
          state: "failed",
          failure: "Change cancellation did not settle",
        });
      } finally {
        cancellationObservers.delete(changeID);
      }
    })();
  }

  async function cancel(changeID: string) {
    const [change] = await database.db
      .update(changeTable)
      .set({
        state: "cancelling",
        cancelRequestedAt: query`now()`,
        version: query`${changeTable.version} + 1`,
        meta: query`CASE
          WHEN (${changeTable.meta}->'branchCreate'->>'state') IN ('pending', 'ambiguous')
          THEN jsonb_set(
            ${changeTable.meta},
            '{branchCreate}',
            (${changeTable.meta}->'branchCreate') || ${JSON.stringify({
              state: "cancelled",
              leaseOwner: null,
              leaseExpiresAt: null,
            })}::jsonb || jsonb_build_object(
              'completedAt', now()::text,
              'updatedAt', now()::text
            )
          )
          ELSE ${changeTable.meta}
        END`,
      })
      .where(
        and(
          eq(changeTable.id, changeID),
          inArray(changeTable.state, ["branch-pending", "starting", "active", "failed"]),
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
    observeCancellation(changeID);
  }

  return { cancel, observeCancellation };
}
