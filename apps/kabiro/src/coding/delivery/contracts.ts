import type { HumanControlLease } from "#domain/agent-execution";
import type {
  BlastRadius,
  CandidateReviewResult,
  CarriedApprovalRecord,
  ReviewSafetyProof,
  ScopeOverlapPeer,
} from "#domain/review";
import type { RunReceipt } from "#domain/usage";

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
  reviewDelivery?: "ordinary" | "human-required" | "unverified" | undefined;
  reviewSummary?: string | undefined;
  reviewCriteria?: CandidateReviewResult["criteria"] | undefined;
  reviewFindings?: CandidateReviewResult["findings"] | undefined;
  reviewSafetyProof?: ReviewSafetyProof | undefined;
  pullRequestNumber?: number | undefined;
  pullRequestUrl?: string | undefined;
  verificationState?: string | undefined;
  verificationSummary?: string | undefined;
  verificationJobs?: VerificationJobView[] | undefined;
  correctionState?: string | undefined;
  actionRunUrl?: string | undefined;
  approvedAt?: string | undefined;
  carriedApproval?: CarriedApprovalRecord | null | undefined;
  runReceipt?: RunReceipt | null | undefined;
  queuePosition?: number | undefined;
  autoQueued?: boolean | undefined;
  blastRadius?: BlastRadius | undefined;
  scopeOverlaps?: ScopeOverlapPeer[] | undefined;
};

export type TicketDeliverySummary = {
  id: string;
  projectId: string;
  branchName: string;
  baseSha: string;
  headSha?: string | undefined;
  state: string;
  deliveryState?:
    | "building"
    | "verifying"
    | "reviewing"
    | "ready"
    | "queued"
    | "delivering"
    | "delivered"
    | "stopped"
    | "failed"
    | undefined;
  queuePosition?: number | undefined;
  failure?: string | undefined;
  runtimeState?: string | undefined;
  verificationState?: string | undefined;
  reviewState?: string | undefined;
  blastRadius?: BlastRadius | undefined;
  scopeOverlaps?: ScopeOverlapPeer[] | undefined;
  openReviewThreads?: number | undefined;
  evidenceMediaId?: string | undefined;
  buildTurnState?: "running" | undefined;
  buildTurnPurpose?: "review" | "implementation" | undefined;
  humanControl?: HumanControlLease | undefined;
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
