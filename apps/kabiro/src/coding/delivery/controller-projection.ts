import { DrizzleQueryError, eq, sql as query, type SQLWrapper } from "drizzle-orm";
import type { createDatabase, drizzleTransaction } from "#db/client";
import { change as changeTable, project, type StagingPromotionRecord, ticket } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { submittedCandidate } from "../../agents/agent/api";
import { projectAccessIn } from "../../platform/access/authority";
import type { RuntimeAttemptView } from "../runtime/types";
import type { createChangeIntegration, createDeliveryCoordination } from "./integration";
import type { createDeliveryVerification } from "./verification";

export function latestDeliveryApprovalAt(
  changeRef: Pick<typeof changeTable, "deliveryApproval" | "meta">,
  verificationId: SQLWrapper,
  verificationCommitSha: SQLWrapper,
) {
  return query<Date | null>`CASE
    WHEN ${changeRef.deliveryApproval}->>'verificationId' = ${verificationId}::text
      AND (
        CASE WHEN ${changeRef.meta}->'merge'->>'commitSha' = ${verificationCommitSha}
          THEN ${changeRef.meta}->'merge'->>'approvalId' END IS NULL
        OR ${changeRef.deliveryApproval}->>'id' = ${changeRef.meta}->'merge'->>'approvalId'
      )
    THEN (${changeRef.deliveryApproval}->>'approvedAt')::timestamptz
    ELSE NULL
  END`;
}

export type Database = ReturnType<typeof createDatabase>;
export type DrizzleDB = ReturnType<typeof drizzleTransaction>;
export type ForgeClient = ReturnType<typeof createForgejoClient>;
export type DeliveryIntegration = Pick<ReturnType<typeof createChangeIntegration>, "reconcile">;
export type DeliveryCoordination = ReturnType<typeof createDeliveryCoordination>;
export type DeliveryVerificationChecks = ReturnType<typeof createDeliveryVerification>;

export type RuntimeController = {
  startVerification(verificationID: string, userID: string): Promise<RuntimeAttemptView | null>;
  startStagingReplacement(promotionID: string, userID: string): Promise<RuntimeAttemptView | null>;
  pause(attemptID: string): Promise<RuntimeAttemptView | null>;
  stop(attemptID: string): Promise<RuntimeAttemptView | null>;
};

export type AgentController = {
  review?(changeID: string, reviewID: string, userID: string): Promise<unknown>;
  prompt(
    changeID: string,
    text: string,
    userID: string,
    commandID: string,
    repair?: boolean,
  ): Promise<unknown>;
};

export const bounded = (value: string, limit = 2_000): string =>
  value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;

export function failureMessage(cause: unknown, fallback: string): string {
  if (cause instanceof DrizzleQueryError) return failureMessage(cause.cause, fallback);
  return bounded(cause instanceof Error ? cause.message : fallback);
}

export async function hasActiveAgentTurn(db: DrizzleDB, changeID: string): Promise<boolean> {
  const [work] = await db.execute<{ id: string }>(
    query`SELECT id FROM kabiro.agent_turn WHERE change_id=${changeID} AND state IN ('pending','dispatching','running','uncertain') LIMIT 1`,
  );
  return Boolean(work);
}

export async function countFailedCorrections(db: DrizzleDB, changeID: string) {
  const [row] = await db.execute<{ count: number }>(query`
    SELECT ((SELECT count(*) FROM kabiro.verification WHERE change_id=${changeID} AND state='failed' AND (meta->>'repairPromptedAt') IS NOT NULL)
      + (SELECT count(*) FROM kabiro.candidate_review WHERE change_id=${changeID} AND state='changes-requested' AND repair_prompted_at IS NOT NULL))::int AS count`);
  return Number(row?.count ?? 0);
}

export type DeliveryChangeRow = {
  id: string;
  projectID: string;
  ticketID: string;
  title: string;
  description: string;
  branchName: string;
  baseSHA: string;
  state: string;
  trashed: boolean;
  userID: string;
  repositoryURL: string;
  defaultBranch: string;
  commitSHA: string | null;
  runtimeAttemptID: string | null;
  deliveryWaitingSHA: string | null;
};

