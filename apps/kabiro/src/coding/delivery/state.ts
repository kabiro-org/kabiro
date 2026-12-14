import { and, DrizzleQueryError, desc, eq, inArray, ne, sql as query } from "drizzle-orm";
import type { createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  candidateReview,
  change as changeTable,
  project,
  reviewFeedback,
  runtimeAttempt,
  type StagingPromotionRecord,
  ticket,
  ticketRevision,
  verification as verificationTable,
} from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { submittedCandidate } from "../../agents/agent/api";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttemptView } from "../runtime/types";
import type { createChangeIntegration, createDeliveryCoordination } from "./integration";
import type { createDeliveryVerification } from "./verification";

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
  const [work] = await db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, changeID),
        inArray(agentTurn.state, ["pending", "dispatching", "running"]),
      ),
    )
    .limit(1);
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

export type DeliveryState = DeliveryChangeRow & {
  sessionState: string | null;
  sessionStopPending: boolean;
  hasReviewAuthority: boolean;
  workspaceSubmitted: boolean;
  hasActiveTurn: boolean;
  openReviewThreads: number;
  approvedRequirementRevisionID: string;
  ticketApprovedRequirementRevisionID: string | null;
  latestRequirementRevisionID: string | null;
  mergeState: string | null;
  promotion: StagingPromotionRecord | null;
  verification: {
    id: string;
    commitSHA: string;
    state: string;
    runnerID: string | null;
    repairPromptedAt: string | null;
    runtimeState: string | null;
  } | null;
  latestReview: {
    id: string;
    state: string;
    baseSHA: string;
    turnState: string | null;
    repairPromptedAt: Date | null;
    hasBlockingFindings: boolean;
  } | null;
};

