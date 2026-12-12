import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, isNotNull, isNull, or, sql as typedSQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  type LearningTrialStepRecord,
  learningReview,
  project,
  learningProposal as proposalTable,
} from "#db/schema";
import {
  applyLearningEdit,
  comparisonRubric,
  type LearningCase,
  type LearningEdit,
  LearningResultRejected,
  learningComparisonPlan,
  learningProposal,
  learningResult,
  replayableCase,
} from "#domain/learning";
import type { ModelConnectionReference } from "#domain/models";
import { skillContentInput } from "#domain/skills-and-mcp";
import { createUsageJournal } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import type { reviewWork } from "./judge";
import { relatedProposalEdit } from "./prior-proposals";
import type { replayPlanning } from "./replay";
import {
  isLearningPolicyEnabled,
  type LearningDatabase,
  type LearningTargets,
  learningAuthorityIn,
  lockLearningPolicyIn,
  ownerPredicate,
  readLearningReviewInput,
} from "./support";
import { learningActivation } from "./targets";

export type { LearningDatabase, LearningTargets };
type Scope = { projectId: string; ownerId: string | null; developerOnly: boolean };
type Phase = "adopt" | "recover";
type Model = {
  modelId: string;
  reference: ModelConnectionReference | null;
  fallback: ResolvedModelConnection | null;
  judgeKey: string;
};
export type AutomationDependencies = {
  modelIn(sql: DatabaseTransaction, scope: Scope, actorId: string): Promise<Model>;
  connect(model: Model): Promise<ResolvedModelConnection>;
  review?: typeof reviewWork;
  replay?: typeof replayPlanning;
};
type BaseRow = Scope & {
  proposalId: string;
  reviewId: string;
  content: unknown;
  policyVersion: number;
  actorId: string;
  proposalAfterGrant: boolean;
};
export type Candidate =
  | (BaseRow & { phase: "adopt" })
  | (BaseRow & {
      phase: "recover";
      applicationId: string;
      appliedRevisionId: string;
      appliedVersion: number;
      activation: z.output<typeof learningActivation>[];
    });
export type AdmittedTrial = Candidate & {
  id: string;
  token: string;
  plan: z.output<typeof learningComparisonPlan>;
  model: Model;
};
export type LearningTrialRecord = {
  id: string;
  idempotencyKey: string;
  proposalId: string;
  phase: Phase;
  state: "running" | "completed" | "failed" | "uncertain";
  leaseOwner: string;
  leaseExpiresAt: string;
  error: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  result: Record<string, unknown> | null;
  payload: Record<string, unknown> & { steps: LearningTrialStepRecord[] };
};
type LearningProposalTrials = Partial<Record<Phase, LearningTrialRecord>>;

export const digest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const currentTarget = (row: Candidate, edit: LearningEdit) =>
  row.phase === "adopt"
    ? edit.target
    : { ...edit.target, revisionId: row.appliedRevisionId, version: row.appliedVersion };

export function readProposalTrials(raw: Record<string, unknown> | null | undefined) {
  const result: LearningProposalTrials = {};
  if (!raw || typeof raw !== "object") return result;
  for (const phase of ["adopt", "recover"] as const)
    if (raw[phase] && typeof raw[phase] === "object")
      result[phase] = raw[phase] as LearningTrialRecord;
  return result;
}

export function abandonRunningSteps(payload: { steps?: LearningTrialStepRecord[] }) {
  const steps = payload.steps ?? [];
  const completedAt = new Date().toISOString();
  return {
    runningStages: steps.filter((s) => s.state === "running").map((s) => s.stage),
    nextSteps: steps.map((s) =>
      s.state === "running"
        ? ({ ...s, state: "uncertain", completedAt } as LearningTrialStepRecord)
        : s,
    ),
  };
}

export async function grantIn(sql: DatabaseTransaction, row: Candidate) {
  await learningAuthorityIn(sql, row.actorId, row);
  const policies = await lockLearningPolicyIn(sql, row.projectId);
  if (!isLearningPolicyEnabled(policies, row.ownerId))
    throw new CommandError("forbidden", "Learning is paused");
  const p = policies?.[row.ownerId ?? "project"];
  if (!p?.automaticSkills || p.version !== row.policyVersion || p.updatedBy !== row.actorId)
    throw new CommandError("forbidden", "Automatic Skill permission changed");
}

