import { z } from "zod";
import {
  buildToolCatalogue,
  fnv1a32,
  isoTimestamp,
  nonEmpty,
  nonNegInt,
  posInt,
  trimmed,
} from "./schema-primitives";

export const learningRubric = "work-review/v2";
export const learningRepoAuditRubric = "repo-audit/v1";

const learningKind = z.enum(["work", "repo-audit"]);
export type LearningKind = z.infer<typeof learningKind>;

const passage = (max: number) =>
  nonEmpty(max).refine((v) => v.trim().length > 0, "Use a nonempty passage");
const targetBase = { id: z.uuid(), revisionId: z.uuid(), version: posInt };

const learningTarget = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("skill"),
    ...targetBase,
    field: z.enum(["instructions", "description"]),
  }),
  z.strictObject({ kind: z.literal("knowledge"), ...targetBase, field: z.literal("body") }),
  z.strictObject({ kind: z.literal("input"), ...targetBase, field: z.literal("instructions") }),
]);
export type LearningTarget = z.infer<typeof learningTarget>;

export const learningEdit = z.strictObject({
  target: learningTarget,
  before: passage(3_000),
  after: passage(6_000),
});
export type LearningEdit = z.infer<typeof learningEdit>;

export const learningCase = z.object({
  id: trimmed(400),
  projectId: z.uuid(),
  activity: trimmed(80),
  outcome: z.enum(["completed", "failed", "interrupted", "unknown"]),
  settledAt: isoTimestamp,
  evidence: z
    .array(
      z.object({
        id: trimmed(400),
        kind: z.enum(["task", "outcome", "artifact", "feedback", "configuration"]),
        body: trimmed(12_000),
        truncated: z.boolean(),
      }),
    )
    .max(24),
  targets: z
    .array(
      z.object({
        target: learningTarget,
        evidenceId: trimmed(400),
        text: passage(4_000),
        truncated: z.boolean(),
      }),
    )
    .max(8)
    .default([]),
  reviewReasons: z.array(trimmed(80)).max(8).optional(),
});
export type LearningCase = z.infer<typeof learningCase>;

const refIds = {
  caseIds: z.array(trimmed(400)).max(8).default([]),
  evidenceIds: z.array(trimmed(400)).min(1).max(16),
};

export const learningProposal = z.object({
  ...refIds,
  title: trimmed(200),
  target: z.enum([
    "guardrail",
    "skill",
    "knowledge",
    "input",
    "tests",
    "ci",
    "instructions",
    "kabiro-defect",
  ]),
  change: trimmed(4_000),
  expectedEffect: trimmed(1_200),
  validation: trimmed(2_000),
  edit: learningEdit.nullable().optional(),
});
export type LearningProposal = z.infer<typeof learningProposal>;

export const learningResult = z.object({
  cases: z
    .array(
      z.object({
        caseId: trimmed(400),
        fulfillment: z.enum(["supported", "problem", "unknown"]),
        rework: z.enum(["avoidable", "necessary", "unknown"]),
        verification: z.enum(["supported", "problem", "unknown"]),
        explanation: trimmed(1_200),
        evidenceIds: z.array(trimmed(400)).max(16),
      }),
    )
    .max(8)
    .default([]),
  findings: z
    .array(
      z.object({
        ...refIds,
        dimension: z.enum(["fulfillment", "rework", "verification", "method"]),
        cause: trimmed(1_200),
        observation: trimmed(2_000),
      }),
    )
    .max(12)
    .default([]),
  proposals: z.array(learningProposal).max(4).default([]),
});
export type LearningResult = z.infer<typeof learningResult>;

export const learningReportCallInput = z.discriminatedUnion("name", [
  z.strictObject({ name: z.literal("learning_report"), arguments: learningResult }),
]);

export const learningReportToolCatalogue = buildToolCatalogue(
  learningReportCallInput,
  {
    learning_report:
      "Submit the validated learning review or repository audit report. Proposals are human-reviewed; this never modifies the repository or creates tickets automatically.",
  },
  "input",
);

export class LearningResultRejected extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LearningResultRejected";
  }
}

