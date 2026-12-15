import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  type SQL,
  sql as typedSQL,
} from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  learningCase as caseRecord,
  learningReview,
  project,
  learningProposal as proposalRecord,
  usageOperation,
} from "#db/schema";
import {
  type LearningView,
  learningCase,
  learningEdit,
  learningProposal,
  learningResult,
  learningTarget,
} from "#domain/learning";
import { loadRepoAuditSummary } from "./runner";
import {
  isProjectRuntimeReadyIn,
  type LearningAccess,
  type LearningDatabase,
  type LearningTargets,
  pendingReviewRequests,
  resolveLearningRights,
  tryAuthorizeTargets,
} from "./support";
import { learningEditDigest, learningTargetKey } from "./targets";

type ViewDrizzle = ReturnType<typeof drizzleTransaction>;

const reviewFields = {
  id: learningReview.id,
  kind: learningReview.kind,
  commitSha: learningReview.commitSha,
  state: learningReview.state,
  modelId: learningReview.modelId,
  rubric: learningReview.rubric,
  reason: learningReview.reason,
  createdAt: learningReview.createdAt,
  completedAt: learningReview.completedAt,
  result: learningReview.result,
  cases: learningReview.input,
};

const toIso = (value: Date | string) => new Date(value).toISOString();
const toIsoOrNull = (value: Date | string | null) => (value ? toIso(value) : null);
const n0 = (expr: SQL) => typedSQL<number>`coalesce(${expr},0)`;
const cnt = (filter?: SQL) =>
  filter
    ? typedSQL<number>`count(*) FILTER(WHERE ${filter})::int`
    : typedSQL<number>`count(*)::int`;
const utcDay = (col: unknown) => typedSQL<string>`(${col} AT TIME ZONE 'UTC')::date`;

const selectReviews = (db: ViewDrizzle, where: SQL | undefined, limit?: number) => {
  const q = db
    .select(reviewFields)
    .from(learningReview)
    .where(and(ne(learningReview.state, "requested"), where))
    .orderBy(desc(learningReview.createdAt));
  return limit ? q.limit(limit) : q;
};

async function loadQueueStatus(
  db: ViewDrizzle,
  database: LearningDatabase,
  projectId: string | null,
) {
  if (!projectId)
    return {
      runtimeReady: true,
      waiting: 0,
      waitingSince: null,
      reviewRunning: false,
      reviewRequestedAt: null,
      auditRunning: false,
      auditRequestedAt: null,
      lastAuditAt: null,
      lastAuditCommitSha: null,
      mergedSinceLastAudit: 0,
    };

  const [[waiting], runningRows, requests, auditSummary, runtimeReady] = await Promise.all([
    db
      .select({
        count: count(),
        since: typedSQL`min(${caseRecord.settledAt})`.mapWith(caseRecord.settledAt),
      })
      .from(caseRecord)
      .where(
        and(
          eq(caseRecord.projectId, projectId),
          eq(caseRecord.selected, true),
          isNull(caseRecord.batchId),
        ),
      ),
    db
      .select({ kind: learningReview.kind })
      .from(learningReview)
      .where(and(eq(learningReview.projectId, projectId), eq(learningReview.state, "running"))),
    pendingReviewRequests(database.client, projectId),
    loadRepoAuditSummary(db, projectId),
    isProjectRuntimeReadyIn(database.client, projectId),
  ]);

  const workReq = requests.find((item) => item.kind === "work");
  const auditReq = requests.find((item) => item.kind === "repo-audit");
  return {
    runtimeReady,
    waiting: waiting?.count ?? 0,
    waitingSince: waiting?.count && waiting.since ? toIso(waiting.since) : null,
    reviewRunning: runningRows.some((r) => r.kind === "work"),
    reviewRequestedAt: workReq ? toIso(workReq.requestedAt) : null,
    auditRunning: runningRows.some((r) => r.kind === "repo-audit"),
    auditRequestedAt: auditReq ? toIso(auditReq.requestedAt) : null,
    lastAuditAt: auditSummary.lastAuditAt,
    lastAuditCommitSha: auditSummary.lastAuditCommitSha,
    mergedSinceLastAudit: auditSummary.mergedSinceLastAudit,
  };
}