export async function loadDeliveryState(
  db: DrizzleDB,
  changeID: string,
): Promise<DeliveryState | null> {
  const [base] = await db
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
      sessionState: changeTable.sessionState,
      sessionStopPending: changeTable.sessionStopPending,
      sessionActiveTurnId: changeTable.sessionActiveTurnId,
      approvedRequirementRevisionID: changeTable.approvedRequirementRevisionId,
      ticketApprovedRequirementRevisionID: ticket.approvedRequirementRevisionId,
      meta: changeTable.meta,
      promotion: changeTable.stagingPromotion,
    })
    .from(changeTable)
    .innerJoin(ticket, eq(ticket.id, changeTable.ticketId))
    .innerJoin(project, eq(project.id, changeTable.projectId))
    .where(eq(changeTable.id, changeID))
    .limit(1);
  if (!base) return null;

  const meta = (base.meta ?? {}) as Record<string, unknown>;
  const submission = meta["submission"] as
    | { state?: string; commitSha?: string }
    | null
    | undefined;
  const merge = meta["merge"] as { state?: string } | null | undefined;

  const [sessionTurn, activeTurn, openThreads, latestReq, latestVer] = await Promise.all([
    base.sessionActiveTurnId
      ? db
          .select({ authority: agentTurn.authority })
          .from(agentTurn)
          .where(eq(agentTurn.id, base.sessionActiveTurnId))
          .limit(1)
      : Promise.resolve([]),
    db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.changeId, changeID),
          inArray(agentTurn.state, ["pending", "dispatching", "running"]),
        ),
      )
      .limit(1),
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
    db
      .select({ id: ticketRevision.id })
      .from(ticketRevision)
      .where(
        and(eq(ticketRevision.ticketId, base.ticketID), eq(ticketRevision.kind, "requirement")),
      )
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1),
    base.commitSHA
      ? db
          .select({
            id: verificationTable.id,
            commitSHA: verificationTable.commitSha,
            state: verificationTable.state,
            meta: verificationTable.meta,
            runtimeState: runtimeAttempt.state,
          })
          .from(verificationTable)
          .leftJoin(runtimeAttempt, eq(runtimeAttempt.id, verificationTable.runtimeAttemptId))
          .where(
            and(
              eq(verificationTable.changeId, changeID),
              eq(verificationTable.commitSha, base.commitSHA),
            ),
          )
          .orderBy(desc(verificationTable.createdAt))
          .limit(1)
      : Promise.resolve([]),
  ]);

  const v = latestVer[0] ?? null;
  const latestRev = v
    ? ((
        await db
          .select({
            id: candidateReview.id,
            state: candidateReview.state,
            baseSHA: candidateReview.baseSha,
            repairPromptedAt: candidateReview.repairPromptedAt,
            result: candidateReview.result,
            turnState: agentTurn.state,
          })
          .from(candidateReview)
          .leftJoin(agentTurn, eq(agentTurn.id, candidateReview.turnId))
          .where(eq(candidateReview.verificationId, v.id))
          .orderBy(desc(candidateReview.ordinal))
          .limit(1)
      )[0] ?? null)
    : null;

  const vMeta = (v?.meta ?? {}) as Record<string, unknown>;
  const findings = (latestRev?.result as { findings?: Array<{ severity?: string }> } | null)
    ?.findings;

  return {
    id: base.id,
    projectID: base.projectID,
    ticketID: base.ticketID,
    title: base.title,
    description: base.description,
    branchName: base.branchName,
    baseSHA: base.baseSHA,
    state: base.state,
    trashed: base.trashed,
    userID: base.userID,
    repositoryURL: base.repositoryURL,
    defaultBranch: base.defaultBranch,
    commitSHA: base.commitSHA,
    runtimeAttemptID: base.runtimeAttemptID,
    deliveryWaitingSHA:
      typeof meta["deliveryWaitingSha"] === "string" ? meta["deliveryWaitingSha"] : null,
    sessionState: base.sessionState,
    sessionStopPending: base.sessionStopPending,
    hasReviewAuthority: Boolean(
      (sessionTurn[0]?.authority as Record<string, unknown> | null)?.["review"],
    ),
    workspaceSubmitted:
      meta["commitSource"] === "workspace" &&
      submission?.state === "succeeded" &&
      submission.commitSha === base.commitSHA,
    hasActiveTurn: activeTurn.length > 0,
    openReviewThreads: openThreads.length,
    approvedRequirementRevisionID: base.approvedRequirementRevisionID,
    ticketApprovedRequirementRevisionID: base.ticketApprovedRequirementRevisionID,
    latestRequirementRevisionID: latestReq[0]?.id ?? null,
    mergeState: merge?.state ?? null,
    promotion: base.promotion,
    verification: v
      ? {
          id: v.id,
          commitSHA: v.commitSHA,
          state: v.state,
          runnerID: vMeta["runnerId"] != null ? String(vMeta["runnerId"]) : null,
          repairPromptedAt:
            typeof vMeta["repairPromptedAt"] === "string" ? vMeta["repairPromptedAt"] : null,
          runtimeState: v.runtimeState,
        }
      : null,
    latestReview: latestRev
      ? {
          id: latestRev.id,
          state: latestRev.state,
          baseSHA: latestRev.baseSHA,
          turnState: latestRev.turnState,
          repairPromptedAt: latestRev.repairPromptedAt,
          hasBlockingFindings: Boolean(findings?.some((f) => f.severity === "blocking")),
        }
      : null,
  };
}

