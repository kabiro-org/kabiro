import { z } from "zod";
import { candidateReviewResultInput } from "#domain/review";
import { optionalEnum, optionalString } from "../../shared/optional-values";

const nullishOptional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v == null ? undefined : v), schema.optional()).optional();

export const deliveryViewSchema = z.object({
  openReviewThreads: z.number().int().nonnegative().optional(),
  verificationId: optionalString,
  checksStopId: optionalString,
  checksRetryAttemptId: optionalString,
  reviewId: optionalString,
  reviewState: optionalString,
  reviewCurrent: z.boolean().optional(),
  reviewSummary: optionalString,
  reviewUi: optionalEnum(["checked", "not-applicable", "unverified"]),
  reviewCriteria: nullishOptional(candidateReviewResultInput.shape.criteria),
  reviewFindings: nullishOptional(candidateReviewResultInput.shape.findings),
  cleanupError: optionalString,
  pullRequestNumber: z.preprocess(
    (v) => (v === null ? undefined : typeof v === "string" && /^[1-9]\d*$/.test(v) ? Number(v) : v),
    z.number().int().positive().optional(),
  ),
  pullRequestUrl: optionalString,
  pullRequestState: optionalString,
  verificationCommitSha: optionalString,
  verificationState: optionalString,
  verificationSummary: optionalString,
  verificationPreparationFailure: optionalString,
  verificationComputeWait: z.boolean().optional(),
  verificationFailureKind: optionalEnum([
    "check-failed",
    "execution-failed",
    "cancelled",
    "skipped",
    "unavailable",
    "pending",
  ]),
  correctionState: optionalString,
  actionRunUrl: optionalString,
  approvedAt: optionalString,
  mergeState: optionalString,
  mergedCommitSha: optionalString,
  promotionId: optionalString,
  promotionState: optionalString,
  promotionFailure: optionalString,
  replacementRuntimeAttemptId: optionalString,
  replacementRuntimeState: optionalString,
});

export type DeliveryView = z.infer<typeof deliveryViewSchema>;
