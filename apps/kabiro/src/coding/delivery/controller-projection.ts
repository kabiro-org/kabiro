import {
  and,
  asc,
  count,
  DrizzleQueryError,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql as query,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  candidateReview,
  change as changeTable,
  project,
  reviewFeedback,
  runtimeAttempt,
  ticket,
  verification as verificationTable,
} from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { submittedCandidate } from "../../agents/agent/api";
import { projectAccessIn } from "../../platform/access/authority";
import type { RuntimeAttemptView } from "../runtime/types";
import type { createChangeIntegration, createDeliveryCoordination } from "./integration";
import type { createDeliveryVerification } from "./verification";

type PromotionQueryDB = Pick<
  ReturnType<typeof createDatabase>["db"] | ReturnType<typeof drizzleTransaction>,
  "select"
>;

export function currentPromotionSubquery(db: PromotionQueryDB, aliasName = "promotion") {
  const promoChange = alias(changeTable, `${aliasName}_change`);
  const latestEl = db
    .select({
      el: query<Record<string, unknown>>`el`.as(`${aliasName}_el`),
    })
    .from(query`jsonb_array_elements(${promoChange.stagingPromotions}) AS el`)
    .orderBy(desc(query<number>`(el->>'ordinal')::integer`))
    .limit(1)
    .as(`${aliasName}_latest`);
  return db
    .select({
      id: query<string>`(${latestEl.el}->>'id')::uuid`.as(`${aliasName}_id`),
      changeId: query<string>`${promoChange.id}`.as(`${aliasName}_change_id`),
      projectId: query<string>`${promoChange.projectId}`.as(`${aliasName}_project_id`),
      commitSha: query<string>`${latestEl.el}->>'commitSha'`.as(`${aliasName}_commit_sha`),
      previousRuntimeAttemptId: query<
        string | null
      >`(${latestEl.el}->>'previousRuntimeAttemptId')::uuid`.as(
        `${aliasName}_previous_runtime_attempt_id`,
      ),
      replacementRuntimeAttemptId: query<
        string | null
      >`(${latestEl.el}->>'replacementRuntimeAttemptId')::uuid`.as(
        `${aliasName}_replacement_runtime_attempt_id`,
      ),
      state: query<string>`${latestEl.el}->>'state'`.as(`${aliasName}_state`),
      lastError: query<string | null>`${latestEl.el}->>'lastError'`.as(`${aliasName}_last_error`),
      completedAt: query<Date | null>`(${latestEl.el}->>'completedAt')::timestamptz`.as(
        `${aliasName}_completed_at`,
      ),
      ordinal: query<number>`(${latestEl.el}->>'ordinal')::integer`.as(`${aliasName}_ordinal`),
      createdBy: query<string | null>`(${latestEl.el}->>'createdBy')::uuid`.as(
        `${aliasName}_created_by`,
      ),
    })
    .from(promoChange)
    .innerJoinLateral(latestEl, query`true`)
    .where(query`jsonb_array_length(${promoChange.stagingPromotions}) > 0`)
    .as(aliasName);
}