export function isBlockedForDelivery(
  state: DeliveryState,
  options: { includeSlotState?: boolean } = {},
): boolean {
  if (
    options.includeSlotState &&
    (["cancelled", "cancelling", "failed", "delivered"].includes(state.state) ||
      state.trashed ||
      (state.commitSHA !== null && state.deliveryWaitingSHA === state.commitSHA))
  )
    return true;
  const sessionBlocked =
    (state.sessionStopPending && (options.includeSlotState || state.sessionState !== null)) ||
    (state.sessionState !== null &&
      ((["failed", "stopped", "waiting"].includes(state.sessionState) &&
        (options.includeSlotState || !state.workspaceSubmitted)) ||
        (["starting", "working"].includes(state.sessionState) && !state.hasReviewAuthority)));
  if (sessionBlocked) return true;
  if (options.includeSlotState) return state.openReviewThreads > 0;
  if (state.sessionState === null || !state.commitSHA) return false;
  return Boolean(
    state.latestReview &&
      (state.latestReview.state === "incomplete" ||
        ["failed", "stopped"].includes(state.latestReview.turnState ?? "")),
  );
}

function hasTerminalCandidateReview(state: DeliveryState): boolean {
  if (!state.commitSHA) return true;
  const v = state.verification;
  if (!v || v.runnerID !== null || (v.runtimeState !== null && v.runtimeState !== "stopped"))
    return false;
  if (v.state === "cancelled") return true;
  if (v.state === "failed") return v.repairPromptedAt !== null;
  const r = state.latestReview;
  return (
    v.state === "succeeded" &&
    (r?.state === "passed" ||
      r?.state === "incomplete" ||
      (r?.state === "changes-requested" && r.repairPromptedAt !== null))
  );
}

export type NextDeliveryAction =
  | { kind: "cancel" }
  | { kind: "noop" }
  | { kind: "reconcile-delivered" }
  | { kind: "release-waiting" }
  | { kind: "review-with-open-threads"; terminal: boolean }
  | { kind: "reconcile-merge" }
  | { kind: "verify-and-review" };

export function nextDeliveryAction(state: DeliveryState): NextDeliveryAction {
  if (state.trashed || ["cancelling", "cancelled"].includes(state.state)) return { kind: "cancel" };
  if (!state.commitSHA || state.state === "failed") return { kind: "noop" };
  if (state.state === "delivered") return { kind: "reconcile-delivered" };
  if (
    (state.state === "active" && state.deliveryWaitingSHA === state.commitSHA) ||
    (state.state !== "delivering" && isBlockedForDelivery(state))
  )
    return { kind: "release-waiting" };
  if (state.state !== "delivering" && state.openReviewThreads > 0)
    return { kind: "review-with-open-threads", terminal: hasTerminalCandidateReview(state) };
  if (state.mergeState !== null && state.mergeState !== "failed")
    return { kind: "reconcile-merge" };
  return { kind: "verify-and-review" };
}

export class IneligibleCommitError extends Error {}

export function assertReadyForDelivery(
  state: DeliveryState | null,
  params: { commitSHA: string; baseSHA: string },
): { id: string; commitSHA: string; reviewID: string } {
  const v = state?.verification;
  const r = state?.latestReview;
  const reviewPasses =
    r &&
    r.baseSHA === params.baseSHA &&
    r.turnState === "completed" &&
    (r.state === "passed" || (r.state === "incomplete" && !r.hasBlockingFindings));
  if (!state || !v || v.commitSHA !== params.commitSHA || v.state !== "succeeded" || !reviewPasses)
    throw new IneligibleCommitError();
  const scopeMatches =
    !state.trashed &&
    state.ticketApprovedRequirementRevisionID === state.approvedRequirementRevisionID;
  if (
    scopeMatches &&
    state.ticketApprovedRequirementRevisionID !== state.latestRequirementRevisionID
  )
    throw new CommandError(
      "conflict",
      "Requirements changed. Verify and review the current approved scope before Delivery.",
    );
  if (state.openReviewThreads > 0)
    throw new CommandError("conflict", "Resolve the open review Threads before Delivery.");
  if (
    !scopeMatches ||
    state.state !== "active" ||
    state.hasActiveTurn ||
    (state.sessionState !== null && state.sessionState !== "committed") ||
    state.commitSHA !== v.commitSHA
  )
    throw new CommandError(
      "conflict",
      "Wait for the current implementation to finish before delivery.",
    );
  return { id: v.id, commitSHA: v.commitSHA, reviewID: r.id };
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

type DiagnosisMeta = { kind?: string; runtimeAttemptId?: string; jobs?: unknown[] } | null;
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
  submitted: boolean;
};

