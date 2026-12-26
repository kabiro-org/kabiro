import type { CandidateReviewResult } from "#domain/review";

type VerificationJobStatus =
  "success" | "failure" | "cancelled" | "skipped" | "pending" | "unknown";

export type VerificationJobView = {
  id: number;
  name: string;
  status: VerificationJobStatus;
  steps: Array<{ number: number; name: string; status: VerificationJobStatus }>;
  failedStepName?: string | undefined;
  failureOutput?: string | undefined;
};

export type DeliveryView = {
  openReviewThreads?: number | undefined;
  verificationId?: string | undefined;
  checksRetryAttemptId?: string | undefined;
  reviewId?: string | undefined;
  reviewState?: string | undefined;
  reviewCurrent?: boolean | undefined;
  reviewSummary?: string | undefined;
  reviewUi?: "checked" | "not-applicable" | "unverified" | undefined;
  reviewCriteria?: CandidateReviewResult["criteria"] | undefined;
  reviewFindings?: CandidateReviewResult["findings"] | undefined;
  pullRequestNumber?: number | undefined;
  pullRequestUrl?: string | undefined;
  pullRequestState?: string | undefined;
  verificationCommitSha?: string | undefined;
  verificationState?: string | undefined;
  verificationSummary?: string | undefined;
  verificationFailureKind?:
    | "check-failed"
    | "execution-failed"
    | "cancelled"
    | "skipped"
    | "unavailable"
    | "pending"
    | undefined;
  verificationJobs?: VerificationJobView[] | undefined;
  correctionState?: string | undefined;
  actionRunUrl?: string | undefined;
  approvedAt?: string | undefined;
  mergeState?: string | undefined;
  mergedCommitSha?: string | undefined;
  promotionState?: string | undefined;
};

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
    | "stopped"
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
