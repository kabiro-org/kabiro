import { and, asc, desc, eq, gt, isNull, type SQL, sql as typedSQL } from "drizzle-orm";
import type { Sql, TransactionSql } from "postgres";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { type InvalidationTarget, notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import {
  agentTurn,
  learningCase as caseRecord,
  learningReview,
  project,
  learningProposal as proposalRecord,
} from "#db/schema";
import {
  type LearningKind,
  LearningResultRejected,
  learningReviewWindowMs,
  sampleLearningCase,
} from "#domain/learning";
import { createAccessController } from "../../platform/access/api";
import {
  projectAccessIn,
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
} from "../../platform/access/authority";
import { requireSetupReady } from "../../platform/setup/execution-gate";
import { CommandError } from "../../shared/command-error";

export type LearningDatabase = ReturnType<typeof createDatabase>;
export type LearningDrizzle = ReturnType<typeof drizzleTransaction>;
export type LearningAccess = Pick<
  ReturnType<typeof createAccessController>,
  "requireSystemManager"
>;
export type LearningSourceArtifact = { reference: string; body: string; truncated: boolean };
export type ReviewRequest = {
  id: string;
  actorId: string;
  projectId: string;
  kind: LearningKind;
  cases: number | null;
  requestedAt: Date;
};

const semanticPredicates = new Set([
  "Work review must account for every admitted case exactly once",
  "Unknown work review case",
  "Work review cited unobserved evidence",
  "Missing work evidence cannot establish a review verdict",
  "A learning finding needs observed work",
  "An improvement edit must change its declared target",
  "An improvement edit must name an observed exact revision and text",
  "Repository audit must not emit work-case verdicts",
  "Repository audit findings and proposals must not reference work cases",
  "Repository audit must cite valid repository paths or structured evidence IDs",
  "Repository audit proposals cannot attach direct settings edits",
  "The learning agent finished without calling learning_report",
]);

export const toIso = (d: Date | string) => new Date(d).toISOString();
export const toIsoOrNull = (d: Date | string | null | undefined) => (d ? toIso(d) : null);

export const notifyLearningInvalidation = (
  target: InvalidationTarget,
  projectId: string,
  includeSystemUsage = false,
) =>
  notifyInvalidation(target, [
    { projectId, scope: "agents" },
    ...(includeSystemUsage ? [{ projectId: SYSTEM_PROJECT_ID, scope: "usage" as const }] : []),
  ]);

export const learningRejectionReason = (cause: unknown, genericReason: string) =>
  cause instanceof LearningResultRejected && semanticPredicates.has(cause.message)
    ? `${genericReason} Diagnostic: ${cause.message}.`
    : genericReason;

export async function resolveLearningRights(
  database: LearningDatabase,
  userId: string,
  projectId: string | null,
  providedAccess?: LearningAccess,
) {
  if (!projectId) {
    await (providedAccess ?? createAccessController(database)).requireSystemManager(userId);
    return { manager: true, developer: true };
  }
  const caps = await projectAccessIn(database.db, userId, projectId);
  if (!caps.develop && !caps.manage)
    throw new CommandError(
      "forbidden",
      "Project developer or manager access is required for Learning.",
    );
  return { manager: caps.manage, developer: caps.develop };
}

export async function learningAuthorityIn(
  sql: DatabaseTransaction,
  actorId: string,
  projectId: string,
  requireDevelop = false,
) {
  try {
    await projectDevelopmentAuthorityIn(sql, actorId, projectId);
  } catch (cause) {
    if (requireDevelop || !(cause instanceof CommandError) || cause.code !== "forbidden")
      throw cause;
    await projectAuthorityIn(sql, actorId, projectId, true);
  }
}

export async function isProjectRuntimeReadyIn(sql: Sql | TransactionSql, projectId: string) {
  try {
    await requireSetupReady(sql, projectId);
    return true;
  } catch (cause) {
    if (cause instanceof CommandError && cause.code === "unavailable") return false;
    throw cause;
  }
}

export const eligiblePendingCasePredicate = (projectId: string) =>
  and(
    eq(caseRecord.projectId, projectId),
    eq(caseRecord.selected, true),
    isNull(caseRecord.batchId),
  );

export const readProposalsWithReview = (db: LearningDrizzle, where: SQL | undefined) =>
  db
    .select({
      proposalId: proposalRecord.id,
      reviewId: proposalRecord.reviewId,
      content: proposalRecord.content,
      state: proposalRecord.state,
      projectId: learningReview.projectId,
    })
    .from(proposalRecord)
    .innerJoin(learningReview, eq(learningReview.id, proposalRecord.reviewId))
    .where(where)
    .orderBy(desc(learningReview.createdAt), proposalRecord.ordinal);

export async function hasRunningReview(
  db: LearningDrizzle,
  projectId: string,
  kind?: LearningKind,
) {
  const [busy] = await db
    .select({ id: learningReview.id })
    .from(learningReview)
    .where(
      and(
        eq(learningReview.projectId, projectId),
        eq(learningReview.state, "running"),
        kind ? eq(learningReview.kind, kind) : undefined,
      ),
    )
    .limit(1);
  return Boolean(busy);
}

export async function learningEnabledIn(sql: Sql | TransactionSql, projectId: string) {
  const [row] = await drizzleTransaction(sql)
    .select({ learningPolicy: project.learningPolicy })
    .from(project)
    .where(eq(project.id, projectId))
    .limit(1);
  return row?.learningPolicy?.["project"]?.enabled !== false;
}

export async function retainLearningArtifactsIn(
  sql: DatabaseTransaction,
  turn: { id: string; command: { projectId: string; createdBy: string; ticketId?: string | null } },
  artifacts: LearningSourceArtifact[],
) {
  if (!sampleLearningCase(`turn:${turn.id}`, "completed") || !artifacts.length) return;
  if (!(await learningEnabledIn(sql, turn.command.projectId))) return;
  const retained = artifacts
    .filter((item) => item.body.trim())
    .slice(0, 3)
    .map((a, ordinal) => ({
      ordinal,
      reference: a.reference.slice(0, 400),
      body: a.body.slice(0, 2_000),
      truncated: a.truncated || a.body.length > 2_000,
    }));
  if (retained.length)
    await drizzleTransaction(sql)
      .update(agentTurn)
      .set({
        meta: typedSQL`${agentTurn.meta} || jsonb_build_object('learningArtifacts', ${JSON.stringify(retained)}::text::jsonb)`,
      })
      .where(eq(agentTurn.id, turn.id));
}

export const pendingReviewRequests = (sql: Sql | TransactionSql, projectId: string | null = null) =>
  drizzleTransaction(sql)
    .select({
      id: learningReview.id,
      actorId: learningReview.reviewerId,
      projectId: learningReview.projectId,
      kind: learningReview.kind,
      cases: learningReview.requestedCases,
      requestedAt: learningReview.createdAt,
    })
    .from(learningReview)
    .where(
      and(
        eq(learningReview.state, "requested"),
        projectId ? eq(learningReview.projectId, projectId) : undefined,
        gt(
          learningReview.createdAt,
          typedSQL`now()-make_interval(secs=>${learningReviewWindowMs / 1000})`,
        ),
      ),
    )
    .orderBy(asc(learningReview.createdAt))
    .limit(8);
