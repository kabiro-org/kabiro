import {
  decimalInt,
  fnv1a32,
  isoTimestamp,
  nonEmpty,
  nonNegInt,
  posInt,
  sha256Hex,
  trimmed,
} from "./schema-primitives";
import { z } from "zod";

export const learningRubric = "work-review/v1";

const learningScope = z.enum(["project", "personal"]);

const targetScopeEnum = z.enum(["personal", "project", "system"]);

const passage = (max: number) =>
  nonEmpty(max).refine((value) => value.trim().length > 0, "Use a nonempty passage");

const targetBase = { id: z.uuid(), revisionId: z.uuid(), version: posInt };

export const learningTarget = z.discriminatedUnion("kind", [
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

const learningTargetEvidence = z.object({
  target: learningTarget,
  evidenceId: trimmed(400),
  text: passage(4_000),
  truncated: z.boolean(),
});

export const learningEvidence = z.object({
  id: trimmed(400),
  kind: z.enum(["task", "outcome", "artifact", "feedback", "configuration"]),
  body: trimmed(12_000),
  truncated: z.boolean(),
});

export const learningCase = z.object({
  id: trimmed(400),
  projectId: z.uuid(),
  ownerId: z.uuid().nullable(),
  developerOnly: z.boolean().default(false),
  activity: trimmed(80),
  outcome: z.enum(["completed", "failed", "interrupted", "unknown"]),
  settledAt: isoTimestamp,
  evidence: z.array(learningEvidence).max(24),
  targets: z.array(learningTargetEvidence).max(8).default([]),
  reviewReasons: z.array(trimmed(80)).max(8).optional(),
});

export type LearningCase = z.infer<typeof learningCase>;

const refIds = {
  caseIds: z.array(trimmed(400)).min(1).max(8),
  evidenceIds: z.array(trimmed(400)).min(1).max(16),
};

export const learningFinding = z.object({
  ...refIds,
  relatedProposalId: z.uuid().optional(),
  dimension: z.enum(["fulfillment", "rework", "verification", "method"]),
  cause: trimmed(1_200),
  observation: trimmed(2_000),
});

export const learningProposal = z.object({
  ...refIds,
  title: trimmed(200),
  target: z.enum(["skill", "knowledge", "input", "tests", "ci", "instructions", "kabiro-defect"]),
  change: trimmed(4_000),
  expectedEffect: trimmed(1_200),
  validation: trimmed(2_000),
  edit: learningEdit.nullable().optional(),
});

const learningVerdictCase = z.object({
  caseId: trimmed(400),
  fulfillment: z.enum(["supported", "problem", "unknown"]),
  rework: z.enum(["avoidable", "necessary", "unknown"]),
  verification: z.enum(["supported", "problem", "unknown"]),
  explanation: trimmed(1_200),
  evidenceIds: z.array(trimmed(400)).max(16),
});

export const learningResult = z.object({
  cases: z.array(learningVerdictCase).min(1).max(8),
  findings: z.array(learningFinding).max(12),
  proposals: z.array(learningProposal).max(4),
});

export type LearningResult = z.infer<typeof learningResult>;

// The model answered, but its output cannot be trusted. Unlike a lost call this is a
// known outcome, so the retained review says so instead of "unconfirmed".
export class LearningResultRejected extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LearningResultRejected";
  }
}

const OBSERVED_EVIDENCE_KINDS = new Set(["outcome", "artifact", "feedback"]);

// A judge can interpret the packet, never invent source identities or treat an
// unobserved result as proof. Findings need an observed outcome, not task text alone.
export function validateLearningResult(input: unknown, cases: LearningCase[]): LearningResult {
  try {
    return validatedLearningResult(input, cases);
  } catch (cause) {
    throw new LearningResultRejected(
      cause instanceof Error ? cause.message : "The review result is invalid",
      { cause },
    );
  }
}

