import { createHash } from "node:crypto";
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  type SQL,
  sql as typedSQL,
} from "drizzle-orm";
import { type AnyPgColumn, alias } from "drizzle-orm/pg-core";
import type { Sql, TransactionSql } from "postgres";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  agentTurn,
  auditEvent,
  learningCase as caseRecord,
  learningReview,
  libraryItem,
  libraryRevision,
  project,
  projectMembership,
  learningProposal as proposalRecord,
} from "#db/schema";
import {
  type LearningCase,
  LearningResultRejected,
  type LearningTarget,
  learningCase,
  learningReviewWindowMs,
  sampleLearningCase,
} from "#domain/learning";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import {
  type BlobRef,
  isBlobRef,
  type PrivateObjects,
  readJsonBlob,
  storeJsonBlob,
} from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { calibrationCases } from "./calibration";
import type { createLearningTargets } from "./targets";

export type LearningDatabase = ReturnType<typeof createDatabase>;
export type LearningTargets = ReturnType<typeof createLearningTargets>;
export type LearningRights = { manager: boolean; developer: boolean; ownUsage: boolean };
export type LearningAccess = Pick<
  ReturnType<typeof createAccessController>,
  "requireSystemManager" | "canDevelop"
>;
export type LearningSourceArtifact = { reference: string; body: string; truncated: boolean };
export type ReviewRequest = {
  id: string;
  actorId: string;
  projectId: string;
  ownerId: string | null;
  developerOnly: boolean;
  cases: number;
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
]);

export const learningRejectionReason = (cause: unknown, genericReason: string) =>
  cause instanceof LearningResultRejected && semanticPredicates.has(cause.message)
    ? `${genericReason} Diagnostic: ${cause.message}.`
    : genericReason;

export function makeApplicationRecord(input: {
  id: string;
  proposalId: string;
  target: LearningTarget;
  editDigest: string;
  activation: unknown[];
  appliedRevisionId: string;
  appliedVersion: number;
  appliedBy: string;
  comparisonId: string | null;
}) {
  return {
    ...input,
    createdAt: new Date().toISOString(),
    state: "applied" as const,
    revertedRevisionId: null,
    revertedVersion: null,
    revertedBy: null,
    revertedComparisonId: null,
    revertedAt: null,
  };
}

export const ownerPredicate = (column: AnyPgColumn, ownerId: string | null) =>
  ownerId ? eq(column, ownerId) : isNull(column);

export async function resolveLearningRights(
  database: LearningDatabase,
  userId: string,
  projectId: string | null,
  personal: boolean,
  providedAccess?: LearningAccess,
): Promise<LearningRights> {
  const access = providedAccess ?? createAccessController(database);
  if (!projectId) {
    await access.requireSystemManager(userId);
    return { manager: true, developer: true, ownUsage: false };
  }
  const manager = await database.client.begin((sql) => projectAuthorityIn(sql, userId, projectId));
  return {
    manager,
    developer: await access.canDevelop(userId, projectId),
    ownUsage: personal || !manager,
  };
}

export const reviewVisibility = (
  projectId: string | null,
  ownerId: string | null,
  permitted: LearningRights,
) =>
  and(
    projectId ? eq(learningReview.projectId, projectId) : undefined,
    ownerPredicate(learningReview.ownerId, ownerId),
    permitted.developer ? undefined : eq(learningReview.developerOnly, false),
    permitted.manager
      ? undefined
      : typedSQL`NOT(${learningReview.input} @> '[{"activity":"setup"}]'::jsonb)`,
  );

export const caseVisibility = (
  projectId: string | null,
  ownerId: string | null,
  permitted: LearningRights,
) =>
  and(
    projectId ? eq(caseRecord.projectId, projectId) : undefined,
    ownerPredicate(caseRecord.ownerId, ownerId),
    permitted.developer ? undefined : eq(caseRecord.developerOnly, false),
    permitted.manager ? undefined : ne(caseRecord.activity, "setup"),
  );

export const eligiblePendingCasePredicate = (
  db: ReturnType<typeof drizzleTransaction>,
  scope: { projectId: string; ownerId: string | null; developerOnly: boolean },
) =>
  and(
    eq(caseRecord.projectId, scope.projectId),
    ownerPredicate(caseRecord.ownerId, scope.ownerId),
    eq(caseRecord.developerOnly, scope.developerOnly),
    eq(caseRecord.selected, true),
    isNull(caseRecord.batchId),
    or(
      ne(caseRecord.activity, "setup"),
      exists(
        db
          .select({ userId: projectMembership.userId })
          .from(projectMembership)
          .where(
            and(
              eq(projectMembership.projectId, caseRecord.projectId),
              eq(projectMembership.userId, caseRecord.reviewerId),
              eq(projectMembership.manageProject, true),
            ),
          ),
      ),
      exists(
        db
          .select({ userId: accountAccess.userId })
          .from(accountAccess)
          .where(
            and(
              eq(accountAccess.userId, caseRecord.reviewerId),
              isNotNull(accountAccess.administratorSince),
            ),
          ),
      ),
    ),
  );

