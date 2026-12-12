import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notInArray,
  type SQL,
  sql as typedSQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { drizzleTransaction } from "#db/client";
import {
  learningCase as caseRecord,
  learningReview,
  project,
  learningProposal as proposalRecord,
  usageEntry,
  usageOperation,
} from "#db/schema";
import {
  learningProposal,
  learningTarget,
  learningView,
  maxCalibrationGrades,
} from "#domain/learning";
import { CommandError } from "../../shared/command-error";
import {
  caseVisibility,
  type LearningAccess,
  type LearningDatabase,
  type LearningRights,
  type LearningTargets,
  ownerPredicate,
  pendingReviewRequests,
  readLearningCaseSnapshot,
  readLearningReviewInput,
  resolveLearningRights,
  reviewVisibility,
  tryAuthorizeTarget,
} from "./support";
import { learningEditDigest } from "./targets";

type ViewDrizzle = ReturnType<typeof drizzleTransaction>;

const reviewFields = {
  id: learningReview.id,
  kind: learningReview.kind,
  state: learningReview.state,
  modelId: learningReview.modelId,
  rubric: learningReview.rubric,
  calibrated: learningReview.calibrated,
  reason: learningReview.reason,
  createdAt: learningReview.createdAt,
  completedAt: learningReview.completedAt,
  result: learningReview.result,
  cases: learningReview.input,
};

const n0 = (expr: SQL) => typedSQL<number>`coalesce(${expr},0)`;
const cnt = (filter?: SQL) =>
  filter
    ? typedSQL<number>`count(*) FILTER(WHERE ${filter})::int`
    : typedSQL<number>`count(*)::int`;

async function loadCalibrationStatus(db: ViewDrizzle, projectId: string | null) {
  if (!projectId) return { state: "none" as const, attempts: 0, modelId: null };
  const [latest] = await db
    .select({
      judgeKey: learningReview.judgeKey,
      state: learningReview.state,
      calibrated: learningReview.calibrated,
      modelId: learningReview.modelId,
    })
    .from(learningReview)
    .where(eq(learningReview.kind, "calibration"))
    .orderBy(desc(learningReview.createdAt))
    .limit(1);
  if (!latest) return { state: "none" as const, attempts: 0, modelId: null };
  const [wrong] = await db
    .select({ count: count() })
    .from(learningReview)
    .where(
      and(
        eq(learningReview.kind, "calibration"),
        eq(learningReview.judgeKey, latest.judgeKey),
        eq(learningReview.state, "completed"),
        eq(learningReview.calibrated, false),
      ),
    );
  const attempts = wrong?.count ?? 0;
  const state =
    latest.state === "running"
      ? "running"
      : latest.state !== "completed"
        ? "unconfirmed"
        : latest.calibrated
          ? "passed"
          : attempts >= maxCalibrationGrades
            ? "closed"
            : "retrying";
  return { state, attempts, modelId: latest.modelId } as const;
}

async function loadQueueStatus(
  db: ViewDrizzle,
  database: LearningDatabase,
  projectId: string | null,
  ownerId: string | null,
  permitted: LearningRights,
  caseVisible: SQL | undefined,
) {
  if (!projectId)
    return {
      waiting: 0,
      waitingSince: null,
      waitingDeveloperOnly: false,
      reviewRunning: false,
      reviewRequestedAt: null,
    };
  const [[waiting], [running], requests] = await Promise.all([
    db
      .select({
        count: count(),
        since: typedSQL`min(${caseRecord.settledAt})`.mapWith(caseRecord.settledAt),
        developerOnly: caseRecord.developerOnly,
      })
      .from(caseRecord)
      .where(and(caseVisible, eq(caseRecord.selected, true), isNull(caseRecord.batchId)))
      .groupBy(caseRecord.developerOnly)
      .orderBy(desc(count()), typedSQL`min(${caseRecord.settledAt})`)
      .limit(1),
    db
      .select({ id: learningReview.id })
      .from(learningReview)
      .where(
        and(
          eq(learningReview.projectId, projectId),
          ownerPredicate(learningReview.ownerId, ownerId),
          eq(learningReview.state, "running"),
          eq(learningReview.kind, "work"),
          permitted.developer ? undefined : eq(learningReview.developerOnly, false),
        ),
      )
      .limit(1),
    pendingReviewRequests(database.client, { projectId, ownerId }),
  ]);
  const req = requests.find((item) => !item.developerOnly || permitted.developer);
  return {
    waiting: waiting?.count ?? 0,
    waitingSince: waiting ? new Date(waiting.since).toISOString() : null,
    waitingDeveloperOnly: waiting?.developerOnly ?? false,
    reviewRunning: Boolean(running),
    reviewRequestedAt: req ? new Date(req.requestedAt).toISOString() : null,
  };
}