const OBSERVED_EVIDENCE_KINDS = new Set(["outcome", "artifact", "feedback"]);
const REPO_PATH_SEGMENT = /^[A-Za-z0-9._@+$[\]()-]+$/;
const STRUCTURED_EVIDENCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isValidRepoRelativePath(raw: string, requireSlashOrDot: boolean): boolean {
  if (!raw || raw.startsWith("/") || raw.endsWith("/") || raw.includes("\\")) return false;
  let pathPart = raw;
  const colon = raw.indexOf(":");
  if (colon !== -1) {
    pathPart = raw.slice(0, colon);
    const match = /^(\d+)(?:-(\d+))?$/.exec(raw.slice(colon + 1));
    if (!match) return false;
    const start = Number(match[1]);
    const end = match[2] !== undefined ? Number(match[2]) : start;
    if (start < 1 || end < start) return false;
  }
  if (!pathPart) return false;
  const segments = pathPart.split("/");
  if (segments.some((s) => !s || s === "." || s === ".." || !REPO_PATH_SEGMENT.test(s)))
    return false;
  return !requireSlashOrDot || segments.length > 1 || pathPart.includes(".");
}

function isValidRepoAuditEvidenceId(id: string): boolean {
  if (!id || /\s/.test(id)) return false;
  if (id.startsWith("repo:")) return isValidRepoRelativePath(id.slice(5), false);
  if (id.startsWith("git:")) {
    const parts = id.slice(4).split("..");
    return (
      (parts.length === 1 || parts.length === 2) && parts.every((p) => /^[0-9a-f]{7,40}$/i.test(p))
    );
  }
  if (id.startsWith("review:")) return STRUCTURED_EVIDENCE_ID.test(id.slice(7));
  if (id.startsWith("feedback:")) return STRUCTURED_EVIDENCE_ID.test(id.slice(9));
  return isValidRepoRelativePath(id, true);
}

function validatedRepoAuditResult(input: unknown): LearningResult {
  const value = learningResult.parse(input);
  if (value.cases.length > 0) throw new Error("Repository audit must not emit work-case verdicts");
  for (const item of [...value.findings, ...value.proposals]) {
    if (item.caseIds.length > 0)
      throw new Error("Repository audit findings and proposals must not reference work cases");
    if (!item.evidenceIds.length || item.evidenceIds.some((id) => !isValidRepoAuditEvidenceId(id)))
      throw new Error(
        "Repository audit must cite valid repository paths or structured evidence IDs",
      );
  }
  if (value.proposals.some((p) => p.edit))
    throw new Error("Repository audit proposals cannot attach direct settings edits");
  return value;
}

function validatedWorkResult(input: unknown, cases: LearningCase[]): LearningResult {
  const value = learningResult.parse(input);
  const byId = new Map(cases.map((item) => [item.id, item]));
  if (
    value.cases.length !== cases.length ||
    new Set(value.cases.map((i) => i.caseId)).size !== cases.length ||
    value.cases.some((i) => !byId.has(i.caseId))
  )
    throw new Error("Work review must account for every admitted case exactly once");

  const observedCase = (id: string) => {
    const item = byId.get(id);
    if (!item) throw new Error("Unknown work review case");
    return item;
  };
  const references = (caseIds: string[], evidenceIds: string[]) => {
    if (!caseIds.length) throw new Error("A learning finding needs observed work");
    const evidence = caseIds.flatMap((id) => observedCase(id).evidence);
    if (evidenceIds.some((id) => !evidence.some((i) => i.id === id)))
      throw new Error("Work review cited unobserved evidence");
    return evidence.filter((i) => evidenceIds.includes(i.id));
  };

  for (const result of value.cases) {
    const evidence = references([result.caseId], result.evidenceIds);
    const hasVerdict =
      result.fulfillment !== "unknown" ||
      result.verification !== "unknown" ||
      result.rework !== "unknown";
    if (hasVerdict && !evidence.some((i) => OBSERVED_EVIDENCE_KINDS.has(i.kind)))
      throw new Error("Missing work evidence cannot establish a review verdict");
  }
  for (const item of [...value.findings, ...value.proposals])
    if (
      !references(item.caseIds, item.evidenceIds).some((s) => OBSERVED_EVIDENCE_KINDS.has(s.kind))
    )
      throw new Error("A learning finding needs observed work");
  for (const proposal of value.proposals) {
    if (!proposal.edit) continue;
    const { edit } = proposal;
    if (proposal.target !== edit.target.kind || edit.before === edit.after)
      throw new Error("An improvement edit must change its declared target");
    const observed = proposal.caseIds
      .flatMap((id) => observedCase(id).targets)
      .some(
        (s) =>
          JSON.stringify(s.target) === JSON.stringify(edit.target) &&
          proposal.evidenceIds.includes(s.evidenceId) &&
          s.text.includes(edit.before),
      );
    if (!observed)
      throw new Error("An improvement edit must name an observed exact revision and text");
  }
  return value;
}