export async function loadedIn(
  sql: DatabaseTransaction,
  targets: LearningTargets,
  row: Candidate,
  edit: LearningEdit,
  choiceVersion?: number,
) {
  const db = drizzleTransaction(sql);
  const target = currentTarget(row, edit);
  const loaded = await targets.current(sql, target, row.actorId, row.projectId);
  const { content: c, choices } = loaded;
  if (
    target.kind !== "skill" ||
    target.field !== "instructions" ||
    loaded.scope.scope !== (row.ownerId ? "personal" : "project") ||
    !c ||
    c.roles.length !== 1 ||
    c.roles[0] !== "planning" ||
    c.references.length ||
    c.files?.length ||
    c.sourceSkill ||
    c.origin ||
    c.manualOnly ||
    choices.length !== 1 ||
    choices.some((ch) => ch.role !== "planning" || ch.state !== "enable")
  )
    throw new CommandError(
      "conflict",
      "Only enabled, owning-scope, plain Planning Skill instructions qualify",
    );
  if (choiceVersion !== undefined && choices[0]?.version !== choiceVersion)
    throw new CommandError("conflict", "Skill activation changed during comparison");

  const appCol = proposalTable.application;
  if (row.phase === "recover") {
    const [app] = await db
      .select({ id: proposalTable.id })
      .from(proposalTable)
      .where(
        and(
          eq(proposalTable.id, row.proposalId),
          isNotNull(appCol),
          eq(typedSQL<string>`${appCol}->>'id'`, typedSQL`${row.applicationId}::text`),
          eq(typedSQL<string>`${appCol}->>'state'`, "applied"),
          typedSQL<boolean>`(${appCol}->>'comparisonId') IS NOT NULL`,
          eq(
            typedSQL<string>`${appCol}->>'appliedRevisionId'`,
            typedSQL`${row.appliedRevisionId}::text`,
          ),
        ),
      );
    if (!app) throw new CommandError("conflict", "Applied guidance changed");
    if (row.activation.length !== 1 || row.activation[0]?.afterVersion !== choices[0]?.version)
      throw new CommandError("conflict", "A newer Skill choice blocks automatic recovery");
    return loaded;
  }

  const [[proposal], [reverted]] = await Promise.all([
    db
      .select({ id: proposalTable.id })
      .from(proposalTable)
      .where(and(eq(proposalTable.id, row.proposalId), eq(proposalTable.state, "proposed"))),
    db
      .select({ id: proposalTable.id })
      .from(proposalTable)
      .where(
        and(
          isNotNull(appCol),
          eq(typedSQL<string>`${appCol}->>'state'`, "reverted"),
          eq(typedSQL<string>`${appCol}->'target'->>'id'`, target.id),
          eq(typedSQL<string>`${proposalTable.content}->'edit'->>'after'`, edit.after),
        ),
      )
      .limit(1),
  ]);
  if (!proposal) throw new CommandError("conflict", "The proposal already has a decision");
  if (reverted)
    throw new CommandError("conflict", "A reverted edit cannot be automatically repeated");
  return loaded;
}

export async function expireStaleTrials(database: LearningDatabase) {
  const expired = await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const expiredFor = (phase: Phase) =>
      and(
        eq(typedSQL<string>`${proposalTable.trial}->${phase}->>'state'`, "running"),
        typedSQL<boolean>`(${proposalTable.trial}->${phase}->>'leaseExpiresAt')::timestamptz < now()`,
      );
    const adoptExp = expiredFor("adopt");
    const recoverExp = expiredFor("recover");
    const rows = await db
      .select({
        id: proposalTable.id,
        trial: proposalTable.trial,
        adoptExp: typedSQL<boolean>`coalesce(${adoptExp}, false)`,
        recoverExp: typedSQL<boolean>`coalesce(${recoverExp}, false)`,
        now: typedSQL<Date>`now()`,
      })
      .from(proposalTable)
      .where(and(isNotNull(proposalTable.trial), or(adoptExp, recoverExp)))
      .orderBy(asc(proposalTable.id))
      .for("no key update");

    const abandoned: Array<{ id: string; stage: number }> = [];
    const reason = "Comparison ownership expired. No paid step will be replayed.";
    for (const item of rows) {
      const trials = readProposalTrials(item.trial);
      const next: LearningProposalTrials = { ...trials };
      const nowIso = new Date(item.now).toISOString();
      let changed = false;
      for (const phase of ["adopt", "recover"] as const) {
        const entry = trials[phase];
        if (!(phase === "adopt" ? item.adoptExp : item.recoverExp) || entry?.state !== "running")
          continue;
        const { runningStages, nextSteps } = abandonRunningSteps(entry.payload);
        for (const stage of runningStages) abandoned.push({ id: entry.id, stage });
        next[phase] = {
          ...entry,
          state: "uncertain",
          error: reason,
          completedAt: nowIso,
          updatedAt: nowIso,
          payload: { ...entry.payload, steps: nextSteps, reason },
        };
        changed = true;
      }
      if (changed)
        await db.update(proposalTable).set({ trial: next }).where(eq(proposalTable.id, item.id));
    }
    return abandoned;
  });
  for (const item of expired)
    await createUsageJournal(database).abandon(`learning-trial:${item.id}:${item.stage}`);
}