export async function readDeliveryChange(
  db: DrizzleDB,
  changeID: string,
): Promise<DeliveryChangeRow | null> {
  const rows = await db
    .select({
      id: changeTable.id,
      projectID: changeTable.projectId,
      ticketID: changeTable.ticketId,
      title: ticket.title,
      description: ticket.description,
      branchName: changeTable.branchName,
      baseSHA: query<string>`COALESCE(${changeTable.integrationBaseSha}, ${changeTable.baseSha})`,
      state: changeTable.state,
      trashed: query<boolean>`${ticket.trashedAt} IS NOT NULL`,
      userID: changeTable.createdBy,
      repositoryURL: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
      commitSHA: changeTable.headSha,
      runtimeAttemptID: changeTable.runtimeAttemptId,
      deliveryWaitingSHA: query<string | null>`${changeTable.meta}->>'deliveryWaitingSha'`,
    })
    .from(changeTable)
    .innerJoin(ticket, eq(ticket.id, changeTable.ticketId))
    .innerJoin(project, eq(project.id, changeTable.projectId))
    .where(eq(changeTable.id, changeID));
  return rows[0] ?? null;
}

export async function hasOpenReviewThread(db: DrizzleDB, changeID: string) {
  const [row] = await db.execute<{ id: string }>(
    query`SELECT id FROM kabiro.review_feedback WHERE change_id=${changeID} AND kind='thread' AND state<>'resolved' LIMIT 1`,
  );
  return Boolean(row);
}

export async function isChangeBlockedForDelivery(
  db: DrizzleDB,
  changeID: string,
  options: { commitSHA?: string; includeSlotState?: boolean } = {},
): Promise<boolean> {
  const [row] = await db.execute<{
    state: string;
    headSha: string | null;
    deliveryWaitingSha: string | null;
    sessionState: string | null;
    sessionStopPending: boolean;
    trashedAt: Date | null;
    hasReviewAuthority: boolean;
    workspaceSubmitted: boolean;
  }>(query`
    SELECT c.state, c.head_sha AS "headSha", c.meta->>'deliveryWaitingSha' AS "deliveryWaitingSha",
      c.session_state AS "sessionState", c.session_stop_pending AS "sessionStopPending",
      t.trashed_at AS "trashedAt", (at.authority->'review') IS NOT NULL AS "hasReviewAuthority",
      (c.meta->>'commitSource'='workspace' AND c.meta->'submission'->>'state'='succeeded' AND c.meta->'submission'->>'commitSha'=c.head_sha) AS "workspaceSubmitted"
    FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id LEFT JOIN kabiro.agent_turn at ON at.id=c.session_active_turn_id
    WHERE c.id=${changeID}`);
  if (!row) return false;
  if (
    options.includeSlotState &&
    (["cancelled", "cancelling", "failed", "delivered"].includes(row.state) ||
      row.trashedAt !== null ||
      (row.headSha !== null && row.deliveryWaitingSha === row.headSha))
  )
    return true;
  const sessionBlocked =
    (row.sessionStopPending && (options.includeSlotState || row.sessionState !== null)) ||
    (row.sessionState !== null &&
      ((["failed", "stopped", "waiting"].includes(row.sessionState) &&
        (options.includeSlotState || !row.workspaceSubmitted)) ||
        (["starting", "working"].includes(row.sessionState) && !row.hasReviewAuthority)));
  if (sessionBlocked) return true;
  if (options.includeSlotState) return hasOpenReviewThread(db, changeID);
  if (row.sessionState === null || !options.commitSHA) return false;
  const [latestReview] = await db.execute<{ state: string; turnState: string | null }>(query`
    SELECT r.state, rt.state AS "turnState"
    FROM kabiro.candidate_review r
    JOIN kabiro.verification v ON v.id=r.verification_id
    LEFT JOIN kabiro.agent_turn rt ON rt.id=r.turn_id
    WHERE r.change_id=${changeID} AND v.commit_sha=${options.commitSHA}
    ORDER BY r.ordinal DESC LIMIT 1`);
  return Boolean(
    latestReview &&
      (latestReview.state === "incomplete" ||
        ["failed", "stopped", "uncertain"].includes(latestReview.turnState ?? "")),
  );
}