const lockedProposal = alias(proposalRecord, "proposal");

function proposalWithReviewQuery(
  db: ReturnType<typeof drizzleTransaction>,
  where: (proposal: typeof lockedProposal) => SQL | undefined,
) {
  return db
    .select({
      proposalId: lockedProposal.id,
      content: lockedProposal.content,
      state: lockedProposal.state,
      application: lockedProposal.application,
      projectId: learningReview.projectId,
      ownerId: learningReview.ownerId,
      developerOnly: learningReview.developerOnly,
      cases: learningReview.input,
      managerOnly: typedSQL<boolean>`${learningReview.input} @> '[{"activity":"setup"}]'::jsonb`,
    })
    .from(lockedProposal)
    .innerJoin(learningReview, eq(learningReview.id, lockedProposal.reviewId))
    .where(where(lockedProposal));
}

export async function readProposalWithReview(
  db: ReturnType<typeof drizzleTransaction>,
  where: (proposal: typeof lockedProposal) => SQL | undefined,
) {
  const [row] = await proposalWithReviewQuery(db, where);
  return row;
}

export async function lockProposalWithReview(
  db: ReturnType<typeof drizzleTransaction>,
  where: (proposal: typeof lockedProposal) => SQL | undefined,
) {
  const [row] = await proposalWithReviewQuery(db, where).for("update", { of: lockedProposal });
  return row;
}

export async function tryAuthorizeTarget(
  database: LearningDatabase,
  targets: LearningTargets,
  target: LearningTarget,
  userId: string,
  projectId: string,
): Promise<
  | { ok: true; scope: "personal" | "project" | "system"; label: string }
  | { ok: false; reason: string }
> {
  try {
    const result = await database.client.begin((sql) =>
      targets.authorize(sql, target, userId, projectId),
    );
    return { ok: true, scope: result.scope, label: result.label };
  } catch (cause) {
    if (!(cause instanceof CommandError)) throw cause;
    return { ok: false, reason: cause.message };
  }
}

export async function learningAuthorityIn(
  sql: DatabaseTransaction,
  actorId: string,
  scope: {
    projectId: string;
    ownerId: string | null;
    developerOnly: boolean;
    managerOnly?: boolean;
  },
) {
  if (scope.ownerId && scope.ownerId !== actorId)
    throw new CommandError("not-found", "Work review not found");
  await projectAuthorityIn(sql, actorId, scope.projectId, scope.managerOnly ?? false);
  if (scope.developerOnly) await projectDevelopmentAuthorityIn(sql, actorId, scope.projectId);
}

const learningGroupQueues = new Map<string, Promise<void>>();

export function serializeLearningGroup<T>(
  scope: { projectId: string; ownerId: string | null; developerOnly: boolean },
  run: () => Promise<T>,
): Promise<T> {
  const key = `${scope.projectId}:${scope.ownerId ?? "project"}:${scope.developerOnly}`;
  const next = (learningGroupQueues.get(key) ?? Promise.resolve()).then(run);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  learningGroupQueues.set(key, tail);
  void tail.finally(() => {
    if (learningGroupQueues.get(key) === tail) learningGroupQueues.delete(key);
  });
  return next;
}

export async function lockLearningPolicyIn(sql: DatabaseTransaction, projectId: string) {
  const [row] = await drizzleTransaction(sql)
    .select({ learningPolicy: project.learningPolicy })
    .from(project)
    .where(eq(project.id, projectId))
    .for("share");
  return row?.learningPolicy;
}

export function isLearningPolicyEnabled(
  policies: Awaited<ReturnType<typeof lockLearningPolicyIn>>,
  ownerId: string | null,
) {
  return (
    !policies ||
    (policies["project"]?.enabled !== false && (!ownerId || policies[ownerId]?.enabled !== false))
  );
}

export async function learningEnabledIn(
  sql: DatabaseTransaction,
  projectId: string,
  ownerId: string | null,
) {
  return isLearningPolicyEnabled(await lockLearningPolicyIn(sql, projectId), ownerId);
}

export async function retainLearningArtifactsIn(
  sql: DatabaseTransaction,
  turn: { id: string; command: { projectId: string; createdBy: string; ticketId?: string | null } },
  artifacts: LearningSourceArtifact[],
) {
  if (!sampleLearningCase(`turn:${turn.id}`, "completed") || !artifacts.length) return;
  const db = drizzleTransaction(sql);
  const [turnRow] = await db
    .select({
      loadedIds: typedSQL<
        string[]
      >`COALESCE(${agentTurn.meta}->'loadedSkillRevisionIds', '[]'::jsonb)`,
    })
    .from(agentTurn)
    .where(eq(agentTurn.id, turn.id));
  const loadedIds = turnRow?.loadedIds ?? [];
  const [personal] = loadedIds.length
    ? await db
        .select({ id: libraryRevision.id })
        .from(libraryRevision)
        .innerJoin(
          libraryItem,
          and(eq(libraryItem.id, libraryRevision.libraryId), eq(libraryItem.kind, "skill")),
        )
        .where(
          and(
            eq(libraryRevision.kind, "skill"),
            inArray(libraryRevision.id, loadedIds),
            eq(libraryItem.scope, "personal"),
          ),
        )
        .limit(1)
    : [];
  const ownerId = turn.command.ticketId && !personal ? null : turn.command.createdBy;
  if (!(await learningEnabledIn(sql, turn.command.projectId, ownerId))) return;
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
    await db
      .update(agentTurn)
      .set({
        meta: typedSQL`${agentTurn.meta} || jsonb_build_object('learningArtifacts', ${JSON.stringify(retained)}::jsonb)`,
      })
      .where(eq(agentTurn.id, turn.id));
}