async function loadDailyMetrics(db: ViewDrizzle, projectId: string | null) {
  const start = typedSQL`((now() AT TIME ZONE 'UTC')::date-27) AT TIME ZONE 'UTC'`;
  const [opDay, costDay, caseDay] = [
    utcDay(usageOperation.settledAt),
    utcDay(usageOperation.createdAt),
    utcDay(caseRecord.settledAt),
  ];
  const projectScope = projectId ? eq(usageOperation.projectId, projectId) : undefined;
  const caseScope = projectId ? eq(caseRecord.projectId, projectId) : undefined;

  const d = db
    .$with("dates")
    .as(
      db
        .select({ day: typedSQL<string>`date_series.day::date`.as("day") })
        .from(
          typedSQL`generate_series((now() AT TIME ZONE 'UTC')::date-27,(now() AT TIME ZONE 'UTC')::date,interval '1 day') date_series(day)`,
        ),
    );
  const o = db.$with("operations").as(
    db
      .select({
        day: opDay.as("day"),
        operations: cnt().as("operations"),
        completed: cnt(typedSQL`${usageOperation.outcome}='completed'`).as("completed"),
        failed: cnt(typedSQL`${usageOperation.outcome} IN ('failed','interrupted')`).as("failed"),
        unknown: cnt(typedSQL`${usageOperation.outcome}='unknown'`).as("unknown"),
        missingUsage: typedSQL<boolean>`bool_or(${usageOperation.steps} = 0)`.as("missing_usage"),
        elapsed: typedSQL<
          number | null
        >`percentile_cont(0.5) WITHIN GROUP(ORDER BY extract(epoch FROM ${usageOperation.settledAt}-${usageOperation.createdAt}))::float8`.as(
          "elapsed",
        ),
      })
      .from(usageOperation)
      .where(
        and(
          gte(usageOperation.settledAt, start),
          projectScope,
          notInArray(usageOperation.purpose, ["probe", "learning"]),
        ),
      )
      .groupBy(opDay),
  );
  const c = db.$with("costs").as(
    db
      .select({
        day: costDay.as("day"),
        incomplete: typedSQL<boolean>`bool_or(${usageOperation.hasUnknown})`.as("incomplete"),
      })
      .from(usageOperation)
      .where(
        and(
          gte(usageOperation.createdAt, start),
          projectScope,
          ne(usageOperation.purpose, "probe"),
          typedSQL`(${usageOperation.steps} > 0 OR ${usageOperation.hasUnknown})`,
        ),
      )
      .groupBy(costDay),
  );
  const v = db.$with("covered").as(
    db
      .select({
        day: caseDay.as("day"),
        observed: cnt().as("observed"),
        selected: cnt(typedSQL`${caseRecord.selected}`).as("selected"),
        reviewed: typedSQL<number>`count(verdict.value)::int`.as("reviewed"),
        supported: cnt(typedSQL`verdict.value->>'fulfillment'='supported'`).as("supported"),
        problems: cnt(typedSQL`verdict.value->>'fulfillment'='problem'`).as("problems"),
        avoidable: cnt(typedSQL`verdict.value->>'rework'='avoidable'`).as("avoidable"),
        reworkKnown: cnt(typedSQL`verdict.value->>'rework' IN ('avoidable','necessary')`).as(
          "rework_known",
        ),
      })
      .from(caseRecord)
      .leftJoin(
        learningReview,
        and(eq(learningReview.id, caseRecord.batchId), eq(learningReview.state, "completed")),
      )
      .leftJoin(
        typedSQL`LATERAL jsonb_array_elements(${learningReview.result}->'cases') verdict(value)`,
        typedSQL`verdict.value->>'caseId'=${caseRecord.id}`,
      )
      .where(and(gte(caseRecord.settledAt, start), caseScope))
      .groupBy(caseDay),
  );
  const col0 = (cte: unknown, col: unknown) => n0(typedSQL`${cte}.${col}`);
  const dayEq = (cte: { day: unknown }) => typedSQL`${cte}.${cte.day} = ${d}.${d.day}`;
  return db
    .with(d, o, c, v)
    .select({
      date: typedSQL<string>`${d}.${d.day}::text`,
      operations: col0(o, o.operations),
      completed: col0(o, o.completed),
      failed: col0(o, o.failed),
      unknown: col0(o, o.unknown),
      incomplete: typedSQL<boolean>`coalesce(${c}.${c.incomplete},false) OR coalesce(${o}.${o.missingUsage},false)`,
      elapsedSeconds: o.elapsed,
      observed: col0(v, v.observed),
      selected: col0(v, v.selected),
      reviewed: col0(v, v.reviewed),
      supported: col0(v, v.supported),
      problems: col0(v, v.problems),
      avoidable: col0(v, v.avoidable),
      reworkKnown: col0(v, v.reworkKnown),
    })
    .from(d)
    .leftJoin(o, dayEq(o))
    .leftJoin(c, dayEq(c))
    .leftJoin(v, dayEq(v))
    .orderBy(asc(typedSQL`${d}.${d.day}`));
}

async function loadApplications(db: ViewDrizzle, projectId: string | null) {
  if (!projectId) return [];
  const app = proposalRecord.application;
  return db
    .select({
      id: typedSQL<string>`${app}->>'id'`,
      proposalId: proposalRecord.id,
      target: typedSQL<unknown>`${app}->'target'`,
      title: typedSQL<string>`${proposalRecord.content}->>'title'`,
      edit: typedSQL<unknown>`${proposalRecord.content}->'edit'`,
      appliedRevisionId: typedSQL<string>`${app}->>'appliedRevisionId'`,
      appliedVersion: typedSQL<number>`(${app}->>'appliedVersion')::int`,
      state: typedSQL<"applied" | "reverted">`${app}->>'state'`,
      createdAt: typedSQL<string>`${app}->>'createdAt'`,
      revertedAt: typedSQL<string | null>`${app}->>'revertedAt'`,
    })
    .from(proposalRecord)
    .innerJoin(learningReview, eq(learningReview.id, proposalRecord.reviewId))
    .where(and(eq(learningReview.projectId, projectId), isNotNull(app)))
    .orderBy(desc(typedSQL`(${app}->>'createdAt')::timestamptz`))
    .limit(24);
}