function resolveDeliveryCheckFlags(row: DeliveryViewRow, diagnosis: DiagnosisMeta) {
  const active =
    row.changeState === "active" &&
    row.cancelRequestedAt === null &&
    row.ticketId !== null &&
    row.ticketTrashedAt === null;
  const committed = row.sessionState === "committed" && !row.sessionStopPending;
  const checksStop =
    active &&
    row.submitted &&
    row.sessionState === "stopped" &&
    !row.sessionStopPending &&
    row.verificationState !== null &&
    row.verificationState !== "cancelled";
  const checksRetry =
    active &&
    row.submitted &&
    row.verificationState === "failed" &&
    (row.sessionState === null || committed) &&
    row.verificationMeta?.["runnerId"] == null &&
    row.verificationActionRunId !== null &&
    row.verificationCompletedAt !== null &&
    row.verificationMeta?.["repairPromptedAt"] == null &&
    row.vrState === "stopped" &&
    row.vrVerificationId === row.verificationId &&
    diagnosis?.kind === "execution-failed" &&
    diagnosis.runtimeAttemptId === row.vrId &&
    Array.isArray(diagnosis.jobs) &&
    diagnosis.jobs.length === 0 &&
    row.openReviewThreads === 0;
  const computeWait =
    active &&
    committed &&
    row.ticketState !== "cancelled" &&
    row.verificationCreatedBy !== null &&
    row.vrMeta?.["computeWaitReason"] === "compute-capacity" &&
    row.vrVerificationId === row.verificationId &&
    row.vrState === "starting" &&
    !row.vrFailure &&
    row.vrReadyAt === null &&
    (row.verificationState === "pending" || row.verificationState === "runner-starting");
  return { checksStop, checksRetry, computeWait };
}

function buildVerificationView(row: DeliveryViewRow, diagnosis: DiagnosisMeta) {
  const vState = row.verificationState ?? "";
  const vrState = row.vrState ?? "";
  const failedRuntime =
    row.vrId !== null &&
    ["pending", "runner-starting", "running"].includes(vState) &&
    (vrState === "failed" || (vrState === "stopped" && row.vrFailure !== null));
  return {
    verificationState: failedRuntime ? "failed" : row.verificationState,
    verificationSummary: failedRuntime
      ? (row.vrFailure?.slice(0, 1_000) ?? "Verification compute failed before checks completed.")
      : row.verificationSummary,
    verificationPreparationFailure:
      ["pending", "runner-starting"].includes(vState) && vrState === "starting" && row.vrFailure
        ? row.vrFailure.slice(0, 1_000)
        : null,
    verificationFailureKind: failedRuntime
      ? "execution-failed"
      : vState === "failed"
        ? (diagnosis?.kind ?? null)
        : null,
  };
}

