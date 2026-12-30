import { createHash } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { modelConnection, ticket as T, verification as V } from "#db/schema";
import type { DeliveryRecord, ExecutionProvenance } from "#domain/provenance";
import type { DeliveryPolicy } from "#domain/usage";
import { readModelEnv } from "../../agents/models/api";
import { policyIn } from "../../platform/usage/api";

export const sha256Hex = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

export async function buildExecutionProvenanceIn(
  tx: DbExecutor,
  input: {
    runId: string;
    kind: "build" | "repair";
    commitSha: string;
    userId: string;
    modelId: string;
    connectionId?: string | null | undefined;
    skillRevisionIds: readonly string[];
  },
): Promise<ExecutionProvenance> {
  const conn = input.connectionId
    ? (
        await tx
          .select({
            provider: modelConnection.provider,
            label: modelConnection.label,
          })
          .from(modelConnection)
          .where(eq(modelConnection.id, input.connectionId))
          .limit(1)
      )[0]
    : undefined;
  return {
    runId: input.runId,
    kind: input.kind,
    commitSha: input.commitSha,
    userId: input.userId,
    modelId: input.modelId,
    provider: conn?.provider ?? readModelEnv().provider,
    connectionId: input.connectionId ?? null,
    connectionLabel: conn?.label ?? null,
    skillRevisionIds: [...input.skillRevisionIds],
    completedAt: new Date().toISOString(),
  };
}

type DeliveryTicketInput = {
  id: string;
  projectId: string;
  title: string;
  currentContent: string | null;
  requirementApprovedAt: Date | null;
  requirementApprovedBy: string | null;
  requirementDigest: string | null;
  lastExecutionReceipt: ExecutionProvenance | null;
  deliveryApproval: {
    commitSha: string;
    baseSha: string;
    approvedBy: string;
    approvedAt: string;
  } | null;
  baseSha: string | null;
  prNumber: number | null;
};

type DeliveryVerificationInput = {
  id: string;
  ticketId: string;
  commitSha: string;
  actionRunId: number | null;
  reviewId: string | null;
  reviewState: "pending" | "running" | "passed" | "changes-requested" | "incomplete" | null;
  reviewResult: unknown;
  completedAt: Date | null;
};

function extractSafetyProofLevel(reviewResult: unknown): number | null {
  if (!reviewResult || typeof reviewResult !== "object") return null;
  const proof = (reviewResult as Record<string, unknown>)["safetyProof"];
  if (!proof || typeof proof !== "object") return null;
  const level = (proof as Record<string, unknown>)["level"];
  return typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 5
    ? level
    : null;
}

function assembleDeliveryRecord(
  row: DeliveryTicketInput,
  ver: DeliveryVerificationInput | undefined,
  reviewedVer: DeliveryVerificationInput | undefined,
  input: {
    source: "frozen" | "reconstructed";
    commitSha: string;
    mergeSha: string;
    deliveredAt: Date;
    policy: DeliveryPolicy | null;
  },
): DeliveryRecord {
  const isFrozen = input.source === "frozen";
  const matchingExecution =
    row.lastExecutionReceipt &&
    (row.lastExecutionReceipt.commitSha === null ||
      row.lastExecutionReceipt.commitSha === input.commitSha)
      ? row.lastExecutionReceipt
      : null;
  const reviewSource = ver?.reviewId ? ver : reviewedVer;
  return {
    schemaVersion: "kabiro.delivery-record/v1",
    source: input.source,
    ticketId: row.id,
    projectId: row.projectId,
    title: row.title,
    requirement: {
      approvedBy: row.requirementApprovedBy ?? null,
      approvedAt: row.requirementApprovedAt?.toISOString() ?? null,
      digestSha256:
        row.requirementDigest ??
        (isFrozen && row.currentContent ? sha256Hex(row.currentContent) : null),
    },
    execution: matchingExecution,
    verification: ver
      ? {
          id: ver.id,
          commitSha: ver.commitSha,
          actionRunId: ver.actionRunId ?? null,
          reviewId: reviewSource?.reviewId ?? null,
          reviewState: reviewSource?.reviewState ?? null,
          safetyProofLevel: extractSafetyProofLevel(reviewSource?.reviewResult),
          completedAt: ver.completedAt?.toISOString() ?? null,
        }
      : null,
    delivery: {
      commitSha: input.commitSha,
      baseSha: row.deliveryApproval?.baseSha ?? row.baseSha ?? null,
      mergeSha: input.mergeSha,
      prNumber: row.prNumber ?? null,
      approvedBy: row.deliveryApproval?.approvedBy ?? null,
      approvedAt: row.deliveryApproval?.approvedAt ?? null,
      deliveredAt: input.deliveredAt.toISOString(),
      policy: isFrozen ? input.policy : null,
    },
  };
}