export function latestDeliveryApprovalAt(
  changeRef: Pick<typeof changeTable, "deliveryApprovals" | "meta">,
  verificationId: SQLWrapper,
  verificationCommitSha: SQLWrapper,
) {
  return query<Date | null>`(
    SELECT (el->>'approvedAt')::timestamptz
    FROM jsonb_array_elements(${changeRef.deliveryApprovals}) AS el
    WHERE el->>'verificationId' = ${verificationId}::text
      AND (
        CASE WHEN ${changeRef.meta}->'merge'->>'commitSha' = ${verificationCommitSha}
          THEN ${changeRef.meta}->'merge'->>'approvalId' END IS NULL
        OR el->>'id' = ${changeRef.meta}->'merge'->>'approvalId'
      )
    ORDER BY (el->>'approvedAt')::timestamptz DESC, (el->>'id')::uuid DESC
    LIMIT 1
  )`;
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

export function bounded(value: string, limit = 2_000): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`;
}

export function failureMessage(cause: unknown, fallback: string): string {
  // Drizzle's wrapper includes SQL parameters. Persist the original driver
  // message as before, never runner credentials or other query inputs.
  if (cause instanceof DrizzleQueryError) return failureMessage(cause.cause, fallback);
  return bounded(cause instanceof Error ? cause.message : fallback);
}

export async function hasActiveAgentTurn(db: DrizzleDB, changeID: string): Promise<boolean> {
  const [work] = await db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, changeID),
        inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
      ),
    );
  return Boolean(work);
}

export async function countFailedCorrections(db: DrizzleDB, changeID: string) {
  const failedVerifications = db
    .select({ count: count() })
    .from(verificationTable)
    .where(
      and(
        eq(verificationTable.changeId, changeID),
        eq(verificationTable.state, "failed"),
        query`(${verificationTable.meta}->>'repairPromptedAt') IS NOT NULL`,
      ),
    );
  const failedReviews = db
    .select({ count: count() })
    .from(candidateReview)
    .where(
      and(
        eq(candidateReview.changeId, changeID),
        eq(candidateReview.state, "changes-requested"),
        isNotNull(candidateReview.repairPromptedAt),
      ),
    );
  const [row] = await db
    .select({
      count: query<number>`((${failedVerifications}) + (${failedReviews}))::integer`,
    })
    .from(changeTable)
    .where(eq(changeTable.id, changeID));
  return Number(row?.count ?? 0);
}

export async function readDeliveryChange(db: DrizzleDB, changeID: string) {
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
      trashed: isNotNull(ticket.trashedAt),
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

export type DeliveryChangeRow = NonNullable<Awaited<ReturnType<typeof readDeliveryChange>>>;

export async function isChangeBlockedForDelivery(
  db: DrizzleDB,
  changeID: string,
  options: { commitSHA?: string; includeSlotState?: boolean } = {},
): Promise<boolean> {
  const [row] = await db
    .select({
      state: changeTable.state,
      headSha: changeTable.headSha,
      deliveryWaitingSha: query<string | null>`${changeTable.meta}->>'deliveryWaitingSha'`,
      sessionState: changeTable.sessionState,
      sessionStopPending: changeTable.sessionStopPending,
      trashedAt: ticket.trashedAt,
      hasReviewAuthority: query<boolean>`(${agentTurn.authority}->'review') IS NOT NULL`,
      workspaceSubmitted: query<boolean>`(
        ${changeTable.meta}->>'commitSource' = 'workspace'
        AND ${changeTable.meta}->'submission'->>'state' = 'succeeded'
        AND ${changeTable.meta}->'submission'->>'commitSha' = ${changeTable.headSha}
      )`,
    })
    .from(changeTable)
    .innerJoin(ticket, eq(ticket.id, changeTable.ticketId))
    .leftJoin(agentTurn, eq(agentTurn.id, changeTable.sessionActiveTurnId))
    .where(eq(changeTable.id, changeID));
  if (!row) return false;
  if (
    options.includeSlotState &&
    (["cancelled", "cancelling", "failed", "delivered"].includes(row.state) ||
      row.trashedAt !== null ||
      (row.headSha !== null && row.deliveryWaitingSha === row.headSha))
  ) {
    return true;
  }
  const sessionBlocked =
    (row.sessionStopPending && (options.includeSlotState || row.sessionState !== null)) ||
    (row.sessionState !== null &&
      ((["failed", "stopped", "waiting"].includes(row.sessionState) &&
        (options.includeSlotState || !row.workspaceSubmitted)) ||
        (["starting", "working"].includes(row.sessionState) && !row.hasReviewAuthority)));
  if (sessionBlocked) return true;
  if (options.includeSlotState) return hasOpenReviewThread(db, changeID);
  if (row.sessionState === null || !options.commitSHA) return false;
  const reviewer = alias(agentTurn, "reviewer");
  const [latestReview] = await db
    .select({
      state: candidateReview.state,
      turnState: reviewer.state,
    })
    .from(candidateReview)
    .innerJoin(verificationTable, eq(verificationTable.id, candidateReview.verificationId))
    .leftJoin(reviewer, eq(reviewer.id, candidateReview.turnId))
    .where(
      and(
        eq(candidateReview.changeId, changeID),
        eq(verificationTable.commitSha, options.commitSHA),
      ),
    )
    .orderBy(desc(candidateReview.ordinal))
    .limit(1);
  return Boolean(
    latestReview &&
      (latestReview.state === "incomplete" ||
        ["failed", "stopped", "uncertain"].includes(latestReview.turnState ?? "")),
  );
}

export async function hasOpenReviewThread(db: DrizzleDB, changeID: string) {
  const [feedback] = await db
    .select({
      open: exists(
        db
          .select({ id: reviewFeedback.id })
          .from(reviewFeedback)
          .where(
            and(
              eq(reviewFeedback.changeId, changeID),
              eq(reviewFeedback.kind, "thread"),
              ne(reviewFeedback.state, "resolved"),
            ),
          ),
      ),
    })
    .from(changeTable)
    .where(eq(changeTable.id, changeID));
  return Boolean(feedback?.open);
}

export async function listReconcilableChanges(db: DrizzleDB) {
  const promotion = currentPromotionSubquery(db);
  const activeVerificationCleanupExists = exists(
    db
      .select({ id: verificationTable.id })
      .from(verificationTable)
      .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, verificationTable.runtimeAttemptId))
      .where(
        and(
          eq(verificationTable.changeId, changeTable.id),
          or(
            query`(${verificationTable.meta}->>'runnerId') IS NOT NULL`,
            notInArray(runtimeAttempt.state, ["stopped", "failed"]),
          ),
        ),
      ),
  );
  const holdsDeliverySlotExists = exists(
    db
      .select({ id: project.id })
      .from(project)
      .where(
        and(
          eq(project.id, changeTable.projectId),
          eq(project.deliveryQueueChangeId, changeTable.id),
        ),
      ),
  );
  return db
    .selectDistinct({
      id: changeTable.id,
      projectID: changeTable.projectId,
      createdAt: query<string>`${changeTable.createdAt}`,
    })
    .from(changeTable)
    .innerJoin(ticket, eq(ticket.id, changeTable.ticketId))
    .leftJoin(promotion, eq(promotion.changeId, changeTable.id))
    .where(
      or(
        holdsDeliverySlotExists,
        activeVerificationCleanupExists,
        and(
          isNotNull(changeTable.headSha),
          ne(changeTable.state, "failed"),
          ne(changeTable.state, "cancelled"),
          isNull(ticket.trashedAt),
          or(
            ne(changeTable.state, "active"),
            query`COALESCE(${changeTable.meta}->>'deliveryWaitingSha', '') <> ${changeTable.headSha}`,
          ),
          or(
            ne(changeTable.state, "delivered"),
            and(
              isNotNull(promotion.id),
              ne(promotion.state, "failed"),
              or(isNull(promotion.completedAt), isNotNull(promotion.lastError)),
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(changeTable.createdAt), asc(changeTable.id));
}

type VerificationDiagnosisMeta = {
  kind?: string;
  runtimeAttemptId?: string;
  jobs?: unknown[];
} | null;

async function loadDeliveryViewRow(db: DrizzleDB, changeID: string) {
  const latestTurn = db
    .select({ id: agentTurn.id, input: agentTurn.input, state: agentTurn.state })
    .from(agentTurn)
    .where(eq(agentTurn.changeId, changeTable.id))
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(1)
    .as("latest_turn");
  const verified = db
    .select({
      id: verificationTable.id,
      commitSha: verificationTable.commitSha,
      state: verificationTable.state,
      summary: verificationTable.summary,
      actionRunId: verificationTable.actionRunId,
      actionRunUrl: verificationTable.actionRunUrl,
      completedAt: verificationTable.completedAt,
      runtimeAttemptId: verificationTable.runtimeAttemptId,
      createdBy: verificationTable.createdBy,
      meta: verificationTable.meta,
    })
    .from(verificationTable)
    .where(
      and(
        eq(verificationTable.changeId, changeTable.id),
        eq(verificationTable.commitSha, changeTable.headSha),
      ),
    )
    .orderBy(desc(verificationTable.createdAt))
    .limit(1)
    .as("verification");
  const latestReview = db
    .select({
      id: candidateReview.id,
      state: candidateReview.state,
      turnId: candidateReview.turnId,
      result: candidateReview.result,
    })
    .from(candidateReview)
    .where(eq(candidateReview.verificationId, verified.id))
    .orderBy(desc(candidateReview.ordinal))
    .limit(1)
    .as("review");
  const verificationRuntime = alias(runtimeAttempt, "verification_runtime");
  const reviewTurn = alias(agentTurn, "review_turn");
  const promotion = currentPromotionSubquery(db);
  const replacement = alias(runtimeAttempt, "replacement");

  const [row] = await db
    .select({
      projectId: changeTable.projectId,
      changeState: changeTable.state,
      cancelRequestedAt: changeTable.cancelRequestedAt,
      sessionState: changeTable.sessionState,
      sessionStopPending: changeTable.sessionStopPending,
      changeMeta: changeTable.meta,
      ticketId: ticket.id,
      ticketState: ticket.state,
      ticketTrashedAt: ticket.trashedAt,
      latestTurnId: latestTurn.id,
      latestTurnInput: latestTurn.input,
      latestTurnState: latestTurn.state,
      verificationId: verified.id,
      verificationCommitSha: verified.commitSha,
      verificationState: verified.state,
      verificationSummary: verified.summary,
      verificationActionRunId: verified.actionRunId,
      actionRunUrl: verified.actionRunUrl,
      verificationCompletedAt: verified.completedAt,
      verificationCreatedBy: verified.createdBy,
      verificationMeta: verified.meta,
      vrId: verificationRuntime.id,
      vrVerificationId: verificationRuntime.verificationId,
      vrState: verificationRuntime.state,
      vrFailure: verificationRuntime.failure,
      vrReadyAt: verificationRuntime.readyAt,
      vrMeta: verificationRuntime.meta,
      reviewId: latestReview.id,
      reviewState: latestReview.state,
      reviewTurnId: latestReview.turnId,
      reviewResult: latestReview.result,
      reviewTurnState: reviewTurn.state,
      reviewTurnOutcomeSummary: reviewTurn.outcomeSummary,
      openReviewThreads: query<number>`(
        SELECT count(*)::int FROM kabiro.review_feedback
        WHERE change_id = ${changeTable.id} AND kind = 'thread' AND state <> 'resolved'
      )`,
      approvedAt: latestDeliveryApprovalAt(changeTable, verified.id, verified.commitSha),
      promotionId: promotion.id,
      promotionState: promotion.state,
      promotionLastError: promotion.lastError,
      promotionCompletedAt: promotion.completedAt,
      replacementRuntimeAttemptId: promotion.replacementRuntimeAttemptId,
      replacementRuntimeState: replacement.state,
      replacementFailure: replacement.failure,
    })
    .from(changeTable)
    .leftJoin(ticket, eq(ticket.id, changeTable.ticketId))
    .leftJoinLateral(latestTurn, query`true`)
    .leftJoinLateral(verified, query`true`)
    .leftJoin(verificationRuntime, eq(verificationRuntime.id, verified.runtimeAttemptId))
    .leftJoinLateral(latestReview, query`true`)
    .leftJoin(reviewTurn, eq(reviewTurn.id, latestReview.turnId))
    .leftJoin(promotion, eq(promotion.changeId, changeTable.id))
    .leftJoin(replacement, eq(replacement.id, promotion.replacementRuntimeAttemptId))
    .where(eq(changeTable.id, changeID));
  return row;
}

type DeliveryViewQueryRow = NonNullable<Awaited<ReturnType<typeof loadDeliveryViewRow>>>;

function evaluateDeliveryCandidates(
  row: DeliveryViewQueryRow,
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

function projectVerificationFields(
  row: DeliveryViewQueryRow,
  diagnosis: VerificationDiagnosisMeta,
) {
  const failedRuntime =
    row.vrId !== null &&
    row.verificationState !== null &&
    ["pending", "runner-starting", "running"].includes(row.verificationState) &&
    (row.vrState === "failed" || (row.vrState === "stopped" && row.vrFailure !== null));
  const preparing =
    (row.verificationState === "pending" || row.verificationState === "runner-starting") &&
    (row.vrState === "create-intended" || row.vrState === "starting");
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
  };
}

function projectReviewFields(row: DeliveryViewQueryRow) {
  const reviewResult = (row.reviewResult ?? null) as {
    summary?: string | null;
    ui?: string | null;
    criteria?: unknown;
    findings?: unknown;
  } | null;
  const reviewStateInterrupted =
    (row.reviewState === "pending" || row.reviewState === "running") &&
    row.reviewTurnState !== null &&
    ["failed", "stopped", "uncertain"].includes(row.reviewTurnState);
  return {
    reviewId: row.reviewId,
    reviewState: reviewStateInterrupted ? row.reviewTurnState : row.reviewState,
    reviewCurrent: Boolean(row.reviewTurnId && row.reviewTurnId === row.latestTurnId),
    reviewSummary: reviewResult?.summary ?? row.reviewTurnOutcomeSummary ?? null,
    reviewUi: reviewResult?.ui ?? null,
    reviewCriteria: reviewResult?.criteria ?? null,
    reviewFindings: reviewResult?.findings ?? null,
  };
}

function projectPromotionAndMergeFields(row: DeliveryViewQueryRow, meta: Record<string, unknown>) {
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
  const cleanupPending =
    row.promotionState === "succeeded" &&
    row.promotionCompletedAt === null &&
    row.promotionLastError === null;
  return {
    pullRequestNumber: pr?.number ?? null,
    pullRequestUrl: pr?.url ?? null,
    pullRequestState: pr?.state ?? null,
    mergeState: mergeMatches ? (merge?.state ?? null) : null,
    mergedCommitSha: mergeMatches ? (merge?.mergeSha ?? null) : null,
    promotionId: row.promotionId,
    promotionState: row.promotionState,
    cleanupError: cleanupPending ? "Delivery cleanup pending" : row.promotionLastError,
    cleanupPending,
    replacementRuntimeAttemptId: row.replacementRuntimeAttemptId,
    replacementRuntimeState: row.replacementRuntimeState,
    promotionFailure: row.replacementFailure ? row.replacementFailure.slice(0, 2_000) : null,
  };
}

export async function getDeliveryView(database: Database, changeID: string) {
  const db = drizzleTransaction(database.client);
  const row = await loadDeliveryViewRow(db, changeID);
  if (!row) return null;

  const meta = (row.changeMeta ?? {}) as Record<string, unknown>;
  const vMeta = (row.verificationMeta ?? null) as Record<string, unknown> | null;
  const diagnosis = (vMeta?.["diagnosis"] ?? null) as VerificationDiagnosisMeta;
  const vrMeta = (row.vrMeta ?? null) as Record<string, unknown> | null;
  const { checksStopCandidate, checksRetryCandidate, computeWaitCandidate } =
    evaluateDeliveryCandidates(row, vMeta, diagnosis, vrMeta);

  const [submitted, verificationComputeWait] = await Promise.all([
    checksStopCandidate || checksRetryCandidate
      ? database.client<Array<{ submitted: boolean }>>`
          SELECT (${submittedCandidate(database.client)}) AS submitted
          FROM kabiro.change change WHERE change.id = ${changeID}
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
    ...projectVerificationFields(row, diagnosis),
    verificationComputeWait,
    correctionState:
      (row.latestTurnInput as { kind?: string } | null)?.kind === "change-repair"
        ? row.latestTurnState
        : null,
    actionRunUrl: row.actionRunUrl,
    ...projectReviewFields(row),
    openReviewThreads: row.openReviewThreads,
    approvedAt: row.approvedAt,
    ...projectPromotionAndMergeFields(row, meta),
  };
}
