import type { ReleaseArtifact } from "./project";
import type { DeliveryPolicy } from "./usage";

export type ExecutionProvenance = {
  runId: string;
  kind: "build" | "repair" | "personal";
  commitSha: string | null;
  sourceCommitSha?: string | null | undefined;
  userId: string;
  modelId: string | null;
  provider: string | null;
  connectionId: string | null;
  connectionLabel: string | null;
  skillRevisionIds: string[];
  completedAt: string;
};

export type DeliveryRecord = {
  schemaVersion: "kabiro.delivery-record/v1";
  source: "frozen" | "reconstructed";
  ticketId: string;
  projectId: string;
  title: string;
  requirement: {
    approvedBy: string | null;
    approvedAt: string | null;
    digestSha256: string | null;
  };
  execution: ExecutionProvenance | null;
  verification: {
    id: string;
    commitSha: string;
    actionRunId: number | null;
    reviewId: string | null;
    reviewState: "pending" | "running" | "passed" | "changes-requested" | "incomplete" | null;
    safetyProofLevel: number | null;
    completedAt: string | null;
  } | null;
  delivery: {
    commitSha: string;
    baseSha: string | null;
    mergeSha: string;
    prNumber: number | null;
    approvedBy: string | null;
    approvedAt: string | null;
    deliveredAt: string;
    policy: DeliveryPolicy | null;
  };
};

export type ProvenanceBundle = {
  schemaVersion: "kabiro.provenance-bundle/v1";
  predicateType: "https://kabiro.dev/provenance/v1";
  generatedAt: string;
  project: {
    id: string;
    slug: string;
    name: string;
    repositoryUrl: string;
  };
  release: {
    id: string;
    version: string;
    commitSha: string;
    previousVersion: string | null;
    previousCommitSha: string | null;
    publishedBy: string;
    publishedAt: string;
    releaseUrl: string | null;
    runUrl: string | null;
    artifacts: ReleaseArtifact[];
  };
  deliveries: DeliveryRecord[];
};