async function loadDailyMetrics(
  db: ViewDrizzle,
  userId: string,
  projectId: string | null,
  permitted: LearningRights,
  caseVisible: SQL | undefined,
) {
  const start = typedSQL`((now() AT TIME ZONE 'UTC')::date-27) AT TIME ZONE 'UTC'`;
  const opDay = typedSQL<string>`(${usageOperation.settledAt} AT TIME ZONE 'UTC')::date`;
  const costDay = typedSQL<string>`(${usageEntry.occurredAt} AT TIME ZONE 'UTC')::date`;
  const caseDay = typedSQL<string>`(${caseRecord.settledAt} AT TIME ZONE 'UTC')::date`;
  const scope = and(
    projectId ? eq(usageOperation.projectId, projectId) : undefined,
    permitted.ownUsage ? eq(usageOperation.userId, userId) : undefined,
  );
  const noEntry = not(
    exists(
      db
        .select({ id: usageEntry.eventId })
        .from(usageEntry)
        .where(eq(usageEntry.operationId, usageOperation.id)),
    ),
  );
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
        missingUsage: typedSQL<boolean>`bool_or(${noEntry})`.as("missing_usage"),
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
          scope,
          notInArray(usageOperation.purpose, ["probe", "learning"]),
        ),
      )
      .groupBy(opDay),
  );
  const c = db.$with("costs").as(
    db
      .select({
        day: costDay.as("day"),
        cost: typedSQL<string>`sum(${usageEntry.knownNanoUsd})::text`.as("cost"),
        incomplete: typedSQL<boolean>`bool_or(${usageEntry.nanoUsd} IS NULL)`.as("incomplete"),
      })
      .from(usageEntry)
      .innerJoin(usageOperation, eq(usageOperation.id, usageEntry.operationId))
      .where(and(gte(usageEntry.occurredAt, start), scope, ne(usageOperation.purpose, "probe")))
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
        and(
          eq(learningReview.id, caseRecord.batchId),
          eq(learningReview.state, "completed"),
          eq(learningReview.kind, "work"),
        ),
      )
      .leftJoin(
        typedSQL`LATERAL jsonb_array_elements(${learningReview.result}->'cases') verdict(value)`,
        typedSQL`verdict.value->>'caseId'=${caseRecord.id}`,
      )
      .where(and(gte(caseRecord.settledAt, start), caseVisible))
      .groupBy(caseDay),
  );
  return db
    .with(d, o, c, v)
    .select({
      date: typedSQL<string>`${d}.${d.day}::text`,
      operations: n0(typedSQL`${o}.${o.operations}`),
      completed: n0(typedSQL`${o}.${o.completed}`),
      failed: n0(typedSQL`${o}.${o.failed}`),
      unknown: n0(typedSQL`${o}.${o.unknown}`),
      knownNanoUSD: typedSQL<string>`coalesce(${c}.${c.cost},'0')`,
      incomplete: typedSQL<boolean>`coalesce(${c}.${c.incomplete},false) OR coalesce(${o}.${o.missingUsage},false)`,
      elapsedSeconds: o.elapsed,
      observed: n0(typedSQL`${v}.${v.observed}`),
      selected: n0(typedSQL`${v}.${v.selected}`),
      reviewed: n0(typedSQL`${v}.${v.reviewed}`),
      supported: n0(typedSQL`${v}.${v.supported}`),
      problems: n0(typedSQL`${v}.${v.problems}`),
      avoidable: n0(typedSQL`${v}.${v.avoidable}`),
      reworkKnown: n0(typedSQL`${v}.${v.reworkKnown}`),
    })
    .from(d)
    .leftJoin(o, typedSQL`${o}.${o.day} = ${d}.${d.day}`)
    .leftJoin(c, typedSQL`${c}.${c.day} = ${d}.${d.day}`)
    .leftJoin(v, typedSQL`${v}.${v.day} = ${d}.${d.day}`)
    .orderBy(asc(typedSQL`${d}.${d.day}`));
}

