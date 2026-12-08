import { desc } from "drizzle-orm";
import type { createDatabase, drizzleTransaction } from "#db/client";
import { stagingPromotion } from "#db/schema";

type PromotionQueryDB = Pick<
  ReturnType<typeof createDatabase>["db"] | ReturnType<typeof drizzleTransaction>,
  "selectDistinctOn"
>;

export function currentPromotionSubquery(db: PromotionQueryDB, aliasName = "promotion") {
  return db
    .selectDistinctOn([stagingPromotion.changeId], {
      id: stagingPromotion.id,
      changeId: stagingPromotion.changeId,
      projectId: stagingPromotion.projectId,
      commitSha: stagingPromotion.commitSha,
      previousRuntimeAttemptId: stagingPromotion.previousRuntimeAttemptId,
      replacementRuntimeAttemptId: stagingPromotion.replacementRuntimeAttemptId,
      state: stagingPromotion.state,
      lastError: stagingPromotion.lastError,
      requestedAt: stagingPromotion.requestedAt,
      updatedAt: stagingPromotion.updatedAt,
      completedAt: stagingPromotion.completedAt,
      ordinal: stagingPromotion.ordinal,
      supersedesId: stagingPromotion.supersedesId,
      retryCommandId: stagingPromotion.retryCommandId,
    })
    .from(stagingPromotion)
    .orderBy(stagingPromotion.changeId, desc(stagingPromotion.ordinal))
    .as(aliasName);
}
