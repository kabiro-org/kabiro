import { createHash } from "node:crypto";
import { and, eq, gt, inArray, notExists, sql as typedSQL } from "drizzle-orm";
import type { Sql, TransactionSql } from "postgres";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  auditEvent,
  learningReview,
  libraryItem,
  libraryRevision,
  project,
} from "#db/schema";
import {
  type LearningCase,
  LearningResultRejected,
  learningCase,
  learningReviewWindowMs,
  sampleLearningCase,
} from "#domain/learning";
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

const semanticPredicates = new Set([
  "Work review must account for every admitted case exactly once",
  "Unknown work review case",
  "Work review cited unobserved evidence",
  "Missing work evidence cannot establish a review verdict",
  "A learning finding needs observed work",
  "An improvement edit must change its declared target",
  "An improvement edit must name an observed exact revision and text",
]);

export function learningRejectionReason(cause: unknown, genericReason: string) {
  if (!(cause instanceof LearningResultRejected)) return genericReason;
  // Exact Kabiro-owned predicates only. Never copy schema output, prose or nested causes.
  const message = cause.message;
  return semanticPredicates.has(message)
    ? `${genericReason} Diagnostic: ${message}.`
    : genericReason;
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

export async function learningEnabledIn(
  sql: DatabaseTransaction,
  projectId: string,
  ownerId: string | null,
) {
  await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`learning-policy:${projectId}:project`}, 0))`;
  if (ownerId)
    await sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`learning-policy:${projectId}:${ownerId}`}, 0))`;
  const [row] = await drizzleTransaction(sql)
    .select({ learningPolicy: project.learningPolicy })
    .from(project)
    .where(eq(project.id, projectId));
  const policies = row?.learningPolicy;
  if (!policies) return true;
  if (policies["project"]?.enabled === false) return false;
  if (ownerId && policies[ownerId]?.enabled === false) return false;
  return true;
}

export type LearningSourceArtifact = { reference: string; body: string; truncated: boolean };

export async function retainLearningArtifactsIn(
  sql: DatabaseTransaction,
  turn: { id: string; command: { projectId: string; createdBy: string; ticketId?: string | null } },
  artifacts: LearningSourceArtifact[],
) {
  if (!sampleLearningCase(`turn:${turn.id}`, "completed") || !artifacts.length) return;
  const db = drizzleTransaction(sql);
  const [turnRow] = await db
    .select({
      loadedSkillRevisionIds: typedSQL<
        string[]
      >`COALESCE(${agentTurn.meta}->'loadedSkillRevisionIds', '[]'::jsonb)`,
    })
    .from(agentTurn)
    .where(eq(agentTurn.id, turn.id));
  const loadedIds = turnRow?.loadedSkillRevisionIds ?? [];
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
    .map((artifact, ordinal) => ({
      ordinal,
      reference: artifact.reference.slice(0, 400),
      body: artifact.body.slice(0, 2_000),
      truncated: artifact.truncated || artifact.body.length > 2_000,
    }));
  if (retained.length)
    await db
      .update(agentTurn)
      .set({
        meta: typedSQL`${agentTurn.meta} || jsonb_build_object('learningArtifacts', ${JSON.stringify(retained)}::jsonb)`,
      })
      .where(eq(agentTurn.id, turn.id));
}

export type ReviewRequest = {
  id: string;
  actorId: string;
  projectId: string;
  ownerId: string | null;
  developerOnly: boolean;
  cases: number;
  requestedAt: Date;
};

// A request is pending until its visibility group starts a work review after it, or an hour
// passes. Calibration never consumes it, so a request survives the judge's first check.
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

type CalibrationInputMarker = {
  kind: "calibration";
  version: string;
};

type WrappedCaseSnapshot = {
  targets: Array<{ target: LearningCase["targets"][number]["target"] }>;
  data: BlobRef;
};

type WorkReviewInputEntry =
  | { id: string; activity: string; $cases: BlobRef }
  | { id: string; activity: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCalibrationInputMarker(value: unknown): value is CalibrationInputMarker {
  return (
    isRecord(value) &&
    value["kind"] === "calibration" &&
    typeof value["version"] === "string" &&
    value["version"].length > 0
  );
}

export async function storeLearningCaseSnapshot(
  snapshot: LearningCase,
  options?: BlobOptions,
): Promise<LearningCase | WrappedCaseSnapshot> {
  const stored = await storeJsonBlob("learning-cases", snapshot, options);
  if (!isBlobRef(stored)) return snapshot;
  return {
    targets: snapshot.targets.map(({ target }) => ({ target })),
    data: stored,
  };
}

export async function readLearningCaseSnapshot(
  stored: unknown,
  options?: { objects?: PrivateObjects },
): Promise<LearningCase> {
  if (isBlobRef(stored))
    return learningCase.parse(await readJsonBlob<LearningCase>(stored, options));
  if (isRecord(stored) && isBlobRef(stored["data"]))
    return learningCase.parse(await readJsonBlob<LearningCase>(stored["data"], options));
  return learningCase.parse(stored);
}

export function calibrationReviewInputMarker(): CalibrationInputMarker {
  return { kind: "calibration", version: calibrationInputVersion };
}

export async function storeLearningReviewInput(
  kind: "calibration" | "work",
  admittedCases: LearningCase[],
  options?: BlobOptions,
): Promise<CalibrationInputMarker | LearningCase[] | WorkReviewInputEntry[]> {
  if (kind === "calibration") return calibrationReviewInputMarker();
  const stored = await storeJsonBlob("learning-review-inputs", admittedCases, options);
  if (!isBlobRef(stored)) return admittedCases;
  return admittedCases.map((item, index) =>
    index === 0
      ? { id: item.id, activity: item.activity, $cases: stored }
      : { id: item.id, activity: item.activity },
  );
}

export async function readLearningReviewInput(
  stored: unknown,
  options?: { objects?: PrivateObjects },
): Promise<LearningCase[]> {
  if (isCalibrationInputMarker(stored)) return calibrationCases;
  if (isBlobRef(stored))
    return z.array(learningCase).parse(await readJsonBlob<LearningCase[]>(stored, options));
  if (Array.isArray(stored) && stored.length > 0) {
    const first = stored[0];
    if (isRecord(first) && isBlobRef(first["$cases"]))
      return z
        .array(learningCase)
        .parse(await readJsonBlob<LearningCase[]>(first["$cases"], options));
  }
  if (isRecord(stored) && isBlobRef(stored["data"]))
    return z.array(learningCase).parse(await readJsonBlob<LearningCase[]>(stored["data"], options));
  return z.array(learningCase).parse(stored);
}
