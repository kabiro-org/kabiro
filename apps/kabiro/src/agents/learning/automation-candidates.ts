import { createHash } from "node:crypto";
import {
  and,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lt,
  notExists,
  or,
  sql as typedSQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  type LearningTrialStepRecord,
  learningReview,
  operation,
  project,
  learningProposal as proposalTable,
} from "#db/schema";
import {
  applyLearningEdit,
  type LearningCase,
  type LearningEdit,
  LearningResultRejected,
  learningProposal,
  learningResult,
} from "#domain/conversation/learning";
import {
  comparisonRubric,
  learningComparisonPlan,
  replayableCase,
} from "#domain/conversation/learning-comparison";
import type { ModelConnectionReference } from "#domain/conversation/model-connection";
import { skillContentInput } from "#domain/conversation/skills";
import { CommandError } from "../../shared/command-error";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { createUsageJournal } from "../../platform/usage/api";
import { learningAuthorityIn, learningEnabledIn } from "./authority";
import { readLearningReviewInput } from "./blobs";
import type { reviewWork } from "./judge";
import { relatedProposalEdit } from "./prior-proposals";
import type { replayPlanning } from "./replay";
import { type createLearningTargets, learningActivation } from "./targets";

export type LearningDatabase = ReturnType<typeof createDatabase>;
export type LearningTargets = ReturnType<typeof createLearningTargets>;
type LearningScope = { projectId: string; ownerId: string | null; developerOnly: boolean };
type LearningActivation = z.output<typeof learningActivation>;
type LearningComparisonPlan = z.output<typeof learningComparisonPlan>;
type LearningDrizzle = ReturnType<typeof drizzleTransaction>;
type LearningProposalValue = z.output<typeof learningProposal>;
type LearningEditValue = NonNullable<LearningProposalValue["edit"]>;
type ReviewRow = {
  cases: LearningCase[];
  result: unknown;
  laterThanProposal: boolean;
  afterGrant: boolean;
};
type PoolEntry = { source: LearningCase; problem: boolean; healthy: boolean };

type AutomationModel = {
  modelId: string;
  reference: ModelConnectionReference | null;
  fallback: ResolvedModelConnection | null;
  judgeKey: string;
};

export type AutomationDependencies = {
  modelIn(
    sql: DatabaseTransaction,
    scope: LearningScope,
    actorId: string,
  ): Promise<AutomationModel>;
  connect(model: AutomationModel): Promise<ResolvedModelConnection>;
  review?: typeof reviewWork;
  replay?: typeof replayPlanning;
};

type CandidateBase = LearningScope & {
  proposalId: string;
  reviewId: string;
  content: unknown;
  policyVersion: number;
  actorId: string;
  proposalAfterGrant: boolean;
};

type AdoptCandidate = CandidateBase & { phase: "adopt" };

type RecoverCandidate = CandidateBase & {
  phase: "recover";
  applicationId: string;
  appliedRevisionId: string;
  appliedVersion: number;
  activation: LearningActivation[];
};

export type Candidate = AdoptCandidate | RecoverCandidate;

export type RawCandidateRow = CandidateBase & {
  phase: "adopt" | "recover";
  applicationId: string | null;
  appliedRevisionId: string | null;
  appliedVersion: number | null;
  activation: unknown;
};

export type AdmittedTrial = Candidate & {
  id: string;
  token: string;
  plan: LearningComparisonPlan;
  model: AutomationModel;
};

export const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function currentTarget(
  row:
    | Pick<AdoptCandidate, "phase">
    | Pick<RecoverCandidate, "phase" | "appliedRevisionId" | "appliedVersion">,
  edit: LearningEdit,
) {
  if (row.phase === "adopt") return edit.target;
  return { ...edit.target, revisionId: row.appliedRevisionId, version: row.appliedVersion };
}

