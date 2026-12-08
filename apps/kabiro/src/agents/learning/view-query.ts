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
  operation,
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
} from "#domain/conversation/learning";
import { CommandError } from "../../shared/command-error";
import { readLearningCaseSnapshot, readLearningReviewInput } from "./blobs";
import {
  caseVisibility,
  type LearningAccess,
  type LearningDatabase,
  type LearningRights,
  type LearningTargets,
  ownerPredicate,
  resolveLearningRights,
  reviewVisibility,
  tryAuthorizeTarget,
} from "./command-ledger";
import { pendingReviewRequests } from "./requests";
import { learningEditDigest } from "./targets";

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

type ViewDrizzle = ReturnType<typeof drizzleTransaction>;

function resolveCalibrationState(
  latestCalibration: {
    state: string;
    calibrated: boolean | null;
  },
  attempts: number,
): "running" | "unconfirmed" | "passed" | "closed" | "retrying" {
  if (latestCalibration.state === "running") return "running";
  if (latestCalibration.state !== "completed") return "unconfirmed";
  if (latestCalibration.calibrated) return "passed";
  return attempts >= maxCalibrationGrades ? "closed" : "retrying";
}

async function loadCalibrationStatus(db: ViewDrizzle, projectId: string | null) {
  if (!projectId) return { state: "none" as const, attempts: 0, modelId: null };
  // Calibration is shared by every Project that uses the same judge, so describe the latest
  // judge without exposing its cases. A model change starts a new judge with its own record.
  const [latestCalibration] = await db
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
  if (!latestCalibration) return { state: "none" as const, attempts: 0, modelId: null };
  const [wrongGrades] = await db
    .select({ count: count() })
    .from(learningReview)
    .where(
      and(
        eq(learningReview.kind, "calibration"),
        eq(learningReview.judgeKey, latestCalibration.judgeKey),
        eq(learningReview.state, "completed"),
        eq(learningReview.calibrated, false),
      ),
    );
  const attempts = wrongGrades?.count ?? 0;
  return {
    state: resolveCalibrationState(latestCalibration, attempts),
    attempts,
    modelId: latestCalibration.modelId,
  };
}

async function loadProjectQueueStatus(
  db: ViewDrizzle,
  database: LearningDatabase,
  params: {
    projectId: string | null;
    ownerId: string | null;
    permitted: LearningRights;
    caseVisible: SQL | undefined;
  },
) {
  const { projectId, ownerId, permitted, caseVisible } = params;
  if (!projectId) {
    return {
      waiting: 0,
      waitingSince: null,
      waitingDeveloperOnly: false,
      reviewRunning: false,
      reviewRequestedAt: null,
    };
  }
  // Cases batch within one visibility group, so report the group closest to starting.
  const [waiting] = await db
    .select({
      count: count(),
      since: typedSQL`min(${caseRecord.settledAt})`.mapWith(caseRecord.settledAt),
      developerOnly: caseRecord.developerOnly,
    })
    .from(caseRecord)
    .where(and(caseVisible, eq(caseRecord.selected, true), isNull(caseRecord.batchId)))
    .groupBy(caseRecord.developerOnly)
    .orderBy(desc(count()), typedSQL`min(${caseRecord.settledAt})`)
    .limit(1);
  const [running] = await db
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
    .limit(1);
  const [requested] = (await pendingReviewRequests(database.client, { projectId, ownerId })).filter(
    (item) => !item.developerOnly || permitted.developer,
  );
  return {
    waiting: waiting?.count ?? 0,
    waitingSince: waiting ? new Date(waiting.since).toISOString() : null,
    waitingDeveloperOnly: waiting?.developerOnly ?? false,
    reviewRunning: Boolean(running),
    reviewRequestedAt: requested ? new Date(requested.requestedAt).toISOString() : null,
  };
}