export async function queryCandidateRows(
  database: LearningDatabase,
  cursor: string,
): Promise<Candidate[]> {
  const phase = typedSQL<Phase>`case when ${proposalTable.application} is null then 'adopt' else 'recover' end`;
  const policy = typedSQL`(${project.learningPolicy} -> coalesce(${learningReview.ownerId}::text, 'project'))`;
  const app = proposalTable.application;
  const rows = await database.db
    .select({
      proposalId: proposalTable.id,
      reviewId: proposalTable.reviewId,
      content: proposalTable.content,
      projectId: learningReview.projectId,
      ownerId: learningReview.ownerId,
      developerOnly: learningReview.developerOnly,
      policyVersion: typedSQL<number>`(${policy}->>'version')::int`,
      actorId: typedSQL<string>`${policy}->>'updatedBy'`,
      phase,
      applicationId: typedSQL<string | null>`${app}->>'id'`,
      appliedRevisionId: typedSQL<string | null>`${app}->>'appliedRevisionId'`,
      appliedVersion: typedSQL<number | null>`(${app}->>'appliedVersion')::int`,
      activation: typedSQL<unknown>`${app}->'activation'`,
      proposalAfterGrant: typedSQL<boolean>`${learningReview.createdAt} >= (${policy}->>'updatedAt')::timestamptz`,
    })
    .from(proposalTable)
    .innerJoin(learningReview, eq(learningReview.id, proposalTable.reviewId))
    .innerJoin(project, eq(project.id, learningReview.projectId))
    .where(
      and(
        typedSQL<boolean>`(${policy}->>'enabled')::boolean = true`,
        typedSQL<boolean>`(${policy}->>'automaticSkills')::boolean = true`,
        eq(learningReview.kind, "work"),
        eq(learningReview.state, "completed"),
        typedSQL<boolean>`not(${learningReview.input} @> '[{"activity":"setup"}]'::jsonb)`,
        eq(typedSQL<string>`${proposalTable.content}->'edit'->'target'->>'kind'`, "skill"),
        eq(typedSQL<string>`${proposalTable.content}->'edit'->'target'->>'field'`, "instructions"),
        or(
          and(eq(proposalTable.state, "proposed"), isNull(app)),
          and(
            isNotNull(app),
            eq(typedSQL<string>`${app}->>'state'`, "applied"),
            typedSQL<boolean>`(${app}->>'comparisonId') IS NOT NULL`,
          ),
        ),
        typedSQL<boolean>`(${proposalTable.trial} IS NULL OR (${proposalTable.trial} -> (${phase})) IS NULL)`,
        gt(typedSQL<string>`${proposalTable.id}::text`, cursor),
      ),
    )
    .orderBy(asc(proposalTable.id))
    .limit(24);
  return rows.flatMap((row): Candidate[] => {
    if (row.phase === "adopt") return [{ ...row, phase: "adopt" }];
    if (!row.applicationId || !row.appliedRevisionId || row.appliedVersion === null) return [];
    const activation = z.array(learningActivation).safeParse(row.activation);
    return activation.success
      ? [
          {
            ...row,
            phase: "recover",
            applicationId: row.applicationId,
            appliedRevisionId: row.appliedRevisionId,
            appliedVersion: row.appliedVersion,
            activation: activation.data,
          },
        ]
      : [];
  });
}

