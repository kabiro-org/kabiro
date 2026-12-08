import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql as query,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  changeCommitOperation,
  operation as operationTable,
  project,
  reviewFeedback,
  ticket,
} from "#db/schema";
import { currentPromotionSubquery } from "./current-promotion";

export function createDeliveryCoordination(database: ReturnType<typeof createDatabase>) {
  // Both queue operations retain the same unsettled merge/promotion fence.
  const mergeOp = alias(operationTable, "merge_op");
  const unsettledPromotionFor = (
    op: typeof operationTable | typeof mergeOp,
    promotionState: ReturnType<typeof currentPromotionSubquery>["state"],
  ) =>
    and(
      eq(op.kind, "delivery.merge"),
      eq(op.scopeType, "change"),
      ne(op.state, "failed"),
      or(ne(op.state, "succeeded"), isNull(promotionState), ne(promotionState, "succeeded")),
    );
  return {
    async claim(projectID: string, changeID: string) {
      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [slot] = await db
          .select({ changeID: project.deliveryQueueChangeId })
          .from(project)
          .where(eq(project.id, projectID))
          .for("update");
        if (!slot) return false;
        const currentPromotion = currentPromotionSubquery(db);
        const [promotion] = await db
          .select({ changeID: change.id })
          .from(operationTable)
          .innerJoin(change, eq(query<string>`${change.id}::text`, operationTable.scopeId))
          .leftJoin(currentPromotion, eq(currentPromotion.changeId, change.id))
          .where(
            and(
              eq(change.projectId, projectID),
              unsettledPromotionFor(operationTable, currentPromotion.state),
            ),
          )
          .orderBy(operationTable.id)
          .limit(1);
        if (promotion && promotion.changeID !== changeID) return false;
        if (slot.changeID && slot.changeID !== changeID) {
          const [blocked] = await db
            .select({ id: change.id })
            .from(change)
            .innerJoin(ticket, eq(ticket.id, change.ticketId))
            .leftJoin(agentTurn, eq(agentTurn.id, change.sessionActiveTurnId))
            .where(
              and(
                eq(change.id, slot.changeID),
                or(
                  inArray(change.state, ["cancelled", "cancelling", "failed", "delivered"]),
                  isNotNull(ticket.trashedAt),
                  eq(
                    query<string | null>`${change.meta}->>'deliveryWaitingSha'`,
                    db
                      .select({ sha: changeCommitOperation.commitSha })
                      .from(changeCommitOperation)
                      .where(
                        and(
                          eq(changeCommitOperation.changeId, change.id),
                          eq(changeCommitOperation.state, "succeeded"),
                        ),
                      )
                      .orderBy(desc(changeCommitOperation.sequence))
                      .limit(1),
                  ),
                  eq(change.sessionStopPending, true),
                  inArray(change.sessionState, ["failed", "stopped", "waiting"]),
                  and(
                    inArray(change.sessionState, ["starting", "working"]),
                    query`${agentTurn.authority}->'review' IS NULL`,
                  ),
                  inArray(change.writerState, ["human", "handoff"]),
                  exists(
                    db
                      .select({ id: reviewFeedback.id })
                      .from(reviewFeedback)
                      .where(
                        and(
                          eq(reviewFeedback.changeId, change.id),
                          eq(reviewFeedback.kind, "thread"),
                          ne(reviewFeedback.state, "resolved"),
                        ),
                      ),
                  ),
                ),
              ),
            );
          if (!blocked) return false;
        }
        await db
          .update(project)
          .set({
            deliveryQueueChangeId: changeID,
            updatedAt: query`now()`,
          })
          .where(
            and(
              eq(project.id, projectID),
              query`${project.deliveryQueueChangeId} IS DISTINCT FROM ${changeID}`,
            ),
          );
        return true;
      });
    },
    async release(changeID: string) {
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [slot] = await db
          .select({ projectID: project.id })
          .from(project)
          .where(eq(project.deliveryQueueChangeId, changeID))
          .for("update");
        if (!slot) return;
        // A concurrent approval can persist its merge intent while this waits.
        // Check that intent in a fresh statement after acquiring the slot.
        const currentPromotion = currentPromotionSubquery(db);
        await db
          .update(project)
          .set({
            deliveryQueueChangeId: null,
            updatedAt: query`now()`,
          })
          .where(
            and(
              eq(project.id, slot.projectID),
              eq(project.deliveryQueueChangeId, changeID),
              notExists(
                db
                  .select({ id: mergeOp.id })
                  .from(mergeOp)
                  .leftJoin(
                    currentPromotion,
                    eq(query<string>`${currentPromotion.changeId}::text`, mergeOp.scopeId),
                  )
                  .where(
                    and(
                      eq(mergeOp.scopeId, changeID),
                      unsettledPromotionFor(mergeOp, currentPromotion.state),
                    ),
                  ),
              ),
            ),
          );
      });
    },
  };
}