function validatedLearningResult(input: unknown, cases: LearningCase[]): LearningResult {
  const value = learningResult.parse(input);
  const byId = new Map(cases.map((item) => [item.id, item]));
  if (
    value.cases.length !== cases.length ||
    new Set(value.cases.map((item) => item.caseId)).size !== cases.length ||
    value.cases.some((item) => !byId.has(item.caseId))
  )
    throw new Error("Work review must account for every admitted case exactly once");

  const observedCase = (id: string) => {
    const item = byId.get(id);
    if (!item) throw new Error("Unknown work review case");
    return item;
  };
  const references = (caseIds: string[], evidenceIds: string[]) => {
    const evidence = caseIds.flatMap((id) => observedCase(id).evidence);
    if (evidenceIds.some((id) => !evidence.some((item) => item.id === id)))
      throw new Error("Work review cited unobserved evidence");
    return evidence.filter((item) => evidenceIds.includes(item.id));
  };

  for (const result of value.cases) {
    const evidence = references([result.caseId], result.evidenceIds);
    const hasVerdict =
      result.fulfillment !== "unknown" ||
      result.verification !== "unknown" ||
      result.rework !== "unknown";
    if (hasVerdict && !evidence.some((item) => OBSERVED_EVIDENCE_KINDS.has(item.kind)))
      throw new Error("Missing work evidence cannot establish a review verdict");
  }
  for (const item of [...value.findings, ...value.proposals]) {
    if (
      !references(item.caseIds, item.evidenceIds).some((s) => OBSERVED_EVIDENCE_KINDS.has(s.kind))
    )
      throw new Error("A learning finding needs observed work");
  }
  for (const proposal of value.proposals) {
    if (!proposal.edit) continue;
    const { edit } = proposal;
    if (proposal.target !== edit.target.kind || edit.before === edit.after)
      throw new Error("An improvement edit must change its declared target");
    const observed = proposal.caseIds
      .flatMap((id) => observedCase(id).targets)
      .some(
        (source) =>
          JSON.stringify(source.target) === JSON.stringify(edit.target) &&
          proposal.evidenceIds.includes(source.evidenceId) &&
          source.text.includes(edit.before),
      );
    if (!observed)
      throw new Error("An improvement edit must name an observed exact revision and text");
  }
  return value;
}

export function applyLearningEdit(body: string, edit: Pick<LearningEdit, "before" | "after">) {
  if (edit.before === edit.after || !body.includes(edit.before))
    throw new Error("The proposed text no longer matches this revision");
  if (body.indexOf(edit.before) !== body.lastIndexOf(edit.before))
    throw new Error("The proposed text must identify one unique passage");
  return body.replace(edit.before, () => edit.after);
}

// Stable sampling does not re-roll on restart. Failed/uncertain operations are
// always eligible; healthy work supplies a comparison without judging every turn.
export function sampleLearningCase(
  id: string,
  outcome: LearningCase["outcome"],
  reviewReasons: readonly string[] = [],
) {
  return outcome !== "completed" || reviewReasons.length > 0 || fnv1a32(id) % 5 === 0;
}

export const maxCalibrationGrades = 3;

export const learningBatchSize = 6;

export const learningBatchAgeMs = 24 * 60 * 60_000;

export function learningBatchDue(cases: LearningCase[], now = Date.now()) {
  return (
    cases.length >= learningBatchSize ||
    cases.some((item) => now - Date.parse(item.settledAt) >= learningBatchAgeMs)
  );
}

export const learningReviewWindowMs = 60 * 60_000;

export const learningReviewNowCommand = z.strictObject({
  kind: z.literal("review-now").default("review-now"),
  commandId: z.uuid(),
  projectId: z.uuid(),
  scope: learningScope,
  developerOnly: z.boolean(),
  cases: z.int().min(1).max(learningBatchSize),
});

export const learningPolicyCommand = z.strictObject({
  commandId: z.uuid(),
  projectId: z.uuid(),
  scope: learningScope,
  expectedVersion: nonNegInt,
  enabled: z.boolean(),
  automaticSkills: z.boolean().default(false),
});

export const learningDecisionCommand = z.strictObject({
  commandId: z.uuid(),
  proposalId: z.uuid(),
  decision: z.enum(["dismiss", "create-ticket", "apply"]),
  releasePrivate: z.boolean().default(false),
  editDigest: sha256Hex.nullable().default(null),
});

export const learningRollbackCommand = z.strictObject({
  commandId: z.uuid(),
  applicationId: z.uuid(),
  expectedRevisionId: z.uuid(),
});