function buildReviewView(row: DeliveryViewRow) {
  const reviewInterrupted =
    ["pending", "running"].includes(row.reviewState ?? "") &&
    ["failed", "stopped"].includes(row.reviewTurnState ?? "");
  return {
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

function buildPromotionView(row: DeliveryViewRow, meta: Record<string, unknown>) {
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
  const promo = row.promotion;
  const cleanupPending =
    promo?.state === "succeeded" && !promo.completedAt && promo.lastError === null;
  return {
    pullRequestNumber: pr?.number ?? null,
    pullRequestUrl: pr?.url ?? null,
    pullRequestState: pr?.state ?? null,
    mergeState: mergeMatches ? (merge?.state ?? null) : null,
    mergedCommitSha: mergeMatches ? (merge?.mergeSha ?? null) : null,
    promotionId: promo?.id ?? null,
    promotionState: promo?.state ?? null,
    cleanupError: cleanupPending ? "Delivery cleanup pending" : (promo?.lastError ?? null),
    cleanupPending,
    replacementRuntimeAttemptId: promo?.replacementRuntimeAttemptId ?? null,
    replacementRuntimeState: row.replacementRuntimeState,
    promotionFailure: row.replacementFailure ? row.replacementFailure.slice(0, 2_000) : null,
  };
}

export async function getDeliveryView(database: Database, changeID: string) {
  const [row] = await database.client<DeliveryViewRow[]>`
    SELECT change.project_id AS "projectId", change.state AS "changeState", change.cancel_requested_at AS "cancelRequestedAt",
      change.session_state AS "sessionState", change.session_stop_pending AS "sessionStopPending", change.meta AS "changeMeta",
      (${submittedCandidate(database.client)}) AS submitted,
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
      (SELECT count(*)::int FROM kabiro.review_feedback WHERE change_id=change.id AND kind='thread' AND state<>'resolved') AS "openReviewThreads",
      CASE WHEN change.delivery_approval->>'verificationId'=v.id::text AND (
        CASE WHEN change.meta->'merge'->>'commitSha'=v.commit_sha THEN change.meta->'merge'->>'approvalId' END IS NULL
        OR change.delivery_approval->>'id'=change.meta->'merge'->>'approvalId'
      ) THEN (change.delivery_approval->>'approvedAt')::timestamptz ELSE NULL END AS "approvedAt",
      change.staging_promotion AS promotion, rep.state AS "replacementRuntimeState", rep.failure AS "replacementFailure"
    FROM kabiro.change change
    LEFT JOIN kabiro.ticket t ON t.id=change.ticket_id
    LEFT JOIN LATERAL (SELECT id, input, state FROM kabiro.agent_turn WHERE change_id=change.id ORDER BY created_at DESC, id DESC LIMIT 1) lt ON true
    LEFT JOIN LATERAL (SELECT id, commit_sha, state, summary, action_run_id, action_run_url, completed_at, runtime_attempt_id, created_by, meta
      FROM kabiro.verification WHERE change_id=change.id AND commit_sha=change.head_sha ORDER BY created_at DESC LIMIT 1) v ON true
    LEFT JOIN kabiro.runtime_attempt vr ON vr.id=v.runtime_attempt_id
    LEFT JOIN LATERAL (SELECT id, state, turn_id, result FROM kabiro.candidate_review WHERE verification_id=v.id ORDER BY ordinal DESC LIMIT 1) r ON true
    LEFT JOIN kabiro.agent_turn rt ON rt.id=r.turn_id
    LEFT JOIN kabiro.runtime_attempt rep ON rep.id=(change.staging_promotion->>'replacementRuntimeAttemptId')::uuid
    WHERE change.id=${changeID}`;
  if (!row) return null;

  const meta = row.changeMeta ?? {};
  const diagnosis = (row.verificationMeta?.["diagnosis"] ?? null) as DiagnosisMeta;
  const { checksStop, checksRetry, computeWait } = resolveDeliveryCheckFlags(row, diagnosis);
  const verificationComputeWait =
    computeWait && row.verificationCreatedBy
      ? await projectAccessIn(database.client, row.verificationCreatedBy, row.projectId)
          .then(() => true)
          .catch(() => false)
      : false;

  return {
    verificationId: row.verificationId,
    checksStopId: checksStop ? ((meta["sessionStopId"] as string | null) ?? null) : null,
    checksRetryAttemptId: checksRetry ? row.vrId : null,
    verificationCommitSha: row.verificationCommitSha,
    verificationComputeWait,
    actionRunUrl: row.actionRunUrl,
    openReviewThreads: row.openReviewThreads,
    approvedAt: row.approvedAt,
    ...buildVerificationView(row, diagnosis),
    ...buildReviewView(row),
    ...buildPromotionView(row, meta),
  };
}