export async function listReconcilableChanges(db: DrizzleDB) {
  return db.execute<{ id: string; projectID: string; createdAt: string }>(query`
    SELECT DISTINCT c.id, c.project_id AS "projectID", c.created_at AS "createdAt"
    FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
    WHERE EXISTS(SELECT 1 FROM kabiro.project p WHERE p.id=c.project_id AND p.delivery_queue_change_id=c.id)
      OR EXISTS(SELECT 1 FROM kabiro.verification v LEFT JOIN kabiro.runtime_attempt a ON a.id=v.runtime_attempt_id
        WHERE v.change_id=c.id AND ((v.meta->>'runnerId') IS NOT NULL OR a.state NOT IN ('stopped','failed')))
      OR (c.head_sha IS NOT NULL AND c.state NOT IN ('failed','cancelled') AND t.trashed_at IS NULL
        AND (c.state<>'active' OR COALESCE(c.meta->>'deliveryWaitingSha','')<>c.head_sha)
        AND (c.state<>'delivered' OR (c.staging_promotion IS NOT NULL AND (c.staging_promotion->>'state')<>'failed'
          AND ((c.staging_promotion->>'completedAt') IS NULL OR (c.staging_promotion->>'lastError') IS NOT NULL))))
    ORDER BY c.created_at ASC, c.id ASC`);
}

type VerificationDiagnosisMeta = {
  kind?: string;
  runtimeAttemptId?: string;
  jobs?: unknown[];
} | null;
type DeliveryViewRow = {
  projectId: string;
  changeState: string;
  cancelRequestedAt: Date | null;
  sessionState: string | null;
  sessionStopPending: boolean;
  changeMeta: Record<string, unknown> | null;
  ticketId: string | null;
  ticketState: string | null;
  ticketTrashedAt: Date | null;
  latestTurnId: string | null;
  latestTurnInput: { kind?: string } | null;
  latestTurnState: string | null;
  verificationId: string | null;
  verificationCommitSha: string | null;
  verificationState: string | null;
  verificationSummary: string | null;
  verificationActionRunId: string | null;
  actionRunUrl: string | null;
  verificationCompletedAt: Date | null;
  verificationCreatedBy: string | null;
  verificationMeta: Record<string, unknown> | null;
  vrId: string | null;
  vrVerificationId: string | null;
  vrState: string | null;
  vrFailure: string | null;
  vrReadyAt: Date | null;
  vrMeta: Record<string, unknown> | null;
  reviewId: string | null;
  reviewState: string | null;
  reviewTurnId: string | null;
  reviewResult: {
    summary?: string | null;
    ui?: string | null;
    criteria?: unknown;
    findings?: unknown;
  } | null;
  reviewTurnState: string | null;
  reviewTurnOutcomeSummary: string | null;
  openReviewThreads: number;
  approvedAt: Date | null;
  promotion: StagingPromotionRecord | null;
  replacementRuntimeState: string | null;
  replacementFailure: string | null;
};

function evaluateDeliveryCandidates(
  row: DeliveryViewRow,
  vMeta: Record<string, unknown> | null,
  diagnosis: VerificationDiagnosisMeta,
  vrMeta: Record<string, unknown> | null,
) {
  const activeUncancelled =
    row.changeState === "active" &&
    row.cancelRequestedAt === null &&
    row.ticketId !== null &&
    row.ticketTrashedAt === null;
  const sessionCommitted = row.sessionState === "committed" && !row.sessionStopPending;
  return {
    checksStopCandidate:
      activeUncancelled &&
      row.sessionState === "stopped" &&
      !row.sessionStopPending &&
      row.verificationState !== null &&
      row.verificationState !== "cancelled",
    checksRetryCandidate:
      activeUncancelled &&
      row.verificationState === "failed" &&
      (row.sessionState === null || sessionCommitted) &&
      vMeta?.["runnerId"] == null &&
      row.verificationActionRunId !== null &&
      row.verificationCompletedAt !== null &&
      vMeta?.["repairPromptedAt"] == null &&
      row.vrState === "stopped" &&
      row.vrVerificationId === row.verificationId &&
      diagnosis?.kind === "execution-failed" &&
      diagnosis.runtimeAttemptId === row.vrId &&
      Array.isArray(diagnosis.jobs) &&
      diagnosis.jobs.length === 0 &&
      row.openReviewThreads === 0,
    computeWaitCandidate:
      activeUncancelled &&
      sessionCommitted &&
      row.ticketState !== "cancelled" &&
      row.verificationCreatedBy !== null &&
      vrMeta?.["computeWaitReason"] === "compute-capacity" &&
      row.vrVerificationId === row.verificationId &&
      row.vrState === "starting" &&
      !row.vrFailure &&
      row.vrReadyAt === null &&
      (row.verificationState === "pending" || row.verificationState === "runner-starting"),
  };
}