export async function loadLearningView(
  database: LearningDatabase,
  targets: LearningTargets,
  userId: string,
  projectId: string | null,
  access?: LearningAccess,
): Promise<LearningView> {
  const db = drizzleTransaction(database.client);
  const permitted = await resolveLearningRights(database, userId, projectId, access);
  const reviewWhere = projectId ? eq(learningReview.projectId, projectId) : undefined;

  const [policyRow, days, queue, initialReviews, proposals, applications] = await Promise.all([
    projectId
      ? db
          .select({ learningPolicy: project.learningPolicy })
          .from(project)
          .where(eq(project.id, projectId))
          .then((r) => r[0])
      : undefined,
    loadDailyMetrics(db, projectId),
    loadQueueStatus(db, database, projectId),
    projectId ? selectReviews(db, reviewWhere, 12) : [],
    projectId
      ? db
          .select({
            id: proposalRecord.id,
            reviewId: proposalRecord.reviewId,
            content: proposalRecord.content,
            state: proposalRecord.state,
            ticketId: proposalRecord.ticketId,
          })
          .from(proposalRecord)
          .innerJoin(learningReview, eq(learningReview.id, proposalRecord.reviewId))
          .where(reviewWhere)
          .orderBy(desc(learningReview.createdAt), asc(proposalRecord.ordinal))
          .limit(24)
      : [],
    loadApplications(db, projectId),
  ]);

  const knownReviewIds = new Set(initialReviews.map((r) => r.id));
  const missingIds = [...new Set(proposals.map((p) => p.reviewId))].filter(
    (id) => !knownReviewIds.has(id),
  );
  const extraReviews =
    projectId && missingIds.length
      ? await selectReviews(db, and(inArray(learningReview.id, missingIds), reviewWhere))
      : [];

  const parsedProposals = proposals.map((row) => ({
    row,
    content: learningProposal.parse(row.content),
  }));
  const parsedApplications = applications.map((row) => ({
    row,
    target: learningTarget.parse(row.target),
  }));
  const authByKey = await tryAuthorizeTargets(
    database,
    targets,
    [
      ...parsedProposals.flatMap(({ content }) => (content.edit ? [content.edit.target] : [])),
      ...parsedApplications.map(({ target }) => target),
    ],
    userId,
    projectId,
  );

  const proposalViews = parsedProposals.map(({ row, content }) => {
    const auth = content.edit
      ? (authByKey.get(learningTargetKey(content.edit.target)) ?? null)
      : null;
    return {
      ...row,
      content,
      editDigest: content.edit ? learningEditDigest(content.edit) : null,
      canApply: auth?.ok ?? false,
      applyBlockedReason: auth && !auth.ok ? auth.reason : null,
      targetScope: auth?.ok ? auth.scope : null,
      targetLabel: auth?.ok ? auth.label : null,
    };
  });

  const applicationViews = parsedApplications.map(({ row, target }) => {
    const auth = authByKey.get(learningTargetKey(target)) ?? null;
    return {
      ...row,
      target,
      edit: learningEdit.parse(row.edit),
      canRevert: Boolean(auth?.ok && row.state === "applied"),
      targetLabel: auth?.ok ? auth.label : null,
      targetScope: auth?.ok ? auth.scope : null,
      createdAt: toIso(row.createdAt),
      revertedAt: toIsoOrNull(row.revertedAt),
    };
  });

  const resolvedReviews = [...initialReviews, ...extraReviews].map((row) => ({
    ...row,
    state: row.state === "requested" ? ("running" as const) : row.state,
    kind: row.kind,
    commitSha: row.commitSha ?? null,
    result: row.result ? learningResult.parse(row.result) : null,
    cases:
      Array.isArray(row.cases) && row.cases.length === 0
        ? []
        : z.array(learningCase).parse(row.cases),
    createdAt: toIso(row.createdAt),
    completedAt: toIsoOrNull(row.completedAt),
  }));

  const policy = policyRow?.learningPolicy?.["project"];
  return {
    projectId,
    detailScope: projectId ? "project" : "kabiro",
    enabled: policy?.enabled !== false,
    canManage: Boolean(projectId && (permitted.developer || permitted.manager)),
    version: policy?.version ?? 0,
    days: [...days],
    ...queue,
    reviews: resolvedReviews,
    proposals: proposalViews,
    applications: applicationViews,
  };
}