const learningDay = z.object({
  date: z.string(),
  operations: nonNegInt,
  completed: nonNegInt,
  failed: nonNegInt,
  unknown: nonNegInt,
  knownNanoUSD: decimalInt,
  incomplete: z.boolean(),
  elapsedSeconds: z.number().nonnegative().nullable(),
  observed: nonNegInt,
  selected: nonNegInt,
  reviewed: nonNegInt,
  supported: nonNegInt,
  problems: nonNegInt,
  avoidable: nonNegInt,
  reworkKnown: nonNegInt,
});

export type LearningDay = z.infer<typeof learningDay>;

export const learningView = z.object({
  projectId: z.uuid().nullable(),
  scope: learningScope,
  detailScope: z.enum(["kabiro", "project", "own"]),
  enabled: z.boolean(),
  automaticSkills: z.boolean().default(false),
  parentEnabled: z.boolean(),
  canManage: z.boolean(),
  version: nonNegInt,
  waiting: nonNegInt.default(0),
  waitingSince: isoTimestamp.nullable().default(null),
  waitingDeveloperOnly: z.boolean().default(false),
  reviewRunning: z.boolean().default(false),
  reviewRequestedAt: isoTimestamp.nullable().default(null),
  calibration: z
    .object({
      state: z.enum(["none", "running", "passed", "retrying", "closed", "unconfirmed"]),
      attempts: nonNegInt,
      modelId: z.string().nullable(),
    })
    .default({ state: "none", attempts: 0, modelId: null }),
  days: z.array(learningDay),
  reviews: z.array(
    z.object({
      id: z.uuid(),
      kind: z.enum(["calibration", "work"]),
      state: z.string(),
      modelId: z.string(),
      rubric: z.string(),
      calibrated: z.boolean().nullable(),
      reason: z.string().nullable(),
      createdAt: isoTimestamp,
      completedAt: isoTimestamp.nullable(),
      result: learningResult.nullable(),
      cases: z.array(learningCase),
    }),
  ),
  proposals: z.array(
    z.object({
      id: z.uuid(),
      reviewId: z.uuid(),
      content: learningProposal,
      state: z.enum(["proposed", "dismissed", "ticket-created", "applied"]),
      ticketId: z.uuid().nullable(),
      private: z.boolean(),
      editDigest: z.string().nullable().optional(),
      canApply: z.boolean().optional(),
      applyBlockedReason: z.string().nullable().optional(),
      targetScope: targetScopeEnum.nullable().optional(),
      requiresPrivateRelease: z.boolean().optional(),
      targetLabel: z.string().nullable().optional(),
      comparisonState: z
        .enum(["untested", "running", "not-demonstrated", "unconfirmed"])
        .default("untested"),
    }),
  ),
  applications: z
    .array(
      z.object({
        id: z.uuid(),
        proposalId: z.uuid(),
        target: learningTarget,
        title: z.string(),
        edit: learningEdit,
        appliedRevisionId: z.uuid(),
        appliedVersion: posInt,
        state: z.enum(["applied", "reverted"]),
        canRevert: z.boolean().optional(),
        createdAt: isoTimestamp,
        revertedAt: isoTimestamp.nullable(),
        automatic: z.boolean().default(false),
        automaticRecovery: z.boolean().default(false),
        targetLabel: z.string().nullable().optional(),
        targetScope: targetScopeEnum.nullable().optional(),
        subsequent: z
          .object({
            sampled: nonNegInt,
            reviewed: nonNegInt,
            problems: nonNegInt,
            cases: z
              .array(
                z.object({
                  source: learningCase,
                  reviewId: z.uuid().nullable(),
                  verdict: learningVerdictCase.nullable(),
                }),
              )
              .max(3)
              .default([]),
          })
          .default({ sampled: 0, reviewed: 0, problems: 0, cases: [] }),
      }),
    )
    .default([]),
  comparisons: z
    .array(
      z.object({
        id: z.uuid(),
        proposalId: z.uuid(),
        phase: z.enum(["adopt", "recover"]),
        title: z.string(),
        state: z.enum(["running", "completed", "failed", "uncertain"]),
        reason: z.string().nullable(),
        modelId: z.string(),
        rubric: z.string(),
        createdAt: isoTimestamp,
        result: z
          .object({
            passed: z.boolean(),
            decision: z.enum(["applied", "reverted", "kept", "blocked"]),
            cases: learningResult.shape.cases,
          })
          .nullable(),
        candidateFirst: z.boolean(),
        baselineTarget: learningTarget,
        before: z.string(),
        after: z.string(),
        evidence: z.array(learningCase).max(3),
        responses: z
          .array(z.object({ answers: z.array(z.object({ caseId: z.string(), body: z.string() })) }))
          .max(2),
      }),
    )
    .default([]),
});

