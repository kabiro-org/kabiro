import { and, desc, eq, gt, isNull, notExists, type SQL, sql as typedSQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Sql, TransactionSql } from "postgres";
import { z } from "zod";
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
  type LearningCase,
  type LearningKind,
  LearningResultRejected,
  type LearningTarget,
  learningCase,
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
import {
  type BlobRef,
  isBlobRef,
  type PrivateObjects,
  readJsonBlob,
  storeJsonBlob,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { createKeyedQueue } from "../../shared/singleflight";
import { isRecord } from "../models/inference-contracts";
import type { createLearningTargets } from "./targets";

export type LearningDatabase = ReturnType<typeof createDatabase>;
export type LearningTargets = ReturnType<typeof createLearningTargets>;
export type LearningRights = { manager: boolean; developer: boolean };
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

export function notifyLearningInvalidation(
  target: InvalidationTarget,
  projectId: string,
  options?: { readonly includeSystemUsage?: boolean },
) {
  return notifyInvalidation(target, [
    { projectId, scope: "agents" },
    ...(options?.includeSystemUsage
      ? [{ projectId: SYSTEM_PROJECT_ID, scope: "usage" as const }]
      : []),
  ]);
}

export const learningRejectionReason = (cause: unknown, genericReason: string) =>
  cause instanceof LearningResultRejected && semanticPredicates.has(cause.message)
    ? `${genericReason} Diagnostic: ${cause.message}.`
    : genericReason;

export const makeApplicationRecord = (input: {
  id: string;
  proposalId: string;
  target: LearningTarget;
  editDigest: string;
  appliedRevisionId: string;
  appliedVersion: number;
  appliedBy: string;
  previousPolicyId?: string | null;
  previousInstructions?: string | null;
}) => ({
  ...input,
  createdAt: new Date().toISOString(),
  state: "applied" as const,
  revertedRevisionId: null,
  revertedVersion: null,
  revertedBy: null,
  revertedAt: null,
});

export async function resolveLearningRights(
  database: LearningDatabase,
  userId: string,
  projectId: string | null,
  providedAccess?: LearningAccess,
): Promise<LearningRights> {
  if (!projectId) {
    const access = providedAccess ?? createAccessController(database);
    await access.requireSystemManager(userId);
    return { manager: true, developer: true };
  }
  const capabilities = await projectAccessIn(database.db, userId, projectId);
  if (!capabilities.develop && !capabilities.manage)
    throw new CommandError(
      "forbidden",
      "Project developer or manager access is required for Learning.",
    );
  return {
    manager: capabilities.manage,
    developer: capabilities.develop,
  };
}

export async function learningAuthorityIn(
  sql: DatabaseTransaction,
  actorId: string,
  projectId: string,
  requireDevelop = false,
) {
  if (requireDevelop) {
    await projectDevelopmentAuthorityIn(sql, actorId, projectId);
    return;
  }
  try {
    await projectDevelopmentAuthorityIn(sql, actorId, projectId);
  } catch (cause) {
    if (!(cause instanceof CommandError) || cause.code !== "forbidden") throw cause;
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

const lockedProposal = alias(proposalRecord, "proposal");

const proposalWithReviewQuery = (
  db: ReturnType<typeof drizzleTransaction>,
  where: (proposal: typeof lockedProposal) => SQL | undefined,
) =>
  db
    .select({
      proposalId: lockedProposal.id,
      reviewId: lockedProposal.reviewId,
      content: lockedProposal.content,
      state: lockedProposal.state,
      application: lockedProposal.application,
      projectId: learningReview.projectId,
    })
    .from(lockedProposal)
    .innerJoin(learningReview, eq(learningReview.id, lockedProposal.reviewId))
    .where(where(lockedProposal));

export const lockProposalsWithReview = (
  db: ReturnType<typeof drizzleTransaction>,
  where: (proposal: typeof lockedProposal) => SQL | undefined,
) =>
  proposalWithReviewQuery(db, where)
    .orderBy(desc(learningReview.createdAt), lockedProposal.ordinal)
    .for("update", { of: lockedProposal });

export const lockProposalWithReview = async (
  db: ReturnType<typeof drizzleTransaction>,
  where: (proposal: typeof lockedProposal) => SQL | undefined,
) => (await lockProposalsWithReview(db, where))[0];

export const tryAuthorizeTargets = (
  database: LearningDatabase,
  targets: LearningTargets,
  targetList: readonly LearningTarget[],
  userId: string,
  projectId: string | null,
) =>
  !projectId || !targetList.length
    ? Promise.resolve(new Map())
    : database.client.begin((sql) => targets.authorizeMany(sql, targetList, userId, projectId));

const learningProjectQueues = createKeyedQueue();

export const serializeLearningProject = <T>(projectId: string, run: () => Promise<T>) =>
  learningProjectQueues.run(projectId, run);

export async function hasRunningReview(
  db: ReturnType<typeof drizzleTransaction>,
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

export async function learningEnabledIn(sql: Sql | TransactionSql, projectId: string, lock = true) {
  const query = drizzleTransaction(sql)
    .select({ learningPolicy: project.learningPolicy })
    .from(project)
    .where(eq(project.id, projectId));
  const [row] = lock ? await query.for("share") : await query.limit(1);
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
        meta: typedSQL`${agentTurn.meta} || jsonb_build_object('learningArtifacts', ${JSON.stringify(retained)}::jsonb)`,
      })
      .where(eq(agentTurn.id, turn.id));
}

export function pendingReviewRequests(sql: Sql | TransactionSql, projectId: string | null = null) {
  const db = drizzleTransaction(sql);
  const kind = typedSQL<LearningKind>`coalesce(req.value->>'kind', 'work')`;
  const requestedAt = typedSQL<Date>`(req.value->>'requestedAt')::timestamptz`;
  return db
    .select({
      id: typedSQL<string>`req.value->>'id'`,
      actorId: typedSQL<string>`req.value->>'actorId'`,
      projectId: project.id,
      kind,
      cases: typedSQL<number | null>`(req.value->>'cases')::int`,
      requestedAt: requestedAt.mapWith((v) => (v instanceof Date ? v : new Date(String(v)))),
    })
    .from(project)
    .innerJoin(
      typedSQL`LATERAL jsonb_array_elements(${project.learningReviewRequests}) req(value)`,
      typedSQL`true`,
    )
    .where(
      and(
        projectId ? eq(project.id, projectId) : undefined,
        gt(requestedAt, typedSQL`now()-make_interval(secs=>${learningReviewWindowMs / 1000})`),
        notExists(
          db
            .select({ id: learningReview.id })
            .from(learningReview)
            .where(
              and(
                eq(learningReview.projectId, project.id),
                eq(learningReview.kind, kind),
                gt(learningReview.createdAt, requestedAt),
              ),
            ),
        ),
      ),
    )
    .orderBy(requestedAt)
    .limit(8);
}

type BlobOptions = { minBytes?: number; objects?: PrivateObjects };

const extractStoredBlobRef = (stored: unknown): BlobRef | null =>
  isBlobRef(stored)
    ? stored
    : Array.isArray(stored) && isRecord(stored[0]) && isBlobRef(stored[0]["$cases"])
      ? stored[0]["$cases"]
      : isRecord(stored) && isBlobRef(stored["data"])
        ? stored["data"]
        : null;

async function readStoredBlob<T extends z.ZodType>(
  stored: unknown,
  schema: T,
  options?: { objects?: PrivateObjects },
): Promise<z.output<T>> {
  const ref = extractStoredBlobRef(stored);
  return schema.parse(ref ? await readJsonBlob(ref, options) : stored);
}

export async function storeLearningCaseSnapshot(snapshot: LearningCase, options?: BlobOptions) {
  const stored = await storeJsonBlob("learning-cases", snapshot, options);
  return isBlobRef(stored)
    ? { targets: snapshot.targets.map(({ target }) => ({ target })), data: stored }
    : snapshot;
}

export const readLearningCaseSnapshot = (
  stored: unknown,
  options?: { objects?: PrivateObjects },
): Promise<LearningCase> => readStoredBlob(stored, learningCase, options);

export async function storeLearningReviewInput(
  admittedCases: LearningCase[],
  options?: BlobOptions,
) {
  if (!admittedCases.length) return [];
  const stored = await storeJsonBlob("learning-review-inputs", admittedCases, options);
  return isBlobRef(stored)
    ? admittedCases.map((item, i) => ({
        id: item.id,
        activity: item.activity,
        ...(i === 0 ? { $cases: stored } : {}),
      }))
    : admittedCases;
}

export const readLearningReviewInput = (
  stored: unknown,
  options?: { objects?: PrivateObjects },
): Promise<LearningCase[]> => {
  if (Array.isArray(stored) && stored.length === 0) return Promise.resolve([]);
  return readStoredBlob(stored, z.array(learningCase), options);
};