function projectVerificationAndReview(row: DeliveryViewRow, diagnosis: VerificationDiagnosisMeta) {
  const failedRuntime =
    row.vrId !== null &&
    row.verificationState !== null &&
    ["pending", "runner-starting", "running"].includes(row.verificationState) &&
    (row.vrState === "failed" || (row.vrState === "stopped" && row.vrFailure !== null));
  const preparing =
    (row.verificationState === "pending" || row.verificationState === "runner-starting") &&
    (row.vrState === "create-intended" || row.vrState === "starting");
  const reviewInterrupted =
    (row.reviewState === "pending" || row.reviewState === "running") &&
    row.reviewTurnState !== null &&
    ["failed", "stopped", "uncertain"].includes(row.reviewTurnState);
  return {
    verificationState: failedRuntime ? "failed" : row.verificationState,
    verificationSummary: failedRuntime
      ? (row.vrFailure?.slice(0, 1_000) ?? "Verification compute failed before checks completed.")
      : row.verificationSummary,
    verificationPreparationFailure:
      preparing && row.vrFailure ? row.vrFailure.slice(0, 1_000) : null,
    verificationFailureKind: failedRuntime
      ? "execution-failed"
      : row.verificationState === "failed"
        ? (diagnosis?.kind ?? null)
        : null,
    correctionState: row.latestTurnInput?.kind === "change-repair" ? row.latestTurnState : null,
    reviewId: row.reviewId,
    reviewState: reviewInterrupted ? row.reviewTurnState : row.reviewState,
    reviewCurrent: Boolean(row.reviewTurnId && row.reviewTurnId === row.latestTurnId),
    reviewSummary: row.reviewResult?.summary ?? row.reviewTurnOutcomeSummary ?? null,
    reviewUi: row.reviewResult?.ui ?? null,
    reviewCriteria: row.reviewResult?.criteria ?? null,
    reviewFindings: row.reviewResult?.findings ?? null,
  };
}

function projectMergeAndPromotion(row: DeliveryViewRow, meta: Record<string, unknown>) {
  const pr = (meta["pullRequest"] ?? null) as {
    number?: number | string | null;
    url?: string | null;
    state?: string | null;
  } | null;
  const merge = (meta["merge"] ?? null) as {
    commitSha?: string | null;
    state?: string | null;
    mergeSha?: string | null;
  } | null;
  const mergeMatches = Boolean(
    row.verificationCommitSha && merge?.commitSha === row.verificationCommitSha,
  );
  const promotion = row.promotion;
  const promotionState = promotion?.state ?? null;
  const promotionLastError = promotion?.lastError ?? null;
  const cleanupPending =
    promotionState === "succeeded" &&
    (promotion?.completedAt ?? null) === null &&
    promotionLastError === null;
  return {
    pullRequestNumber: pr?.number ?? null,
    pullRequestUrl: pr?.url ?? null,
    pullRequestState: pr?.state ?? null,
    mergeState: mergeMatches ? (merge?.state ?? null) : null,
    mergedCommitSha: mergeMatches ? (merge?.mergeSha ?? null) : null,
    promotionId: promotion?.id ?? null,
    promotionState,
    cleanupError: cleanupPending ? "Delivery cleanup pending" : promotionLastError,
    cleanupPending,
    replacementRuntimeAttemptId: promotion?.replacementRuntimeAttemptId ?? null,
    replacementRuntimeState: row.replacementRuntimeState,
    promotionFailure: row.replacementFailure ? row.replacementFailure.slice(0, 2_000) : null,
  };
}