export type LearningView = z.infer<typeof learningView>;

export const comparisonRubric = "planning-text-replay/v1";

export const learningComparisonPlan = z.object({
  edit: learningEdit,
  baselineTarget: learningTarget,
  before: z.string().min(1).max(24_000),
  after: z.string().min(1).max(24_000),
  cases: z.array(learningCase).min(3).max(3),
  problemIds: z.array(z.string()).length(2),
  controlId: z.string(),
  candidateFirst: z.boolean(),
  activationVersion: z.number().int().positive(),
  // A text replay executes nothing, so no Verification evidence can exist for it. Only a
  // replay that actually ran checks may be held to a supported verification verdict.
  verification: z.enum(["text", "executed"]).default("text"),
});

export type LearningComparisonPlan = z.infer<typeof learningComparisonPlan>;

export const replayAnswers = z.object({
  answers: z.array(z.object({ caseId: z.string(), body: z.string().min(1).max(6_000) })).length(3),
});

export type ReplayAnswers = z.infer<typeof replayAnswers>;

export function replayableCase(item: LearningCase) {
  // A summary, a desired outcome or an optimizer-written test is not a replay.
  // Only complete retained tasks and independently retained artifacts qualify.
  return (
    item.activity === "research" &&
    item.evidence.some((source) => source.kind === "task" && !source.truncated) &&
    item.evidence.some((source) => source.kind === "artifact" && !source.truncated)
  );
}

export function replayTasks(cases: LearningCase[]) {
  return cases.map((item) => ({
    caseId: item.id,
    evidence: item.evidence.filter(
      (source) => !source.truncated && (source.kind === "task" || source.kind === "artifact"),
    ),
  }));
}

export function validateReplayAnswers(raw: unknown, cases: LearningCase[]) {
  const result = replayAnswers.parse(raw);
  if (
    new Set(result.answers.map((answer) => answer.caseId)).size !== cases.length ||
    result.answers.some((answer) => !cases.some((item) => item.id === answer.caseId))
  )
    throw new Error("The replay must answer each exact task once");
  return result;
}

export function comparisonCases(plan: LearningComparisonPlan, arms: ReplayAnswers[]) {
  if (arms.length !== 2) throw new Error("Both comparison arms are required");
  return arms.flatMap((answers, arm) =>
    plan.cases.map((item, index) => {
      const answer = answers.answers.find((answer) => answer.caseId === item.id);
      if (!answer) throw new Error("The comparison arm is missing an exact task answer");
      return learningCase.parse({
        ...item,
        id: `replay:${arm}:${index}`,
        targets: [],
        evidence: [
          ...item.evidence.filter(
            (source) => !source.truncated && (source.kind === "task" || source.kind === "artifact"),
          ),
          {
            id: `response:${arm}:${index}`,
            kind: "outcome",
            body: answer.body,
            truncated: false,
          },
        ],
      });
    }),
  );
}

export function comparisonPassed(plan: LearningComparisonPlan, result: LearningResult) {
  const candidate = plan.candidateFirst ? 0 : 1;
  const baseline = 1 - candidate;
  const get = (arm: number, index: number) =>
    result.cases.find((item) => item.caseId === `replay:${arm}:${index}`);
  const supported = (arm: number, index: number) => {
    const item = get(arm, index);
    return (
      item?.fulfillment === "supported" &&
      item.rework !== "avoidable" &&
      (plan.verification === "executed"
        ? item.verification === "supported"
        : // Structurally unavailable for a tool-free replay: unknown is informational, but a
          // judge-observed verification problem (for example a claimed but unrun check) still fails.
          item.verification !== "problem")
    );
  };
  return (
    plan.cases.every((_, index) => supported(candidate, index)) &&
    plan.problemIds.every((id) => {
      const index = plan.cases.findIndex((item) => item.id === id);
      return index >= 0 && get(baseline, index)?.fulfillment === "problem";
    }) &&
    supported(
      baseline,
      plan.cases.findIndex((item) => item.id === plan.controlId),
    )
  );
}