export async function buildDeliveryRecordIn(
  tx: DbExecutor,
  input: {
    ticketId: string;
    source: "frozen" | "reconstructed";
    commitSha: string;
    mergeSha: string;
    deliveredAt: Date;
    policy?: DeliveryPolicy | undefined;
  },
): Promise<DeliveryRecord | null> {
  const [row] = await tx
    .select({
      id: T.id,
      projectId: T.projectId,
      title: T.title,
      currentContent: T.currentContent,
      requirementApprovedAt: T.requirementApprovedAt,
      requirementApprovedBy: T.requirementApprovedBy,
      requirementDigest: T.requirementDigest,
      lastExecutionReceipt: T.lastExecutionReceipt,
      deliveryApproval: T.deliveryApproval,
      baseSha: T.baseSha,
      prNumber: T.prNumber,
    })
    .from(T)
    .where(eq(T.id, input.ticketId))
    .limit(1);
  if (!row) return null;
  const sourceCommitSha = row.lastExecutionReceipt?.sourceCommitSha ?? null;
  const candidateShas =
    sourceCommitSha && sourceCommitSha !== input.commitSha
      ? [input.commitSha, sourceCommitSha]
      : [input.commitSha];
  const [verRows, pol] = await Promise.all([
    tx
      .select({
        id: V.id,
        ticketId: V.ticketId,
        commitSha: V.commitSha,
        actionRunId: V.actionRunId,
        reviewId: V.reviewId,
        reviewState: V.reviewState,
        reviewResult: V.reviewResult,
        completedAt: V.completedAt,
      })
      .from(V)
      .where(and(eq(V.ticketId, row.id), inArray(V.commitSha, candidateShas)))
      .orderBy(desc(V.createdAt)),
    input.source === "frozen" && !input.policy
      ? policyIn(tx, row.projectId)
      : Promise.resolve(null),
  ]);
  const ver = verRows.find((v) => v.commitSha === input.commitSha);
  const reviewedVer =
    (ver?.reviewId ? ver : undefined) ??
    (sourceCommitSha
      ? verRows.find((v) => v.commitSha === sourceCommitSha && v.reviewId)
      : undefined);
  return assembleDeliveryRecord(row, ver, reviewedVer, {
    source: input.source,
    commitSha: input.commitSha,
    mergeSha: input.mergeSha,
    deliveredAt: input.deliveredAt,
    policy:
      input.source === "frozen"
        ? (input.policy ?? pol?.effective.deliveryPolicy ?? "standard")
        : null,
  });
}

export async function reconstructDeliveryRecordsBatchIn(
  tx: DbExecutor,
  rows: ReadonlyArray<
    DeliveryTicketInput & {
      headSha: string | null;
      mergeSha: string;
      deliveredAt: Date;
    }
  >,
): Promise<Map<string, DeliveryRecord>> {
  const out = new Map<string, DeliveryRecord>();
  if (!rows.length) return out;
  const ticketIds = rows.map((r) => r.id);
  const verRows = await tx
    .select({
      id: V.id,
      ticketId: V.ticketId,
      commitSha: V.commitSha,
      actionRunId: V.actionRunId,
      reviewId: V.reviewId,
      reviewState: V.reviewState,
      reviewResult: V.reviewResult,
      completedAt: V.completedAt,
    })
    .from(V)
    .where(inArray(V.ticketId, ticketIds))
    .orderBy(desc(V.createdAt));
  const verByKey = new Map<string, DeliveryVerificationInput>();
  for (const v of verRows) {
    const key = `${v.ticketId}:${v.commitSha}`;
    if (!verByKey.has(key)) verByKey.set(key, v);
  }
  for (const row of rows) {
    const commitSha = row.headSha ?? row.mergeSha;
    const ver = verByKey.get(`${row.id}:${commitSha}`);
    const sourceSha = row.lastExecutionReceipt?.sourceCommitSha;
    const reviewedVer =
      (ver?.reviewId ? ver : undefined) ??
      (sourceSha ? verByKey.get(`${row.id}:${sourceSha}`) : undefined);
    out.set(
      row.id,
      assembleDeliveryRecord(row, ver, reviewedVer, {
        source: "reconstructed",
        commitSha,
        mergeSha: row.mergeSha,
        deliveredAt: row.deliveredAt,
        policy: null,
      }),
    );
  }
  return out;
}