async function loadComparisons(
  db: ViewDrizzle,
  projectId: string | null,
  reviewVisible: SQL | undefined,
) {
  if (!projectId) return [];
  const rows = await db
    .select({
      id: typedSQL<string>`te.value->>'id'`,
      proposalId: typedSQL<string>`coalesce(te.value->'payload'->>'proposalId', ${proposalRecord.id}::text)`,
      phase: typedSQL<"adopt" | "recover">`te.value->'payload'->>'phase'`,
      title: typedSQL<string>`${proposalRecord.content}->>'title'`,
      state: typedSQL<string>`te.value->>'state'`,
      reason: typedSQL<string | null>`coalesce(te.value->>'error', te.value->'payload'->>'reason')`,
      modelId: typedSQL<string>`te.value->'payload'->>'modelId'`,
      rubric: typedSQL<string>`te.value->'payload'->>'rubric'`,
      createdAt: typedSQL<string>`te.value->>'createdAt'`,
      result: typedSQL<unknown>`coalesce(NULLIF(te.value->'payload'->'result', 'null'::jsonb), NULLIF(te.value->'result', 'null'::jsonb))`,
      candidateFirst: typedSQL<boolean>`(te.value->'payload'->'input'->>'candidateFirst')::boolean`,
      evidence: typedSQL<unknown>`te.value->'payload'->'input'->'cases'`,
      baselineTarget: typedSQL<unknown>`te.value->'payload'->'input'->'baselineTarget'`,
      before: typedSQL<string>`te.value->'payload'->'input'->>'before'`,
      after: typedSQL<string>`te.value->'payload'->'input'->>'after'`,
      responses: typedSQL<
        unknown[]
      >`coalesce((SELECT jsonb_agg(s->'result' ORDER BY (s->>'stage')::int) FROM jsonb_array_elements(coalesce(te.value->'payload'->'steps', '[]'::jsonb)) AS s WHERE (s->>'stage')::int < 2 AND s->>'state' = 'completed'),'[]'::jsonb)`,
    })
    .from(proposalRecord)
    .innerJoin(learningReview, eq(learningReview.id, proposalRecord.reviewId))
    .innerJoin(
      typedSQL`LATERAL jsonb_each(${proposalRecord.trial}) AS te(phase_key, value)`,
      typedSQL`true`,
    )
    .where(and(isNotNull(proposalRecord.trial), reviewVisible))
    .orderBy(desc(typedSQL`(te.value->>'createdAt')::timestamptz`))
    .limit(24);
  return rows.map((row) => ({ ...row, createdAt: new Date(row.createdAt).toISOString() }));
}