export function pendingReviewRequests(
  sql: Sql | TransactionSql,
  scope: { projectId: string; ownerId: string | null } | null = null,
) {
  const db = drizzleTransaction(sql);
  const projectId = typedSQL<string>`(${auditEvent.payload}->'input'->>'projectId')::uuid`;
  const ownerId = typedSQL<
    string | null
  >`case when ${auditEvent.payload}->'input'->>'scope'='personal' then ${auditEvent.actorId} end`;
  const developerOnly = typedSQL<boolean>`(${auditEvent.payload}->'input'->>'developerOnly')::boolean`;
  return db
    .select({
      id: auditEvent.id,
      actorId: auditEvent.actorId,
      projectId,
      ownerId,
      developerOnly,
      cases: typedSQL<number>`(${auditEvent.payload}->'input'->>'cases')::int`,
      requestedAt: auditEvent.createdAt,
    })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.kind, "learning.command"),
        eq(auditEvent.scopeType, "learning"),
        scope ? eq(auditEvent.scopeId, scope.projectId) : undefined,
        eq(typedSQL<string>`${auditEvent.payload}->'input'->>'kind'`, "review-now"),
        gt(
          auditEvent.createdAt,
          typedSQL`now()-make_interval(secs=>${learningReviewWindowMs / 1000})`,
        ),
        scope ? eq(projectId, scope.projectId) : undefined,
        scope ? typedSQL`${ownerId} is not distinct from ${scope.ownerId}::uuid` : undefined,
        notExists(
          db
            .select({ id: learningReview.id })
            .from(learningReview)
            .where(
              and(
                eq(learningReview.kind, "work"),
                eq(learningReview.projectId, projectId),
                typedSQL`${learningReview.ownerId} is not distinct from ${ownerId}`,
                eq(learningReview.developerOnly, developerOnly),
                gt(learningReview.createdAt, auditEvent.createdAt),
              ),
            ),
        ),
      ),
    )
    .orderBy(auditEvent.createdAt)
    .limit(8);
}

type BlobOptions = { minBytes?: number; objects?: PrivateObjects };
const calibrationInputVersion = createHash("sha256")
  .update(JSON.stringify(calibrationCases))
  .digest("hex")
  .slice(0, 16);
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const calibrationReviewInputMarker = () => ({
  kind: "calibration" as const,
  version: calibrationInputVersion,
});

export async function storeLearningCaseSnapshot(snapshot: LearningCase, options?: BlobOptions) {
  const stored = await storeJsonBlob("learning-cases", snapshot, options);
  return isBlobRef(stored)
    ? { targets: snapshot.targets.map(({ target }) => ({ target })), data: stored }
    : snapshot;
}

export async function readLearningCaseSnapshot(
  stored: unknown,
  options?: { objects?: PrivateObjects },
): Promise<LearningCase> {
  const ref = isBlobRef(stored)
    ? stored
    : isRecord(stored) && isBlobRef(stored["data"])
      ? stored["data"]
      : null;
  return learningCase.parse(ref ? await readJsonBlob<LearningCase>(ref, options) : stored);
}

export async function storeLearningReviewInput(
  kind: "calibration" | "work",
  admittedCases: LearningCase[],
  options?: BlobOptions,
) {
  if (kind === "calibration") return calibrationReviewInputMarker();
  const stored = await storeJsonBlob("learning-review-inputs", admittedCases, options);
  if (!isBlobRef(stored)) return admittedCases;
  return admittedCases.map((item, i): { id: string; activity: string; $cases?: BlobRef } =>
    i === 0
      ? { id: item.id, activity: item.activity, $cases: stored }
      : { id: item.id, activity: item.activity },
  );
}

export async function readLearningReviewInput(
  stored: unknown,
  options?: { objects?: PrivateObjects },
): Promise<LearningCase[]> {
  if (
    isRecord(stored) &&
    stored["kind"] === "calibration" &&
    typeof stored["version"] === "string" &&
    stored["version"]
  )
    return calibrationCases;
  const ref = isBlobRef(stored)
    ? stored
    : Array.isArray(stored) && isRecord(stored[0]) && isBlobRef(stored[0]["$cases"])
      ? stored[0]["$cases"]
      : isRecord(stored) && isBlobRef(stored["data"])
        ? stored["data"]
        : null;
  return z
    .array(learningCase)
    .parse(ref ? await readJsonBlob<LearningCase[]>(ref, options) : stored);
}