export function parseCandidateRow(row: RawCandidateRow): Candidate | null {
  const base: CandidateBase = {
    projectId: row.projectId,
    ownerId: row.ownerId,
    developerOnly: row.developerOnly,
    proposalId: row.proposalId,
    reviewId: row.reviewId,
    content: row.content,
    policyVersion: row.policyVersion,
    actorId: row.actorId,
    proposalAfterGrant: row.proposalAfterGrant,
  };
  if (row.phase === "adopt") return { ...base, phase: "adopt" };
  if (!row.applicationId || !row.appliedRevisionId || row.appliedVersion === null) return null;
  const activation = z.array(learningActivation).safeParse(row.activation);
  if (!activation.success) return null;
  return {
    ...base,
    phase: "recover",
    applicationId: row.applicationId,
    appliedRevisionId: row.appliedRevisionId,
    appliedVersion: row.appliedVersion,
    activation: activation.data,
  };
}

export function abandonRunningSteps(payload: Record<string, unknown>) {
  const steps = (payload["steps"] ?? []) as LearningTrialStepRecord[];
  const completedAt = new Date().toISOString();
  const runningStages = steps.filter((step) => step.state === "running").map((step) => step.stage);
  const nextSteps = steps.map((step) =>
    step.state === "running" ? { ...step, state: "uncertain", completedAt } : step,
  );
  return { runningStages, nextSteps };
}

export async function grantIn(sql: DatabaseTransaction, row: Candidate) {
  await learningAuthorityIn(sql, row.actorId, row);
  if (!(await learningEnabledIn(sql, row.projectId, row.ownerId)))
    throw new CommandError("forbidden", "Learning is paused");
  const slot = row.ownerId ?? "project";
  const [policyRow] = await drizzleTransaction(sql)
    .select({ learningPolicy: project.learningPolicy })
    .from(project)
    .where(eq(project.id, row.projectId));
  const policy = policyRow?.learningPolicy?.[slot];
  if (
    !policy?.automaticSkills ||
    policy.version !== row.policyVersion ||
    policy.updatedBy !== row.actorId
  )
    throw new CommandError("forbidden", "Automatic Skill permission changed");
}