async function loadApplications(
  db: ViewDrizzle,
  projectId: string | null,
  permitted: LearningRights,
  reviewVisible: SQL | undefined,
) {
  if (!projectId) return [];
  const later = alias(learningReview, "later");
  const app = proposalRecord.application;
  const recent = db
    .select({
      id: caseRecord.id,
      snapshot: caseRecord.snapshot,
      settledAt: caseRecord.settledAt,
      reviewId: typedSQL<string | null>`${later.id}`.as("review_id"),
      verdict: typedSQL<unknown>`verdict.value`.as("verdict"),
      sampled: typedSQL<number>`count(*) OVER()`.as("sampled"),
      reviewed: typedSQL<number>`count(verdict.value) OVER()`.as("reviewed"),
      problems:
        typedSQL<number>`count(*) FILTER(WHERE verdict.value->>'fulfillment'='problem') OVER()`.as(
          "problems",
        ),
    })
    .from(caseRecord)
    .leftJoin(
      later,
      and(eq(later.id, caseRecord.batchId), eq(later.state, "completed"), eq(later.kind, "work")),
    )
    .leftJoin(
      typedSQL`LATERAL jsonb_array_elements(${later.result}->'cases') verdict(value)`,
      typedSQL`verdict.value->>'caseId'=${caseRecord.id}`,
    )
    .where(
      and(
        eq(caseRecord.projectId, learningReview.projectId),
        typedSQL`${caseRecord.ownerId} IS NOT DISTINCT FROM ${learningReview.ownerId}`,
        eq(caseRecord.developerOnly, learningReview.developerOnly),
        eq(caseRecord.selected, true),
        typedSQL`${caseRecord.snapshot}->'targets' @> jsonb_build_array(jsonb_build_object('target',jsonb_build_object('kind',${app}->'target'->>'kind','id',${app}->'target'->>'id','revisionId',${app}->>'appliedRevisionId')))`,
        permitted.manager ? undefined : ne(caseRecord.activity, "setup"),
      ),
    )
    .orderBy(desc(caseRecord.settledAt), asc(caseRecord.id))
    .limit(3)
    .as("recent");
  const sub = db
    .select({
      sampled: typedSQL<number>`max(${recent.sampled})::int`.as("sampled"),
      reviewed: typedSQL<number>`max(${recent.reviewed})::int`.as("reviewed"),
      problems: typedSQL<number>`max(${recent.problems})::int`.as("problems"),
      cases: typedSQL<
        unknown[]
      >`jsonb_agg(jsonb_build_object('source',${recent.snapshot},'reviewId',${recent.reviewId},'verdict',${recent.verdict}) ORDER BY ${recent.settledAt} DESC,${recent.id})`.as(
        "cases",
      ),
    })
    .from(recent)
    .as("subsequent");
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
      automatic: typedSQL<boolean>`(${app}->>'comparisonId') IS NOT NULL`,
      automaticRecovery: typedSQL<boolean>`(${app}->>'revertedComparisonId') IS NOT NULL`,
      subsequent: typedSQL<unknown>`jsonb_build_object('sampled',coalesce(${sub.sampled},0),'reviewed',coalesce(${sub.reviewed},0),'problems',coalesce(${sub.problems},0),'cases',coalesce(${sub.cases},'[]'::jsonb))`,
    })
    .from(proposalRecord)
    .innerJoin(learningReview, eq(learningReview.id, proposalRecord.reviewId))
    .leftJoinLateral(sub, typedSQL`true`)
    .where(and(reviewVisible, isNotNull(app)))
    .orderBy(desc(typedSQL`(${app}->>'createdAt')::timestamptz`))
    .limit(24);
}