function matchesBaseline(
  source: LearningCase,
  row: Candidate,
  edit: LearningEdit,
  baseline: LearningEdit["target"],
  loadedText: string,
) {
  return (
    source.projectId === row.projectId &&
    source.ownerId === row.ownerId &&
    source.developerOnly === row.developerOnly &&
    replayableCase(source) &&
    source.targets.some(
      (t) =>
        t.target.kind === "skill" &&
        t.target.id === edit.target.id &&
        t.target.revisionId === baseline.revisionId &&
        t.target.version === baseline.version &&
        t.target.field === "instructions" &&
        !t.truncated &&
        t.text === loadedText,
    )
  );
}

type DecodedCandidateReview = {
  cases: LearningCase[];
  result: z.output<typeof learningResult>;
  laterThanProposal: boolean;
  afterGrant: boolean;
};

async function loadCandidateReviewPool(
  database: LearningDatabase,
  row: Candidate,
): Promise<DecodedCandidateReview[]> {
  const db = database.db;
  const orig = alias(learningReview, "original_review");
  const origAt = db
    .select({ createdAt: orig.createdAt })
    .from(orig)
    .where(eq(orig.id, row.reviewId));
  const grantAt = db
    .select({
      updatedAt: typedSQL<Date>`(${project.learningPolicy}->${row.ownerId ?? "project"}->>'updatedAt')::timestamptz`,
    })
    .from(project)
    .where(eq(project.id, row.projectId));
  const rawReviews = await db
    .select({
      input: learningReview.input,
      result: learningReview.result,
      laterThanProposal: typedSQL<boolean>`${gt(learningReview.createdAt, origAt)}`,
      afterGrant: typedSQL<boolean>`${learningReview.createdAt} >= (${grantAt})`,
    })
    .from(learningReview)
    .where(
      and(
        eq(learningReview.projectId, row.projectId),
        ownerPredicate(learningReview.ownerId, row.ownerId),
        eq(learningReview.developerOnly, row.developerOnly),
        eq(learningReview.kind, "work"),
        eq(learningReview.state, "completed"),
        typedSQL<boolean>`not(${learningReview.input} @> '[{"activity":"setup"}]'::jsonb)`,
      ),
    )
    .orderBy(desc(learningReview.createdAt))
    .limit(12);

  return Promise.all(
    rawReviews.map(async (review) => ({
      cases: await readLearningReviewInput(review.input),
      result: learningResult.parse(review.result),
      laterThanProposal: review.laterThanProposal,
      afterGrant: review.afterGrant,
    })),
  );
}