export function validateLearningResult(
  input: unknown,
  cases: LearningCase[],
  kind: LearningKind = "work",
): LearningResult {
  try {
    return kind === "repo-audit"
      ? validatedRepoAuditResult(input)
      : validatedWorkResult(input, cases);
  } catch (cause) {
    throw new LearningResultRejected(
      cause instanceof Error ? cause.message : "The review result is invalid",
      { cause },
    );
  }
}

export const sampleLearningCase = (
  id: string,
  outcome: LearningCase["outcome"],
  reviewReasons: readonly string[] = [],
) => outcome !== "completed" || reviewReasons.length > 0 || fnv1a32(id) % 20 === 0;

export const learningBatchSize = 6;
export const learningBatchAgeMs = 24 * 60 * 60_000;
export const learningRepoAuditMergeThreshold = 10;
export const learningRepoAuditCooldownMs = 24 * 60 * 60_000;
export const learningWorkTimeoutMs = 10 * 60_000;
export const learningRepoAuditTimeoutMs = 15 * 60_000;
export const learningReviewWindowMs = 60 * 60_000;

export const learningBatchDue = (cases: LearningCase[], now = Date.now()) =>
  cases.length >= learningBatchSize ||
  cases.some((item) => now - Date.parse(item.settledAt) >= learningBatchAgeMs);

export const learningReviewNowCommand = z.strictObject({
  kind: learningKind.default("work"),
  commandId: z.uuid(),
  projectId: z.uuid(),
  cases: z.int().min(1).max(learningBatchSize).optional(),
});

export const learningPolicyCommand = z.strictObject({
  commandId: z.uuid(),
  projectId: z.uuid(),
  expectedVersion: nonNegInt,
  enabled: z.boolean(),
});

export const learningDecisionCommand = z.discriminatedUnion("decision", [
  z.strictObject({ commandId: z.uuid(), decision: z.literal("dismiss"), proposalId: z.uuid() }),
  z.strictObject({
    commandId: z.uuid(),
    decision: z.literal("create-ticket"),
    proposalIds: z.array(z.uuid()).min(1).max(12),
  }),
]);

export type LearningDay = {
  date: string;
  operations: number;
  completed: number;
  failed: number;
  unknown: number;
  incomplete: boolean;
  elapsedSeconds: number | null;
  observed: number;
  selected: number;
  reviewed: number;
  supported: number;
  problems: number;
  avoidable: number;
  reworkKnown: number;
};

export type LearningView = {
  projectId: string | null;
  detailScope: "kabiro" | "project";
  enabled: boolean;
  canManage: boolean;
  runtimeReady: boolean;
  version: number;
  waiting: number;
  waitingSince: string | null;
  reviewRunning: boolean;
  reviewRequestedAt: string | null;
  auditRunning: boolean;
  auditRequestedAt: string | null;
  lastAuditAt: string | null;
  lastAuditCommitSha: string | null;
  mergedSinceLastAudit: number;
  days: LearningDay[];
  reviews: Array<{
    id: string;
    kind: LearningKind;
    commitSha: string | null;
    state: string;
    modelId: string;
    rubric: string;
    reason: string | null;
    createdAt: string;
    completedAt: string | null;
    result: LearningResult | null;
    cases: LearningCase[];
  }>;
  proposals: Array<{
    id: string;
    reviewId: string;
    content: LearningProposal;
    state: "proposed" | "dismissed" | "ticket-created";
    ticketId: string | null;
  }>;
};