export async function loadLearningView(
  database: LearningDatabase,
  targets: LearningTargets,
  userId: string,
  projectId: string | null,
  personal = false,
  access?: LearningAccess,
) {
  const db = drizzleTransaction(database.client);
  const permitted = await resolveLearningRights(database, userId, projectId, personal, access);
  const ownerId = personal ? userId : null;
  const reviewVisible = reviewVisibility(projectId, ownerId, permitted);
  const caseVisible = caseVisibility(projectId, ownerId, permitted);

  const [
    policyRow,
    days,
    queue,
    calibration,
    initialReviews,
    proposals,
    applications,
    comparisons,
  ] = await Promise.all([
    projectId
      ? db
          .select({ learningPolicy: project.learningPolicy })
          .from(project)
          .where(eq(project.id, projectId))
          .then((r) => r[0])
      : undefined,
    loadDailyMetrics(db, userId, projectId, permitted, caseVisible),
    loadQueueStatus(db, database, projectId, ownerId, permitted, caseVisible),
    loadCalibrationStatus(db, projectId),
    projectId
      ? db
          .select(reviewFields)
          .from(learningReview)
          .where(reviewVisible)
          .orderBy(desc(learningReview.createdAt))
          .limit(12)
      : [],
    projectId
      ? db
          .select({
            id: proposalRecord.id,
            reviewId: proposalRecord.reviewId,
            content: proposalRecord.content,
            state: proposalRecord.state,
            ticketId: proposalRecord.ticketId,
            private: isNotNull(learningReview.ownerId),
          })
          .from(proposalRecord)
          .innerJoin(learningReview, eq(learningReview.id, proposalRecord.reviewId))
          .where(reviewVisible)
          .orderBy(desc(learningReview.createdAt), asc(proposalRecord.ordinal))
          .limit(24)
      : [],
    loadApplications(db, projectId, permitted, reviewVisible),
    loadComparisons(db, projectId, reviewVisible),
  ]);

  const missingIds = [...new Set(proposals.map((p) => p.reviewId))].filter(
    (id) => !initialReviews.some((r) => r.id === id),
  );
  const extraReviews =
    projectId && missingIds.length
      ? await db
          .select(reviewFields)
          .from(learningReview)
          .where(and(inArray(learningReview.id, missingIds), reviewVisible))
          .orderBy(desc(learningReview.createdAt))
      : [];

  const [proposalViews, applicationViews, resolvedReviews] = await Promise.all([
    Promise.all(
      proposals.map(async (row) => {
        const content = learningProposal.parse(row.content);
        const auth =
          content.edit && projectId
            ? await tryAuthorizeTarget(database, targets, content.edit.target, userId, projectId)
            : null;
        const scope = auth?.ok ? auth.scope : null;
        const trial = comparisons.find((c) => c.proposalId === row.id && c.phase === "adopt");
        const comparisonState = !trial
          ? "untested"
          : trial.state === "running"
            ? "running"
            : trial.state === "completed"
              ? "not-demonstrated"
              : "unconfirmed";
        return {
          ...row,
          editDigest: content.edit ? learningEditDigest(content.edit) : null,
          canApply: auth?.ok ?? false,
          applyBlockedReason: auth && !auth.ok ? auth.reason : null,
          targetScope: scope,
          targetLabel: auth?.ok ? auth.label : null,
          requiresPrivateRelease: Boolean(row.private && scope && scope !== "personal"),
          comparisonState,
        };
      }),
    ),
    Promise.all(
      applications.map(async (row) => {
        const auth = projectId
          ? await tryAuthorizeTarget(
              database,
              targets,
              learningTarget.parse(row.target),
              userId,
              projectId,
            )
          : null;
        const sub = row.subsequent as {
          sampled: number;
          reviewed: number;
          problems: number;
          cases: Array<{ source: unknown; reviewId: string | null; verdict: unknown }>;
        };
        const cases = await Promise.all(
          (sub?.cases ?? []).map(async (i) => ({
            ...i,
            source: await readLearningCaseSnapshot(i.source),
          })),
        );
        return {
          ...row,
          subsequent: { ...sub, cases },
          canRevert: Boolean(auth?.ok && row.state === "applied"),
          targetLabel: auth?.ok ? auth.label : null,
          targetScope: auth?.ok ? auth.scope : null,
          createdAt: new Date(row.createdAt).toISOString(),
          revertedAt: row.revertedAt ? new Date(row.revertedAt).toISOString() : null,
        };
      }),
    ),
    Promise.all(
      [...initialReviews, ...extraReviews].map(async (row) => ({
        ...row,
        cases: await readLearningReviewInput(row.cases),
        createdAt: new Date(row.createdAt).toISOString(),
        completedAt: row.completedAt ? new Date(row.completedAt).toISOString() : null,
      })),
    ),
  ]);

  const fresh = await resolveLearningRights(database, userId, projectId, personal, access);
  if ((permitted.developer && !fresh.developer) || (permitted.manager && !fresh.manager))
    throw new CommandError(
      "conflict",
      "Project permissions changed while reading Monitoring. Refresh before continuing.",
    );

  const policies = policyRow?.learningPolicy;
  const policy = policies?.[ownerId ?? "project"];
  const parentEnabled = policies?.["project"]?.enabled ?? true;
  return learningView.parse({
    projectId,
    scope: personal ? "personal" : "project",
    detailScope: !projectId ? "kabiro" : permitted.ownUsage ? "own" : "project",
    enabled: (policy?.enabled ?? true) && parentEnabled,
    automaticSkills: policy?.automaticSkills ?? false,
    parentEnabled,
    canManage: Boolean(projectId && (personal || permitted.manager)),
    version: policy?.version ?? 0,
    days: [...days],
    ...queue,
    calibration,
    reviews: resolvedReviews,
    proposals: proposalViews,
    applications: applicationViews,
    comparisons,
  });
}