export async function getDeliveryView(database: Database, changeID: string) {
  const [row] = await database.client<DeliveryViewRow[]>`
    SELECT c.project_id AS "projectId", c.state AS "changeState", c.cancel_requested_at AS "cancelRequestedAt",
      c.session_state AS "sessionState", c.session_stop_pending AS "sessionStopPending", c.meta AS "changeMeta",
      t.id AS "ticketId", t.state AS "ticketState", t.trashed_at AS "ticketTrashedAt",
      lt.id AS "latestTurnId", lt.input AS "latestTurnInput", lt.state AS "latestTurnState",
      v.id AS "verificationId", v.commit_sha AS "verificationCommitSha", v.state AS "verificationState",
      v.summary AS "verificationSummary", v.action_run_id::text AS "verificationActionRunId",
      v.action_run_url AS "actionRunUrl", v.completed_at AS "verificationCompletedAt",
      v.created_by AS "verificationCreatedBy", v.meta AS "verificationMeta",
      vr.id AS "vrId", vr.verification_id AS "vrVerificationId", vr.state AS "vrState",
      vr.failure AS "vrFailure", vr.ready_at AS "vrReadyAt", vr.meta AS "vrMeta",
      r.id AS "reviewId", r.state AS "reviewState", r.turn_id AS "reviewTurnId", r.result AS "reviewResult",
      rt.state AS "reviewTurnState", rt.outcome_summary AS "reviewTurnOutcomeSummary",
      (SELECT count(*)::int FROM kabiro.review_feedback WHERE change_id=c.id AND kind='thread' AND state<>'resolved') AS "openReviewThreads",
      CASE WHEN c.delivery_approval->>'verificationId'=v.id::text AND (
        CASE WHEN c.meta->'merge'->>'commitSha'=v.commit_sha THEN c.meta->'merge'->>'approvalId' END IS NULL
        OR c.delivery_approval->>'id'=c.meta->'merge'->>'approvalId'
      ) THEN (c.delivery_approval->>'approvedAt')::timestamptz ELSE NULL END AS "approvedAt",
      c.staging_promotion AS promotion, rep.state AS "replacementRuntimeState", rep.failure AS "replacementFailure"
    FROM kabiro.change c
    LEFT JOIN kabiro.ticket t ON t.id=c.ticket_id
    LEFT JOIN LATERAL (SELECT id, input, state FROM kabiro.agent_turn WHERE change_id=c.id ORDER BY created_at DESC, id DESC LIMIT 1) lt ON true
    LEFT JOIN LATERAL (SELECT id, commit_sha, state, summary, action_run_id, action_run_url, completed_at, runtime_attempt_id, created_by, meta
      FROM kabiro.verification WHERE change_id=c.id AND commit_sha=c.head_sha ORDER BY created_at DESC LIMIT 1) v ON true
    LEFT JOIN kabiro.runtime_attempt vr ON vr.id=v.runtime_attempt_id
    LEFT JOIN LATERAL (SELECT id, state, turn_id, result FROM kabiro.candidate_review WHERE verification_id=v.id ORDER BY ordinal DESC LIMIT 1) r ON true
    LEFT JOIN kabiro.agent_turn rt ON rt.id=r.turn_id
    LEFT JOIN kabiro.runtime_attempt rep ON rep.id=(c.staging_promotion->>'replacementRuntimeAttemptId')::uuid
    WHERE c.id=${changeID}`;
  if (!row) return null;

  const meta = row.changeMeta ?? {};
  const vMeta = row.verificationMeta;
  const diagnosis = (vMeta?.["diagnosis"] ?? null) as VerificationDiagnosisMeta;
  const { checksStopCandidate, checksRetryCandidate, computeWaitCandidate } =
    evaluateDeliveryCandidates(row, vMeta, diagnosis, row.vrMeta);
  const [submitted, verificationComputeWait] = await Promise.all([
    checksStopCandidate || checksRetryCandidate
      ? database.client<{ submitted: boolean }[]>`
          SELECT (${submittedCandidate(database.client)}) AS submitted FROM kabiro.change change WHERE change.id=${changeID}
        `.then((rows) => rows[0]?.submitted === true)
      : Promise.resolve(false),
    computeWaitCandidate && row.verificationCreatedBy
      ? projectAccessIn(database.client, row.verificationCreatedBy, row.projectId)
          .then(() => true)
          .catch(() => false)
      : Promise.resolve(false),
  ]);

  return {
    verificationId: row.verificationId,
    checksStopId:
      checksStopCandidate && submitted ? ((meta["sessionStopId"] as string | null) ?? null) : null,
    checksRetryAttemptId: checksRetryCandidate && submitted ? row.vrId : null,
    verificationCommitSha: row.verificationCommitSha,
    verificationComputeWait,
    actionRunUrl: row.actionRunUrl,
    openReviewThreads: row.openReviewThreads,
    approvedAt: row.approvedAt,
    ...projectVerificationAndReview(row, diagnosis),
    ...projectMergeAndPromotion(row, meta),
  };
}