async function loadLearningMetrics(
  db: ViewDrizzle,
  database: LearningDatabase,
  params: {
    userId: string;
    projectId: string | null;
    ownerId: string | null;
    permitted: LearningRights;
    caseVisible: SQL | undefined;
  },
) {
  const { userId, projectId, ownerId, permitted, caseVisible } = params;
  // Native expressions retain UTC bucketing, filtered aggregates and JSON verdict expansion.
  const start = typedSQL`((now() AT TIME ZONE 'UTC')::date-27) AT TIME ZONE 'UTC'`;
  const operationDay = typedSQL<string>`(${usageOperation.settledAt} AT TIME ZONE 'UTC')::date`;
  const costDay = typedSQL<string>`(${usageEntry.occurredAt} AT TIME ZONE 'UTC')::date`;
  const caseDay = typedSQL<string>`(${caseRecord.settledAt} AT TIME ZONE 'UTC')::date`;
  const dates = db.$with("dates").as(
    db
      .select({
        day: typedSQL<string>`date_series.day::date`.as("day"),
      })
      .from(typedSQL`generate_series(
        (now() AT TIME ZONE 'UTC')::date-27,(now() AT TIME ZONE 'UTC')::date,interval '1 day') date_series(day)`),
  );
  const missingUsage = not(
    exists(
      db
        .select({ id: usageEntry.eventId })
        .from(usageEntry)
        .where(eq(usageEntry.operationId, usageOperation.id)),
    ),
  );
  const operations = db.$with("operations").as(
    db
      .select({
        day: operationDay.as("day"),
        operations: typedSQL<number>`count(*)::int`.as("operations"),
        completed:
          typedSQL<number>`count(*) FILTER(WHERE ${usageOperation.outcome}='completed')::int`.as(
            "completed",
          ),
        failed:
          typedSQL<number>`count(*) FILTER(WHERE ${usageOperation.outcome} IN ('failed','interrupted'))::int`.as(
            "failed",
          ),
        unknown:
          typedSQL<number>`count(*) FILTER(WHERE ${usageOperation.outcome}='unknown')::int`.as(
            "unknown",
          ),
        missingUsage: typedSQL<boolean>`bool_or(${missingUsage})`.as("missing_usage"),
        elapsed: typedSQL<number | null>`percentile_cont(0.5) WITHIN GROUP(
        ORDER BY extract(epoch FROM ${usageOperation.settledAt}-${usageOperation.createdAt}))::float8`.as(
          "elapsed",
        ),
      })
      .from(usageOperation)
      .where(
        and(
          gte(usageOperation.settledAt, start),
          projectId ? eq(usageOperation.projectId, projectId) : undefined,
          permitted.ownUsage ? eq(usageOperation.userId, userId) : undefined,
          notInArray(usageOperation.purpose, ["probe", "learning"]),
        ),
      )
      .groupBy(operationDay),
  );
  const costs = db.$with("costs").as(
    db
      .select({
        day: costDay.as("day"),
        cost: typedSQL<string>`sum(${usageEntry.knownNanoUsd})::text`.as("cost"),
        incomplete: typedSQL<boolean>`bool_or(${usageEntry.nanoUsd} IS NULL)`.as("incomplete"),
      })
      .from(usageEntry)
      .innerJoin(usageOperation, eq(usageOperation.id, usageEntry.operationId))
      .where(
        and(
          gte(usageEntry.occurredAt, start),
          projectId ? eq(usageOperation.projectId, projectId) : undefined,
          permitted.ownUsage ? eq(usageOperation.userId, userId) : undefined,
          ne(usageOperation.purpose, "probe"),
        ),
      )
      .groupBy(costDay),
  );
  const covered = db.$with("covered").as(
    db
      .select({
        day: caseDay.as("day"),
        observed: typedSQL<number>`count(*)::int`.as("observed"),
        selected: typedSQL<number>`count(*) FILTER(WHERE ${caseRecord.selected})::int`.as(
          "selected",
        ),
        reviewed: typedSQL<number>`count(verdict.value)::int`.as("reviewed"),
        supported:
          typedSQL<number>`count(*) FILTER(WHERE verdict.value->>'fulfillment'='supported')::int`.as(
            "supported",
          ),
        problems:
          typedSQL<number>`count(*) FILTER(WHERE verdict.value->>'fulfillment'='problem')::int`.as(
            "problems",
          ),
        avoidable:
          typedSQL<number>`count(*) FILTER(WHERE verdict.value->>'rework'='avoidable')::int`.as(
            "avoidable",
          ),
        reworkKnown:
          typedSQL<number>`count(*) FILTER(WHERE verdict.value->>'rework' IN ('avoidable','necessary'))::int`.as(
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
  const days = await db
    .with(dates, operations, costs, covered)
    .select({
      date: typedSQL<string>`${dates}.${dates.day}::text`,
      operations: typedSQL<number>`coalesce(${operations}.${operations.operations},0)`,
      completed: typedSQL<number>`coalesce(${operations}.${operations.completed},0)`,
      failed: typedSQL<number>`coalesce(${operations}.${operations.failed},0)`,
      unknown: typedSQL<number>`coalesce(${operations}.${operations.unknown},0)`,
      knownNanoUSD: typedSQL<string>`coalesce(${costs}.${costs.cost},'0')`,
      incomplete: typedSQL<boolean>`coalesce(${costs}.${costs.incomplete},false) OR coalesce(${operations}.${operations.missingUsage},false)`,
      elapsedSeconds: operations.elapsed,
      observed: typedSQL<number>`coalesce(${covered}.${covered.observed},0)`,
      selected: typedSQL<number>`coalesce(${covered}.${covered.selected},0)`,
      reviewed: typedSQL<number>`coalesce(${covered}.${covered.reviewed},0)`,
      supported: typedSQL<number>`coalesce(${covered}.${covered.supported},0)`,
      problems: typedSQL<number>`coalesce(${covered}.${covered.problems},0)`,
      avoidable: typedSQL<number>`coalesce(${covered}.${covered.avoidable},0)`,
      reworkKnown: typedSQL<number>`coalesce(${covered}.${covered.reworkKnown},0)`,
    })
    .from(dates)
    .leftJoin(operations, typedSQL`${operations}.${operations.day} = ${dates}.${dates.day}`)
    .leftJoin(costs, typedSQL`${costs}.${costs.day} = ${dates}.${dates.day}`)
    .leftJoin(covered, typedSQL`${covered}.${covered.day} = ${dates}.${dates.day}`)
    .orderBy(asc(typedSQL`${dates}.${dates.day}`));
  const queue = await loadProjectQueueStatus(db, database, {
    projectId,
    ownerId,
    permitted,
    caseVisible,
  });
  const calibration = await loadCalibrationStatus(db, projectId);
  return {
    days: [...days],
    ...queue,
    calibration,
  };
}

function comparisonStateFor(trial: Record<string, unknown> | undefined) {
  if (!trial) return "untested";
  if (trial["state"] === "running") return "running";
  return trial["state"] === "completed" ? "not-demonstrated" : "unconfirmed";
}

async function loadPoliciesForView(
  db: ViewDrizzle,
  projectId: string | null,
  ownerId: string | null,
) {
  if (!projectId) return [];
  const [row] = await db
    .select({ learningPolicy: project.learningPolicy })
    .from(project)
    .where(eq(project.id, projectId));
  const policies = row?.learningPolicy;
  if (!policies) return [];
  const result: Array<{
    ownerId: string | null;
    enabled: boolean;
    automaticSkills: boolean;
    version: number;
  }> = [];
  const projectPolicy = policies["project"];
  if (projectPolicy) {
    result.push({
      ownerId: null,
      enabled: projectPolicy.enabled,
      automaticSkills: projectPolicy.automaticSkills,
      version: projectPolicy.version,
    });
  }
  const personalPolicy = ownerId ? policies[ownerId] : undefined;
  if (ownerId && personalPolicy) {
    result.push({
      ownerId,
      enabled: personalPolicy.enabled,
      automaticSkills: personalPolicy.automaticSkills,
      version: personalPolicy.version,
    });
  }
  return result;
}

async function loadComparisonsForView(
  db: ViewDrizzle,
  projectId: string | null,
  reviewVisible: ReturnType<typeof reviewVisibility>,
): Promise<Array<Record<string, unknown>>> {
  if (!projectId) return [];
  const rows = await db
    .select({
      id: operation.id,
      proposalId: typedSQL<string>`${operation.payload}->>'proposalId'`,
      phase: typedSQL<"adopt" | "recover">`${operation.payload}->>'phase'`,
      title: typedSQL<string>`${proposalRecord.content}->>'title'`,
      state: operation.state,
      reason: typedSQL<
        string | null
      >`coalesce(${operation.error}, ${operation.payload}->>'reason')`,
      modelId: typedSQL<string>`${operation.payload}->>'modelId'`,
      rubric: typedSQL<string>`${operation.payload}->>'rubric'`,
      createdAt: operation.createdAt,
      result: typedSQL<unknown>`coalesce(NULLIF(${operation.payload}->'result', 'null'::jsonb), ${operation.result})`,
      candidateFirst: typedSQL<boolean>`(${operation.payload}->'input'->>'candidateFirst')::boolean`,
      evidence: typedSQL<unknown>`${operation.payload}->'input'->'cases'`,
      baselineTarget: typedSQL<unknown>`${operation.payload}->'input'->'baselineTarget'`,
      before: typedSQL<string>`${operation.payload}->'input'->>'before'`,
      after: typedSQL<string>`${operation.payload}->'input'->>'after'`,
      responses: typedSQL<unknown[]>`coalesce((
        SELECT jsonb_agg(step->'result' ORDER BY (step->>'stage')::int)
        FROM jsonb_array_elements(coalesce(${operation.payload}->'steps', '[]'::jsonb)) AS step
        WHERE (step->>'stage')::int < 2 AND step->>'state' = 'completed'
      ),'[]'::jsonb)`,
    })
    .from(operation)
    .innerJoin(proposalRecord, eq(typedSQL<string>`${proposalRecord.id}::text`, operation.scopeId))
    .innerJoin(learningReview, eq(learningReview.id, proposalRecord.reviewId))
    .where(
      and(
        eq(operation.kind, "learning.trial"),
        eq(operation.scopeType, "learning_proposal"),
        reviewVisible,
      ),
    )
    .orderBy(desc(operation.createdAt))
    .limit(24);
  return rows.map((row) => ({
    ...row,
    createdAt: new Date(row.createdAt).toISOString(),
  }));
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
  const policies = await loadPoliciesForView(db, projectId, ownerId);
  const policy = policies.find((item) => item.ownerId === ownerId);
  const parentEnabled = policies.find((item) => item.ownerId === null)?.enabled ?? true;
  const metrics = await loadLearningMetrics(db, database, {
    userId,
    projectId,
    ownerId,
    permitted,
    caseVisible,
  });
  let reviews: Array<Record<string, unknown>> = projectId
    ? await db
        .select(reviewFields)
        .from(learningReview)
        .where(reviewVisible)
        .orderBy(desc(learningReview.createdAt))
        .limit(12)
    : [];
  const proposals = projectId
    ? await db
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
    : [];
  // Pending proposals can outlive the recent-history window. Always return
  // their exact supporting reviews, under the same visibility predicate.
  const missing = [...new Set(proposals.map((item) => String(item["reviewId"])))].filter(
    (id) => !reviews.some((review) => review["id"] === id),
  );
  if (projectId && missing.length) {
    const sources = await db
      .select(reviewFields)
      .from(learningReview)
      .where(and(inArray(learningReview.id, missing), reviewVisible))
      .orderBy(desc(learningReview.createdAt));
    reviews = [...reviews, ...sources];
  }
  const later = alias(learningReview, "later");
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
        typedSQL`${caseRecord.snapshot}->'targets' @> jsonb_build_array(jsonb_build_object(
        'target',jsonb_build_object('kind',${proposalRecord.application}->'target'->>'kind',
          'id',${proposalRecord.application}->'target'->>'id','revisionId',${proposalRecord.application}->>'appliedRevisionId')))`,
        permitted.manager ? undefined : ne(caseRecord.activity, "setup"),
      ),
    )
    .orderBy(desc(caseRecord.settledAt), asc(caseRecord.id))
    .limit(3)
    .as("recent");
  const subsequent = db
    .select({
      sampled: typedSQL<number>`max(${recent.sampled})::int`.as("sampled"),
      reviewed: typedSQL<number>`max(${recent.reviewed})::int`.as("reviewed"),
      problems: typedSQL<number>`max(${recent.problems})::int`.as("problems"),
      cases: typedSQL<unknown[]>`jsonb_agg(jsonb_build_object(
      'source',${recent.snapshot},'reviewId',${recent.reviewId},'verdict',${recent.verdict})
      ORDER BY ${recent.settledAt} DESC,${recent.id})`.as("cases"),
    })
    .from(recent)
    .as("subsequent");
  const applications = projectId
    ? await db
        .select({
          id: typedSQL<string>`${proposalRecord.application}->>'id'`,
          proposalId: proposalRecord.id,
          target: typedSQL<unknown>`${proposalRecord.application}->'target'`,
          title: typedSQL<string>`${proposalRecord.content}->>'title'`,
          edit: typedSQL<unknown>`${proposalRecord.content}->'edit'`,
          appliedRevisionId: typedSQL<string>`${proposalRecord.application}->>'appliedRevisionId'`,
          appliedVersion: typedSQL<number>`(${proposalRecord.application}->>'appliedVersion')::int`,
          state: typedSQL<"applied" | "reverted">`${proposalRecord.application}->>'state'`,
          createdAt: typedSQL<string>`${proposalRecord.application}->>'createdAt'`,
          revertedAt: typedSQL<string | null>`${proposalRecord.application}->>'revertedAt'`,
          automatic: typedSQL<boolean>`(${proposalRecord.application}->>'comparisonId') IS NOT NULL`,
          automaticRecovery: typedSQL<boolean>`(${proposalRecord.application}->>'revertedComparisonId') IS NOT NULL`,
          subsequent: typedSQL<unknown>`jsonb_build_object(
        'sampled',coalesce(${subsequent.sampled},0),'reviewed',coalesce(${subsequent.reviewed},0),
        'problems',coalesce(${subsequent.problems},0),'cases',coalesce(${subsequent.cases},'[]'::jsonb))`,
        })
        .from(proposalRecord)
        .innerJoin(learningReview, eq(learningReview.id, proposalRecord.reviewId))
        .leftJoinLateral(subsequent, typedSQL`true`)
        .where(and(reviewVisible, isNotNull(proposalRecord.application)))
        .orderBy(desc(typedSQL`(${proposalRecord.application}->>'createdAt')::timestamptz`))
        .limit(24)
    : [];
  const proposalViews: Array<Record<string, unknown>> = await Promise.all(
    proposals.map(async (row) => {
      const content = learningProposal.parse(row["content"]);
      const auth =
        content.edit && projectId
          ? await tryAuthorizeTarget(database, targets, content.edit.target, userId, projectId)
          : null;
      const scope = auth?.ok ? auth.scope : null;
      return {
        ...row,
        editDigest: content.edit ? learningEditDigest(content.edit) : null,
        canApply: auth?.ok ?? false,
        applyBlockedReason: auth && !auth.ok ? auth.reason : null,
        targetScope: scope,
        targetLabel: auth?.ok ? auth.label : null,
        requiresPrivateRelease: Boolean(row["private"] && scope && scope !== "personal"),
      };
    }),
  );
  const applicationViews = await Promise.all(
    applications.map(async (row) => {
      const auth = projectId
        ? await tryAuthorizeTarget(
            database,
            targets,
            learningTarget.parse(row["target"]),
            userId,
            projectId,
          )
        : null;
      const subsequent = row.subsequent as {
        sampled: number;
        reviewed: number;
        problems: number;
        cases: Array<{ source: unknown; reviewId: string | null; verdict: unknown }>;
      };
      const subsequentCases = await Promise.all(
        (subsequent?.cases ?? []).map(async (item) => ({
          ...item,
          source: await readLearningCaseSnapshot(item.source),
        })),
      );
      return {
        ...row,
        subsequent: { ...subsequent, cases: subsequentCases },
        canRevert: Boolean(auth?.ok && row["state"] === "applied"),
        targetLabel: auth?.ok ? auth.label : null,
        targetScope: auth?.ok ? auth.scope : null,
        createdAt: new Date(row.createdAt).toISOString(),
        revertedAt: row.revertedAt ? new Date(row.revertedAt).toISOString() : null,
      };
    }),
  );
  const resolvedReviews = await Promise.all(
    reviews.map(async (row) => ({
      ...row,
      cases: await readLearningReviewInput(row["cases"]),
      createdAt: new Date(row["createdAt"] as Date).toISOString(),
      completedAt: row["completedAt"] ? new Date(row["completedAt"] as Date).toISOString() : null,
    })),
  );
  const comparisons = await loadComparisonsForView(db, projectId, reviewVisible);
  const fresh = await resolveLearningRights(database, userId, projectId, personal, access);
  if ((permitted.developer && !fresh.developer) || (permitted.manager && !fresh.manager))
    throw new CommandError(
      "conflict",
      "Project permissions changed while reading Monitoring. Refresh before continuing.",
    );
  return learningView.parse({
    projectId,
    scope: personal ? "personal" : "project",
    detailScope: !projectId ? "kabiro" : permitted.ownUsage ? "own" : "project",
    enabled: (policy?.enabled ?? true) && parentEnabled,
    automaticSkills: policy?.automaticSkills ?? false,
    parentEnabled,
    canManage: Boolean(projectId && (personal || permitted.manager)),
    version: policy?.version ?? 0,
    ...metrics,
    reviews: resolvedReviews,
    proposals: proposalViews.map((proposal) => {
      const trial = comparisons.find(
        (item) => item["proposalId"] === proposal["id"] && item["phase"] === "adopt",
      );
      return {
        ...proposal,
        comparisonState: comparisonStateFor(trial),
      };
    }),
    applications: applicationViews,
    comparisons,
  });
}