export async function loadedIn(
  sql: DatabaseTransaction,
  targets: LearningTargets,
  row: Candidate,
  edit: LearningEdit,
  choiceVersion?: number,
) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended('kabiro-skills', 0))`;
  const db = drizzleTransaction(sql);
  const target = currentTarget(row, edit);
  const loaded = await targets.current(sql, target, row.actorId, row.projectId);
  const content = loaded.content;
  if (
    target.kind !== "skill" ||
    target.field !== "instructions" ||
    loaded.scope.scope !== (row.ownerId ? "personal" : "project") ||
    !content ||
    content.roles.length !== 1 ||
    content.roles[0] !== "planning" ||
    content.references.length ||
    content.files?.length ||
    content.sourceSkill ||
    content.origin ||
    content.manualOnly ||
    loaded.choices.length !== 1 ||
    loaded.choices.some((choice) => choice.role !== "planning" || choice.state !== "enable")
  )
    throw new CommandError(
      "conflict",
      "Only enabled, owning-scope, plain Planning Skill instructions qualify",
    );
  if (choiceVersion !== undefined && loaded.choices[0]?.version !== choiceVersion)
    throw new CommandError("conflict", "Skill activation changed during comparison");
  if (row.phase === "recover") {
    const [application] = await db
      .select({ id: proposalTable.id })
      .from(proposalTable)
      .where(
        and(
          eq(proposalTable.id, row.proposalId),
          isNotNull(proposalTable.application),
          eq(
            typedSQL<string>`${proposalTable.application}->>'id'`,
            typedSQL`${row.applicationId}::text`,
          ),
          eq(typedSQL<string>`${proposalTable.application}->>'state'`, "applied"),
          typedSQL<boolean>`(${proposalTable.application}->>'comparisonId') IS NOT NULL`,
          eq(
            typedSQL<string>`${proposalTable.application}->>'appliedRevisionId'`,
            typedSQL`${row.appliedRevisionId}::text`,
          ),
        ),
      );
    if (!application) throw new CommandError("conflict", "Applied guidance changed");
    if (
      row.activation.length !== 1 ||
      row.activation[0]?.afterVersion !== loaded.choices[0]?.version
    )
      throw new CommandError("conflict", "A newer Skill choice blocks automatic recovery");
  } else {
    const [proposal] = await db
      .select({ id: proposalTable.id })
      .from(proposalTable)
      .where(and(eq(proposalTable.id, row.proposalId), eq(proposalTable.state, "proposed")));
    if (!proposal) throw new CommandError("conflict", "The proposal already has a decision");
    const [reverted] = await db
      .select({ id: proposalTable.id })
      .from(proposalTable)
      .where(
        and(
          isNotNull(proposalTable.application),
          eq(typedSQL<string>`${proposalTable.application}->>'state'`, "reverted"),
          eq(typedSQL<string>`${proposalTable.application}->'target'->>'id'`, target.id),
          eq(typedSQL<string>`${proposalTable.content}->'edit'->>'after'`, edit.after),
        ),
      )
      .limit(1);
    if (reverted)
      throw new CommandError("conflict", "A reverted edit cannot be automatically repeated");
  }
  return loaded;
}

export async function expireStaleTrials(database: LearningDatabase) {
  const expired = await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const rows = await db
      .select({ id: operation.id, payload: operation.payload })
      .from(operation)
      .where(
        and(
          eq(operation.kind, "learning.trial"),
          eq(operation.state, "running"),
          lt(operation.leaseExpiresAt, typedSQL`now()`),
        ),
      )
      .for("update");
    const abandoned: Array<{ id: string; stage: number }> = [];
    for (const item of rows) {
      const { runningStages, nextSteps } = abandonRunningSteps(item.payload);
      for (const stage of runningStages) abandoned.push({ id: item.id, stage });
      const reason = "Comparison ownership expired. No paid step will be replayed.";
      await db
        .update(operation)
        .set({
          state: "uncertain",
          error: reason,
          payload: typedSQL`${operation.payload} || jsonb_build_object('steps', ${JSON.stringify(nextSteps)}::jsonb, 'reason', ${reason}::text)`,
          completedAt: typedSQL`now()`,
          updatedAt: typedSQL`now()`,
        })
        .where(
          and(
            eq(operation.id, item.id),
            eq(operation.kind, "learning.trial"),
            eq(operation.state, "running"),
          ),
        );
    }
    return abandoned;
  });
  for (const item of expired)
    await createUsageJournal(database).abandon(`learning-trial:${item.id}:${item.stage}`);
}

export async function queryCandidateRows(
  database: LearningDatabase,
  cursor: string,
): Promise<RawCandidateRow[]> {
  const phase = typedSQL<
    RawCandidateRow["phase"]
  >`case when ${proposalTable.application} is null then 'adopt' else 'recover' end`;
  const trialOp = alias(operation, "trial_op");
  const policyEntry = typedSQL`(${project.learningPolicy} -> coalesce(${learningReview.ownerId}::text, 'project'))`;
  return database.db
    .select({
      proposalId: proposalTable.id,
      reviewId: proposalTable.reviewId,
      content: proposalTable.content,
      projectId: learningReview.projectId,
      ownerId: learningReview.ownerId,
      developerOnly: learningReview.developerOnly,
      policyVersion: typedSQL<number>`(${policyEntry}->>'version')::int`,
      actorId: typedSQL<string>`${policyEntry}->>'updatedBy'`,
      phase,
      applicationId: typedSQL<string | null>`${proposalTable.application}->>'id'`,
      appliedRevisionId: typedSQL<
        string | null
      >`${proposalTable.application}->>'appliedRevisionId'`,
      appliedVersion: typedSQL<
        number | null
      >`(${proposalTable.application}->>'appliedVersion')::int`,
      activation: typedSQL<unknown>`${proposalTable.application}->'activation'`,
      proposalAfterGrant: typedSQL<boolean>`${learningReview.createdAt} >= (${policyEntry}->>'updatedAt')::timestamptz`,
    })
    .from(proposalTable)
    .innerJoin(learningReview, eq(learningReview.id, proposalTable.reviewId))
    .innerJoin(project, eq(project.id, learningReview.projectId))
    .where(
      and(
        typedSQL<boolean>`(${policyEntry}->>'enabled')::boolean = true`,
        typedSQL<boolean>`(${policyEntry}->>'automaticSkills')::boolean = true`,
        eq(learningReview.kind, "work"),
        eq(learningReview.state, "completed"),
        typedSQL<boolean>`not(${learningReview.input} @> '[{"activity":"setup"}]'::jsonb)`,
        eq(typedSQL<string>`${proposalTable.content}->'edit'->'target'->>'kind'`, "skill"),
        eq(typedSQL<string>`${proposalTable.content}->'edit'->'target'->>'field'`, "instructions"),
        or(
          and(eq(proposalTable.state, "proposed"), isNull(proposalTable.application)),
          and(
            isNotNull(proposalTable.application),
            eq(typedSQL<string>`${proposalTable.application}->>'state'`, "applied"),
            typedSQL<boolean>`(${proposalTable.application}->>'comparisonId') IS NOT NULL`,
          ),
        ),
        notExists(
          database.db
            .select({ id: trialOp.id })
            .from(trialOp)
            .where(
              and(
                eq(trialOp.kind, "learning.trial"),
                eq(trialOp.scopeType, "learning_proposal"),
                eq(trialOp.scopeId, typedSQL<string>`${proposalTable.id}::text`),
                eq(
                  trialOp.idempotencyKey,
                  typedSQL<string>`'learning.trial:'||${proposalTable.id}::text||':'||(${phase})`,
                ),
              ),
            ),
        ),
        gt(typedSQL<string>`${proposalTable.id}::text`, cursor),
      ),
    )
    .orderBy(proposalTable.id)
    .limit(24);
}

async function loadCompletedReviewsForTrial(db: LearningDrizzle, row: Candidate) {
  const originalReview = alias(learningReview, "original_review");
  const originalCreatedAt = db
    .select({ createdAt: originalReview.createdAt })
    .from(originalReview)
    .where(eq(originalReview.id, row.reviewId));
  const slot = row.ownerId ?? "project";
  const grantedAt = db
    .select({
      updatedAt: typedSQL<Date>`(${project.learningPolicy}->${slot}->>'updatedAt')::timestamptz`,
    })
    .from(project)
    .where(eq(project.id, row.projectId));
  return db
    .select({
      input: learningReview.input,
      result: learningReview.result,
      laterThanProposal: typedSQL<boolean>`${gt(learningReview.createdAt, originalCreatedAt)}`,
      afterGrant: typedSQL<boolean>`${learningReview.createdAt} >= (${grantedAt})`,
    })
    .from(learningReview)
    .where(
      and(
        eq(learningReview.projectId, row.projectId),
        row.ownerId === null
          ? isNull(learningReview.ownerId)
          : eq(learningReview.ownerId, row.ownerId),
        eq(learningReview.developerOnly, row.developerOnly),
        eq(learningReview.kind, "work"),
        eq(learningReview.state, "completed"),
        typedSQL<boolean>`not(${learningReview.input} @> '[{"activity":"setup"}]'::jsonb)`,
      ),
    )
    .orderBy(desc(learningReview.createdAt))
    .limit(12);
}

function matchesBaselineSkillTarget(params: {
  source: LearningCase;
  row: Candidate;
  edit: LearningEditValue;
  baselineTarget: ReturnType<typeof currentTarget>;
  loadedText: string;
}): boolean {
  const { source, row, edit, baselineTarget, loadedText } = params;
  if (
    source.projectId !== row.projectId ||
    source.ownerId !== row.ownerId ||
    source.developerOnly !== row.developerOnly ||
    !replayableCase(source)
  )
    return false;
  return source.targets.some(
    (item) =>
      item.target.kind === "skill" &&
      item.target.id === edit.target.id &&
      item.target.revisionId === baselineTarget.revisionId &&
      item.target.version === baselineTarget.version &&
      item.target.field === "instructions" &&
      !item.truncated &&
      item.text === loadedText,
  );
}

function collectTrialPool(params: {
  reviews: readonly ReviewRow[];
  row: Candidate;
  proposal: LearningProposalValue;
  edit: LearningEditValue;
  baselineTarget: ReturnType<typeof currentTarget>;
  loadedText: string;
}): { pool: PoolEntry[]; freshLinkedProblem: boolean } {
  const { reviews, row, proposal, edit, baselineTarget, loadedText } = params;
  const revisionId = baselineTarget.revisionId;
  const pool: PoolEntry[] = [];
  let freshLinkedProblem = false;
  for (const review of reviews) {
    const result = learningResult.parse(review.result);
    const cases = review.cases;
    const linkedFindings = result.findings.filter((finding) => {
      if (finding.relatedProposalId !== row.proposalId) return false;
      try {
        return digest(relatedProposalEdit(finding, cases)) === digest(edit);
      } catch (cause) {
        if (!(cause instanceof LearningResultRejected)) throw cause;
        return false;
      }
    });
    for (const source of cases) {
      if (pool.some((item) => item.source.id === source.id)) continue;
      if (!matchesBaselineSkillTarget({ source, row, edit, baselineTarget, loadedText })) continue;
      const verdict = result.cases.find((item) => item.caseId === source.id);
      const methodFinding = result.findings.some(
        (finding) =>
          finding.dimension === "method" &&
          finding.caseIds.includes(source.id) &&
          source.targets.some(
            (target) =>
              target.target.revisionId === revisionId &&
              finding.evidenceIds.includes(target.evidenceId),
          ),
      );
      const linked = linkedFindings.some((finding) => finding.caseIds.includes(source.id));
      const problem =
        verdict?.fulfillment === "problem" &&
        methodFinding &&
        (row.phase === "recover" || proposal.caseIds.includes(source.id) || linked);
      if (problem && linked && review.afterGrant && review.laterThanProposal)
        freshLinkedProblem = true;
      pool.push({
        source,
        problem,
        healthy:
          review.laterThanProposal &&
          verdict?.fulfillment === "supported" &&
          verdict.verification === "supported" &&
          !proposal.caseIds.includes(source.id),
      });
    }
  }
  return { pool, freshLinkedProblem };
}

function computeCandidateInstructions(
  phase: Candidate["phase"],
  edit: LearningEditValue,
  loaded: Awaited<ReturnType<typeof loadedIn>>,
): string | null {
  try {
    const after =
      phase === "recover"
        ? applyLearningEdit(loaded.text, { before: edit.after, after: edit.before })
        : applyLearningEdit(loaded.text, edit);
    const normalized = skillContentInput.parse({ ...loaded.content, instructions: after });
    return normalized.instructions === after ? after : null;
  } catch {
    return null;
  }
}

export async function admitTrial(
  database: LearningDatabase,
  targets: LearningTargets,
  dependencies: AutomationDependencies,
  row: Candidate,
): Promise<AdmittedTrial | null> {
  return database.client.begin(async (sql) => {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`learning-trial:${row.proposalId}:${row.phase}`}, 0))`;
    const db = drizzleTransaction(sql);
    const trialKey = `learning.trial:${row.proposalId}:${row.phase}`;
    const [existing] = await db
      .select({ id: operation.id })
      .from(operation)
      .where(and(eq(operation.kind, "learning.trial"), eq(operation.idempotencyKey, trialKey)));
    if (existing) return null; // A failed or uncertain comparison is never paid again.
    await grantIn(sql, row);
    const proposal = learningProposal.parse(row.content);
    if (!proposal.edit) return null;
    const edit = proposal.edit;
    const loaded = await loadedIn(sql, targets, row, edit);
    const [busy] = await db
      .select({ id: operation.id })
      .from(operation)
      .where(
        and(
          eq(operation.kind, "learning.trial"),
          eq(operation.state, "running"),
          eq(
            typedSQL<string>`${operation.payload}->'input'->'edit'->'target'->>'id'`,
            edit.target.id,
          ),
        ),
      );
    if (busy) return null;
    const baselineTarget = currentTarget(row, edit);
    const rawReviews = await loadCompletedReviewsForTrial(db, row);
    const reviews: ReviewRow[] = await Promise.all(
      rawReviews.map(async (review) => ({
        cases: await readLearningReviewInput(review.input),
        result: review.result,
        laterThanProposal: review.laterThanProposal,
        afterGrant: review.afterGrant,
      })),
    );
    const { pool, freshLinkedProblem } = collectTrialPool({
      reviews,
      row,
      proposal,
      edit,
      baselineTarget,
      loadedText: loaded.text,
    });
    // Renewed permission cannot activate an old proposal on old evidence alone.
    // A new, explicitly associated problem supplies current intent without
    // rewriting the proposal's original cases or repeating any paid review.
    if (row.phase === "adopt" && !row.proposalAfterGrant && !freshLinkedProblem) return null;
    const problems = pool.filter((item) => item.problem).slice(0, 2);
    const control = pool.find((item) => item.healthy && !problems.includes(item));
    if (problems.length !== 2 || !control) return null;
    const after = computeCandidateInstructions(row.phase, edit, loaded);
    if (after === null) return null;
    const choice = loaded.choices[0];
    if (!choice) throw new CommandError("conflict", "Skill activation is no longer available");
    const plan = learningComparisonPlan.parse({
      edit,
      baselineTarget,
      before: loaded.text,
      after,
      cases: [...problems.map((item) => item.source), control.source],
      problemIds: problems.map((item) => item.source.id),
      controlId: control.source.id,
      candidateFirst: Math.random() < 0.5,
      activationVersion: choice.version,
    });
    if (Buffer.byteLength(JSON.stringify(plan)) > 192 * 1024) return null;
    const model = await dependencies.modelIn(sql, row, row.actorId);
    const [calibrated] = await db
      .select({ id: learningReview.id })
      .from(learningReview)
      .where(
        and(
          eq(learningReview.judgeKey, model.judgeKey),
          eq(learningReview.kind, "calibration"),
          eq(learningReview.state, "completed"),
          eq(learningReview.calibrated, true),
        ),
      );
    if (!calibrated) return null;
    const id = crypto.randomUUID(),
      token = crypto.randomUUID();
    await db.insert(operation).values({
      id,
      kind: "learning.trial",
      scopeType: "learning_proposal",
      scopeId: row.proposalId,
      idempotencyKey: trialKey,
      activeKey: null,
      state: "running",
      leaseOwner: token,
      leaseExpiresAt: typedSQL`now()+interval '2 minutes'`,
      error: null,
      createdBy: row.actorId,
      payload: {
        id,
        proposalId: row.proposalId,
        phase: row.phase,
        actorId: row.actorId,
        policyVersion: row.policyVersion,
        modelId: model.modelId,
        modelConnection: model.reference ?? {
          endpoint: model.fallback?.baseURL,
          provider: model.fallback?.provider,
        },
        judgeKey: model.judgeKey,
        rubric: comparisonRubric,
        input: plan,
        inputDigest: digest(plan),
        result: null,
        reason: null,
        steps: [],
      },
    });
    return { ...row, id, token, plan, model };
  });
}
