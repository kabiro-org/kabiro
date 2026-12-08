import { and, asc, desc, eq, sql as typedSQL } from "drizzle-orm";
import {
  auditEvent,
  changeCommitOperation,
  requirementRevision,
  reviewFeedback,
  reviewMessage,
  verification,
} from "#db/schema";
import { verificationReviewReasons } from "#domain/conversation/verification";
import {
  type EvidenceCollector,
  type LearningDrizzle,
  type SourceOperation,
  uuidPattern,
} from "./sources-types";

/** Returns false when exact-commit Verification is still pending within its grace window. */
export async function collectTurnBuildEvidence(
  db: LearningDrizzle,
  operation: SourceOperation,
  turnId: string,
  authority: Record<string, unknown>,
  collector: EvidenceCollector,
): Promise<boolean> {
  const [commit] = await db
    .select({
      id: changeCommitOperation.id,
      sha: changeCommitOperation.commitSha,
      parent: typedSQL<string>`${changeCommitOperation.meta}->>'expectedParentSha'`,
      state: changeCommitOperation.state,
      changeId: changeCommitOperation.changeId,
    })
    .from(changeCommitOperation)
    .where(eq(changeCommitOperation.id, turnId));
  if (commit?.sha) {
    const checks = await db
      .select({
        id: verification.id,
        state: verification.state,
        summary: verification.summary,
        diagnosis: typedSQL<unknown>`NULLIF(${verification.meta}->'diagnosis', 'null'::jsonb)`,
        completedAt: verification.completedAt,
      })
      .from(verification)
      .where(
        and(eq(verification.changeId, commit.changeId), eq(verification.commitSha, commit.sha)),
      )
      .orderBy(desc(verification.createdAt))
      .limit(1);
    if (
      operation.outcome === "completed" &&
      !checks[0]?.completedAt &&
      Date.now() - new Date(operation.settledAt).getTime() < 24 * 60 * 60_000
    )
      return false;
    collector.add(`commit:${commit.id}`, "artifact", commit, 1_000);
    for (const check of checks)
      collector.add(
        `verification:${check.id}`,
        "artifact",
        { commit: commit.sha, ...check },
        12_000,
      );
    const diagnosis = checks[0]?.diagnosis;
    collector.addReviewReasons(
      ...(checks[0] && checks[0].state !== "succeeded"
        ? ["verification-not-successful"]
        : verificationReviewReasons(
            diagnosis && typeof diagnosis === "object"
              ? (diagnosis as Record<string, unknown>)["receipt"]
              : null,
            commit.sha,
          )),
    );
  } else {
    collector.addReviewReasons("missing-verification-evidence");
  }

  const requirementId = authority["requirementRevisionId"];
  if (typeof requirementId === "string" && uuidPattern.test(requirementId)) {
    const [requirement] = await db
      .select({ content: requirementRevision.canonicalContent })
      .from(requirementRevision)
      .where(eq(requirementRevision.id, requirementId));
    if (requirement)
      collector.add(`requirements:${requirementId}`, "task", requirement.content, 3_000);
  }

  const feedback = await db
    .select({
      id: reviewMessage.id,
      body: reviewMessage.body,
      commit: reviewFeedback.commitSha,
    })
    .from(auditEvent)
    .innerJoin(
      reviewFeedback,
      eq(reviewFeedback.id, typedSQL<string>`(${auditEvent.payload}->>'feedbackId')::uuid`),
    )
    .innerJoin(reviewMessage, eq(reviewMessage.feedbackId, reviewFeedback.id))
    .where(eq(auditEvent.dedupeKey, `review.feedback_turn:${turnId}`))
    .orderBy(asc(reviewMessage.createdAt))
    .limit(3);
  for (const item of feedback) collector.add(`feedback:${item.id}`, "feedback", item, 2_000);
  return true;
}