function buildTrialPool(
  decodedReviews: readonly DecodedCandidateReview[],
  row: Candidate,
  proposal: z.output<typeof learningProposal>,
  edit: LearningEdit,
  baseline: LearningEdit["target"],
  loadedText: string,
) {
  const editDigest = digest(edit);
  const pool: Array<{ source: LearningCase; problem: boolean; healthy: boolean }> = [];
  const seen = new Set<string>();
  let freshLinkedProblem = false;
  for (const review of decodedReviews) {
    const { cases, result } = review;
    const linkedIds = new Set(
      result.findings
        .filter((f) => {
          if (f.relatedProposalId !== row.proposalId) return false;
          try {
            return digest(relatedProposalEdit(f, cases)) === editDigest;
          } catch (cause) {
            if (!(cause instanceof LearningResultRejected)) throw cause;
            return false;
          }
        })
        .flatMap((f) => f.caseIds),
    );
    for (const source of cases) {
      if (seen.has(source.id) || !matchesBaseline(source, row, edit, baseline, loadedText))
        continue;
      seen.add(source.id);
      const verdict = result.cases.find((c) => c.caseId === source.id);
      const methodFinding = result.findings.some(
        (f) =>
          f.dimension === "method" &&
          f.caseIds.includes(source.id) &&
          source.targets.some(
            (t) =>
              t.target.revisionId === baseline.revisionId && f.evidenceIds.includes(t.evidenceId),
          ),
      );
      const linked = linkedIds.has(source.id);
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

function candidateInstructions(
  phase: Phase,
  edit: LearningEdit,
  loaded: Awaited<ReturnType<typeof loadedIn>>,
) {
  try {
    const applied = applyLearningEdit(
      loaded.text,
      phase === "recover" ? { before: edit.after, after: edit.before } : edit,
    );
    return skillContentInput.parse({ ...loaded.content, instructions: applied }).instructions ===
      applied
      ? applied
      : null;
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
  const proposal = learningProposal.parse(row.content);
  if (!proposal.edit) return null;
  const edit = proposal.edit;
  const baselineTarget = currentTarget(row, edit);
  // Load object-storage review inputs outside the locked commit transaction.
  const decodedReviews = await loadCandidateReviewPool(database, row);

  return database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    // Global lock order: account_access -> project_membership -> project -> learning_proposal.
    await grantIn(sql, row);
    const loaded = await loadedIn(sql, targets, row, edit);
    const model = await dependencies.modelIn(sql, row, row.actorId);

    const [locked] = await db
      .select({
        id: proposalTable.id,
        state: proposalTable.state,
        application: proposalTable.application,
        trial: proposalTable.trial,
        now: typedSQL<Date>`now()`,
        leaseExpiresAt: typedSQL<Date>`now() + interval '2 minutes'`,
      })
      .from(proposalTable)
      .where(eq(proposalTable.id, row.proposalId))
      .for("no key update");
    const existingTrials = readProposalTrials(locked?.trial);
    if (!locked || existingTrials[row.phase]) return null;
    if (row.phase === "adopt") {
      if (locked.state !== "proposed")
        throw new CommandError("conflict", "The proposal already has a decision");
    } else {
      const app = locked.application;
      if (
        !app ||
        app.id !== row.applicationId ||
        app.state !== "applied" ||
        !app.comparisonId ||
        app.appliedRevisionId !== row.appliedRevisionId
      )
        throw new CommandError("conflict", "Applied guidance changed");
    }

    const busyPhase = (phase: Phase) =>
      and(
        eq(typedSQL<string>`${proposalTable.trial}->${phase}->>'state'`, "running"),
        eq(
          typedSQL<string>`${proposalTable.trial}->${phase}->'payload'->'input'->'edit'->'target'->>'id'`,
          edit.target.id,
        ),
      );
    const [busy] = await db
      .select({ id: proposalTable.id })
      .from(proposalTable)
      .where(and(isNotNull(proposalTable.trial), or(busyPhase("adopt"), busyPhase("recover"))))
      .limit(1);
    if (busy) return null;

    const { pool, freshLinkedProblem } = buildTrialPool(
      decodedReviews,
      row,
      proposal,
      edit,
      baselineTarget,
      loaded.text,
    );
    if (row.phase === "adopt" && !row.proposalAfterGrant && !freshLinkedProblem) return null;
    const problems = pool.filter((i) => i.problem).slice(0, 2);
    const control = pool.find((i) => i.healthy && !problems.includes(i));
    const after = candidateInstructions(row.phase, edit, loaded);
    if (problems.length !== 2 || !control || after === null) return null;

    const choice = loaded.choices[0];
    if (!choice) throw new CommandError("conflict", "Skill activation is no longer available");
    const plan = learningComparisonPlan.parse({
      edit,
      baselineTarget,
      before: loaded.text,
      after,
      cases: [...problems.map((p) => p.source), control.source],
      problemIds: problems.map((p) => p.source.id),
      controlId: control.source.id,
      candidateFirst: Math.random() < 0.5,
      activationVersion: choice.version,
    });
    if (Buffer.byteLength(JSON.stringify(plan)) > 192 * 1024) return null;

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

    const id = crypto.randomUUID();
    const token = crypto.randomUUID();
    const nowIso = new Date(locked.now).toISOString();
    const nextTrials: LearningProposalTrials = {
      ...existingTrials,
      [row.phase]: {
        id,
        idempotencyKey: `learning.trial:${row.proposalId}:${row.phase}`,
        proposalId: row.proposalId,
        phase: row.phase,
        state: "running",
        leaseOwner: token,
        leaseExpiresAt: new Date(locked.leaseExpiresAt).toISOString(),
        error: null,
        createdBy: row.actorId,
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: null,
        result: null,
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
      },
    };
    const [updated] = await db
      .update(proposalTable)
      .set({ trial: nextTrials })
      .where(
        and(
          eq(proposalTable.id, row.proposalId),
          typedSQL<boolean>`(${proposalTable.trial} IS NULL OR (${proposalTable.trial} -> ${row.phase}) IS NULL)`,
        ),
      )
      .returning({ id: proposalTable.id });
    return updated ? { ...row, id, token, plan, model } : null;
  });
}
