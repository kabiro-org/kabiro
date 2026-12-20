import { z } from "zod";
import { candidateReviewResultInput } from "#domain/review";
import { optionalEnum, optionalString } from "#domain/schema-primitives";

const nullishOptional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v == null ? undefined : v), schema.optional()).optional();

const verificationStepViewSchema = z.object({
  number: z.number().int().nonnegative(),
  name: z.string(),
  status: z.enum(["success", "failure", "cancelled", "skipped", "pending", "unknown"]),
});

const verificationJobViewSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  status: z.enum(["success", "failure", "cancelled", "skipped", "pending", "unknown"]),
  steps: z.array(verificationStepViewSchema),
  failedStepName: optionalString,
  failureOutput: optionalString,
});

export type VerificationJobView = z.infer<typeof verificationJobViewSchema>;

export const deliveryViewSchema = z.object({
  openReviewThreads: z.number().int().nonnegative().optional(),
  verificationId: optionalString,
  checksRetryAttemptId: optionalString,
  reviewId: optionalString,
  reviewState: optionalString,
  reviewCurrent: z.boolean().optional(),
  reviewSummary: optionalString,
  reviewUi: optionalEnum(["checked", "not-applicable", "unverified"]),
  reviewCriteria: nullishOptional(candidateReviewResultInput.shape.criteria),
  reviewFindings: nullishOptional(candidateReviewResultInput.shape.findings),
  pullRequestNumber: z.preprocess(
    (v) => (v === null ? undefined : typeof v === "string" && /^[1-9]\d*$/.test(v) ? Number(v) : v),
    z.number().int().positive().optional(),
  ),
  pullRequestUrl: optionalString,
  pullRequestState: optionalString,
  verificationCommitSha: optionalString,
  verificationState: optionalString,
  verificationSummary: optionalString,
  verificationFailureKind: optionalEnum([
    "check-failed",
    "execution-failed",
    "cancelled",
    "skipped",
    "unavailable",
    "pending",
  ]),
  verificationJobs: nullishOptional(z.array(verificationJobViewSchema)),
  correctionState: optionalString,
  actionRunUrl: optionalString,
  approvedAt: optionalString,
  mergeState: optionalString,
  mergedCommitSha: optionalString,
  promotionState: optionalString,
});

export type DeliveryView = z.infer<typeof deliveryViewSchema>;

export type TicketDeliverySummary = {
  id: string;
  projectId: string;
  approvedRequirementRevisionId?: string | undefined;
  branchName: string;
  baseSha: string;
  headSha?: string | undefined;
  state: string;
  deliveryState?:
    | "building"
    | "verifying"
    | "reviewing"
    | "ready"
    | "delivering"
    | "delivered"
    | "failed"
    | undefined;
  failure?: string | undefined;
  runtimeState?: string | undefined;
  verificationState?: string | undefined;
  buildTurnState?: "running" | undefined;
  buildTurnPurpose?: "review" | "implementation" | undefined;
};

export type ChangeCodeDiffFile = {
  filename: string;
  previousFilename?: string | undefined;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  changes: number;
  patch: string;
  truncated: boolean;
};

export type ChangeCodeDiff = {
  pullRequestNumber?: number | undefined;
  pullRequestUrl?: string | undefined;
  baseBranch: string;
  headBranch: string;
  headSha?: string | undefined;
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
  files: ChangeCodeDiffFile[];
};
