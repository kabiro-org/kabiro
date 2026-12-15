import { DrizzleQueryError, sql as query } from "drizzle-orm";
import type { createDatabase, DatabaseTransaction, drizzleTransaction } from "#db/client";
import type { DeliveryApprovalRecord, StagingPromotionRecord } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { submittedCandidate } from "../../agents/agent/api";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttemptView } from "../runtime/types";
import type { createChangeIntegration, createDeliveryCoordination } from "./integration";
import type { createDeliveryVerification } from "./verification";

export type Database = ReturnType<typeof createDatabase>;
export type DrizzleDB = ReturnType<typeof drizzleTransaction>;
export type SqlExecutor = Database["client"] | DatabaseTransaction;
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

export const hasActiveAgentTurn = (db: DrizzleDB, changeID: string) =>
  db
    .execute<{ id: string }>(
      query`SELECT id FROM kabiro.agent_turn WHERE change_id=${changeID} AND state IN ('pending','dispatching','running') LIMIT 1`,
    )
    .then((rows) => rows.length > 0);

export async function countFailedCorrections(db: DrizzleDB, changeID: string) {
  const [row] = await db.execute<{ count: number }>(query`
    SELECT ((SELECT count(*) FROM kabiro.verification WHERE change_id=${changeID} AND state='failed' AND (meta->>'repairPromptedAt') IS NOT NULL)
      + (SELECT count(*) FROM kabiro.candidate_review WHERE change_id=${changeID} AND state='changes-requested' AND repair_prompted_at IS NOT NULL))::int AS count`);
  return Number(row?.count ?? 0);
}

type NullableStrings<K extends string> = Record<K, string | null>;
type RawStateRow = Record<
  | "id"
  | "projectID"
  | "ticketID"
  | "title"
  | "description"
  | "branchName"
  | "baseSHA"
  | "state"
  | "userID"
  | "repositoryURL"
  | "defaultBranch"
  | "approvedRequirementRevisionID",
  string
> &
  NullableStrings<
    | "commitSHA"
    | "runtimeAttemptID"
    | "sessionState"
    | "ticketApprovedRequirementRevisionID"
    | "latestRequirementRevisionID"
    | "verId"
    | "verCommitSHA"
    | "verState"
    | "verRuntimeState"
    | "revId"
    | "revState"
    | "revBaseSHA"
    | "revTurnState"
  > &
  Record<"trashed" | "sessionStopPending" | "hasActiveTurn", boolean> &
  Record<"meta" | "sessionTurnAuthority" | "verMeta", Record<string, unknown> | null> & {
    openReviewThreads: number;
    deliveryApproval: DeliveryApprovalRecord | null;
    promotion: StagingPromotionRecord | null;
    revRepairPromptedAt: Date | null;
    revResult: { findings?: Array<{ severity?: string }> } | null;
  };

export type DeliveryState = NonNullable<Awaited<ReturnType<typeof loadDeliveryState>>>;

export async function loadDeliveryState(sql: SqlExecutor, changeID: string) {
  const [r] = await sql<RawStateRow[]>`
    SELECT c.id, c.project_id AS "projectID", c.ticket_id AS "ticketID", t.title, t.description,
      c.branch_name AS "branchName", COALESCE(c.integration_base_sha, c.base_sha) AS "baseSHA",
      c.state, (t.trashed_at IS NOT NULL) AS trashed, c.created_by AS "userID",
      p.repository_url AS "repositoryURL", p.default_branch AS "defaultBranch",
      c.head_sha AS "commitSHA", c.runtime_attempt_id AS "runtimeAttemptID",
      c.session_state AS "sessionState", c.session_stop_pending AS "sessionStopPending",
      c.approved_requirement_revision_id AS "approvedRequirementRevisionID",
      t.approved_requirement_revision_id AS "ticketApprovedRequirementRevisionID",
      c.meta, c.delivery_approval AS "deliveryApproval", c.staging_promotion AS promotion,
      st.authority AS "sessionTurnAuthority",
      EXISTS(SELECT 1 FROM kabiro.agent_turn at WHERE at.change_id=c.id AND at.state IN ('pending','dispatching','running')) AS "hasActiveTurn",
      (SELECT count(*)::int FROM kabiro.review_feedback rf WHERE rf.change_id=c.id AND rf.kind='thread' AND rf.state<>'resolved') AS "openReviewThreads",
      (SELECT tr.id FROM kabiro.ticket_revision tr WHERE tr.ticket_id=c.ticket_id AND tr.kind='requirement' ORDER BY tr.ordinal DESC LIMIT 1) AS "latestRequirementRevisionID",
      v.id AS "verId", v.commit_sha AS "verCommitSHA", v.state AS "verState", v.meta AS "verMeta", va.state AS "verRuntimeState",
      rev.id AS "revId", rev.state AS "revState", rev.base_sha AS "revBaseSHA",
      rt.state AS "revTurnState", rev.repair_prompted_at AS "revRepairPromptedAt", rev.result AS "revResult"
    FROM kabiro.change c
    JOIN kabiro.ticket t ON t.id=c.ticket_id
    JOIN kabiro.project p ON p.id=c.project_id
    LEFT JOIN kabiro.agent_turn st ON st.id=c.session_active_turn_id
    LEFT JOIN LATERAL (SELECT id, commit_sha, state, meta, runtime_attempt_id FROM kabiro.verification
      WHERE change_id=c.id AND commit_sha=c.head_sha ORDER BY created_at DESC LIMIT 1) v ON c.head_sha IS NOT NULL
    LEFT JOIN kabiro.runtime_attempt va ON va.id=v.runtime_attempt_id
    LEFT JOIN LATERAL (SELECT id, state, base_sha, repair_prompted_at, result, turn_id FROM kabiro.candidate_review
      WHERE verification_id=v.id ORDER BY ordinal DESC LIMIT 1) rev ON v.id IS NOT NULL
    LEFT JOIN kabiro.agent_turn rt ON rt.id=rev.turn_id
    WHERE c.id=${changeID} LIMIT 1`;
  if (!r) return null;
  const meta = r.meta ?? {};
  const sub = meta["submission"] as { state?: string; commitSha?: string } | null | undefined;
  const merge = meta["merge"] as { state?: string; approvalId?: string } | null | undefined;
  const vm = r.verMeta ?? {};
  return {
    ...r,
    deliveryWaitingSHA:
      typeof meta["deliveryWaitingSha"] === "string" ? meta["deliveryWaitingSha"] : null,
    hasReviewAuthority: Boolean(r.sessionTurnAuthority?.["review"]),
    workspaceSubmitted:
      meta["commitSource"] === "workspace" &&
      sub?.state === "succeeded" &&
      sub.commitSha === r.commitSHA,
    mergeState: merge?.state ?? null,
    mergeApprovalID: merge?.approvalId ?? null,
    verification:
      r.verId && r.verCommitSHA && r.verState
        ? {
            id: r.verId,
            commitSHA: r.verCommitSHA,
            state: r.verState,
            runnerID: vm["runnerId"] != null ? String(vm["runnerId"]) : null,
            repairPromptedAt:
              typeof vm["repairPromptedAt"] === "string" ? vm["repairPromptedAt"] : null,
            runtimeState: r.verRuntimeState,
          }
        : null,
    latestReview:
      r.revId && r.revState && r.revBaseSHA
        ? {
            id: r.revId,
            state: r.revState,
            baseSHA: r.revBaseSHA,
            turnState: r.revTurnState,
            repairPromptedAt: r.revRepairPromptedAt,
            hasBlockingFindings: Boolean(
              r.revResult?.findings?.some((f) => f.severity === "blocking"),
            ),
          }
        : null,
  };
}

export function isBlockedForDelivery(
  s: DeliveryState,
  { includeSlotState: slot }: { includeSlotState?: boolean } = {},
): boolean {
  if (
    slot &&
    (["cancelled", "cancelling", "failed", "delivered"].includes(s.state) ||
      s.trashed ||
      (s.commitSHA !== null && s.deliveryWaitingSHA === s.commitSHA))
  )
    return true;
  if (
    (s.sessionStopPending && (slot || s.sessionState !== null)) ||
    (s.sessionState !== null &&
      ((["failed", "stopped", "waiting"].includes(s.sessionState) &&
        (slot || !s.workspaceSubmitted)) ||
        (["starting", "working"].includes(s.sessionState) && !s.hasReviewAuthority)))
  )
    return true;
  if (slot) return s.openReviewThreads > 0;
  if (s.sessionState === null || !s.commitSHA) return false;
  return Boolean(
    s.latestReview &&
      (s.latestReview.state === "incomplete" ||
        ["failed", "stopped"].includes(s.latestReview.turnState ?? "")),
  );
}

function hasTerminalReview(s: DeliveryState): boolean {
  if (!s.commitSHA) return true;
  const v = s.verification;
  if (!v || v.runnerID !== null || (v.runtimeState !== null && v.runtimeState !== "stopped"))
    return false;
  if (v.state === "cancelled") return true;
  if (v.state === "failed") return v.repairPromptedAt !== null;
  const r = s.latestReview;
  return (
    v.state === "succeeded" &&
    (r?.state === "passed" ||
      r?.state === "incomplete" ||
      (r?.state === "changes-requested" && r.repairPromptedAt !== null))
  );
}

export type NextDeliveryAction =
  | {
      kind:
        | "cancel"
        | "noop"
        | "reconcile-delivered"
        | "release-waiting"
        | "reconcile-merge"
        | "verify-and-review";
    }
  | { kind: "review-with-open-threads"; terminal: boolean };

export function nextDeliveryAction(s: DeliveryState): NextDeliveryAction {
  if (s.trashed || ["cancelling", "cancelled"].includes(s.state)) return { kind: "cancel" };
  if (!s.commitSHA || s.state === "failed") return { kind: "noop" };
  if (s.state === "delivered") return { kind: "reconcile-delivered" };
  if (
    (s.state === "active" && s.deliveryWaitingSHA === s.commitSHA) ||
    (s.state !== "delivering" && isBlockedForDelivery(s))
  )
    return { kind: "release-waiting" };
  if (s.state !== "delivering" && s.openReviewThreads > 0)
    return { kind: "review-with-open-threads", terminal: hasTerminalReview(s) };
  return {
    kind:
      s.mergeState !== null && s.mergeState !== "failed" ? "reconcile-merge" : "verify-and-review",
  };
}

export class IneligibleCommitError extends Error {}

export function assertReadyForDelivery(
  s: DeliveryState | null,
  params: { commitSHA: string; baseSHA: string },
): { id: string; commitSHA: string; reviewID: string } {
  const [v, r] = [s?.verification, s?.latestReview];
  const passes =
    r &&
    r.baseSHA === params.baseSHA &&
    r.turnState === "completed" &&
    (r.state === "passed" || (r.state === "incomplete" && !r.hasBlockingFindings));
  if (!s || !v || v.commitSHA !== params.commitSHA || v.state !== "succeeded" || !passes)
    throw new IneligibleCommitError();
  const scopeMatches =
    !s.trashed && s.ticketApprovedRequirementRevisionID === s.approvedRequirementRevisionID;
  if (scopeMatches && s.ticketApprovedRequirementRevisionID !== s.latestRequirementRevisionID)
    throw new CommandError(
      "conflict",
      "Requirements changed. Verify and review the current approved scope before Delivery.",
    );
  if (s.openReviewThreads > 0)
    throw new CommandError("conflict", "Resolve the open review Threads before Delivery.");
  if (
    !scopeMatches ||
    s.state !== "active" ||
    s.hasActiveTurn ||
    (s.sessionState !== null && s.sessionState !== "committed") ||
    s.commitSHA !== v.commitSHA
  )
    throw new CommandError(
      "conflict",
      "Wait for the current implementation to finish before delivery.",
    );
  return { id: v.id, commitSHA: v.commitSHA, reviewID: r.id };
}

export const listReconcilableChanges = (db: DrizzleDB) =>
  db.execute<{ id: string; projectID: string; createdAt: string }>(query`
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

type DiagnosisMeta = { kind?: string; runtimeAttemptId?: string; jobs?: unknown[] } | null;
type DeliveryViewRow = NullableStrings<
  | "sessionState"
  | "ticketId"
  | "ticketState"
  | "latestTurnId"
  | "latestTurnState"
  | "verificationId"
  | "verificationCommitSha"
  | "verificationState"
  | "verificationSummary"
  | "verificationActionRunId"
  | "actionRunUrl"
  | "verificationCreatedBy"
  | "vrId"
  | "vrVerificationId"
  | "vrState"
  | "vrFailure"
  | "reviewId"
  | "reviewState"
  | "reviewTurnId"
  | "reviewTurnState"
  | "reviewTurnOutcomeSummary"
  | "replacementRuntimeState"
  | "replacementFailure"
> &
  Record<"projectId" | "changeState", string> &
  Record<"sessionStopPending" | "submitted", boolean> &
  Record<
    | "cancelRequestedAt"
    | "ticketTrashedAt"
    | "verificationCompletedAt"
    | "vrReadyAt"
    | "approvedAt",
    Date | null
  > &
  Record<"changeMeta" | "verificationMeta" | "vrMeta", Record<string, unknown> | null> & {
    latestTurnInput: { kind?: string } | null;
    reviewResult: {
      summary?: string | null;
      ui?: string | null;
      criteria?: unknown;
      findings?: unknown;
    } | null;
    openReviewThreads: number;
    promotion: StagingPromotionRecord | null;
  };

function resolveCheckFlags(r: DeliveryViewRow, diag: DiagnosisMeta) {
  const active =
    r.changeState === "active" && !r.cancelRequestedAt && Boolean(r.ticketId) && !r.ticketTrashedAt;
  const committed = r.sessionState === "committed" && !r.sessionStopPending;
  return {
    checksStop:
      active &&
      r.submitted &&
      r.sessionState === "stopped" &&
      !r.sessionStopPending &&
      Boolean(r.verificationState) &&
      r.verificationState !== "cancelled",
    checksRetry:
      active &&
      r.submitted &&
      r.verificationState === "failed" &&
      (!r.sessionState || committed) &&
      r.verificationMeta?.["runnerId"] == null &&
      Boolean(r.verificationActionRunId) &&
      Boolean(r.verificationCompletedAt) &&
      r.verificationMeta?.["repairPromptedAt"] == null &&
      r.vrState === "stopped" &&
      r.vrVerificationId === r.verificationId &&
      diag?.kind === "execution-failed" &&
      diag.runtimeAttemptId === r.vrId &&
      Array.isArray(diag.jobs) &&
      diag.jobs.length === 0 &&
      r.openReviewThreads === 0,
    computeWait:
      active &&
      committed &&
      r.ticketState !== "cancelled" &&
      Boolean(r.verificationCreatedBy) &&
      r.vrMeta?.["computeWaitReason"] === "compute-capacity" &&
      r.vrVerificationId === r.verificationId &&
      r.vrState === "starting" &&
      !r.vrFailure &&
      !r.vrReadyAt &&
      (r.verificationState === "pending" || r.verificationState === "runner-starting"),
  };
}

function mapVerificationPart(r: DeliveryViewRow, diag: DiagnosisMeta) {
  const [vs, vrs] = [r.verificationState ?? "", r.vrState ?? ""];
  const failedRt =
    r.vrId !== null &&
    ["pending", "runner-starting", "running"].includes(vs) &&
    (vrs === "failed" || (vrs === "stopped" && r.vrFailure !== null));
  const interrupted =
    ["pending", "running"].includes(r.reviewState ?? "") &&
    ["failed", "stopped"].includes(r.reviewTurnState ?? "");
  return {
    verificationState: failedRt ? "failed" : r.verificationState,
    verificationSummary: failedRt
      ? (r.vrFailure?.slice(0, 1_000) ?? "Verification compute failed before checks completed.")
      : r.verificationSummary,
    verificationPreparationFailure:
      ["pending", "runner-starting"].includes(vs) && vrs === "starting" && r.vrFailure
        ? r.vrFailure.slice(0, 1_000)
        : null,
    verificationFailureKind: failedRt
      ? "execution-failed"
      : vs === "failed"
        ? (diag?.kind ?? null)
        : null,
    correctionState: r.latestTurnInput?.kind === "change-repair" ? r.latestTurnState : null,
    reviewId: r.reviewId,
    reviewState: interrupted ? r.reviewTurnState : r.reviewState,
    reviewCurrent: Boolean(r.reviewTurnId && r.reviewTurnId === r.latestTurnId),
    reviewSummary: r.reviewResult?.summary ?? r.reviewTurnOutcomeSummary ?? null,
    reviewUi: r.reviewResult?.ui ?? null,
    reviewCriteria: r.reviewResult?.criteria ?? null,
    reviewFindings: r.reviewResult?.findings ?? null,
  };
}

type ChangeMeta = {
  pullRequest?: {
    number?: number | string | null;
    url?: string | null;
    state?: string | null;
  } | null;
  merge?: { commitSha?: string | null; state?: string | null; mergeSha?: string | null } | null;
  sessionStopId?: string | null;
};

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
  const diag = (row.verificationMeta?.["diagnosis"] ?? null) as DiagnosisMeta;
  const flags = resolveCheckFlags(row, diag);
  const verificationComputeWait =
    flags.computeWait && row.verificationCreatedBy
      ? await projectAccessIn(database.client, row.verificationCreatedBy, row.projectId).then(
          () => true,
          () => false,
        )
      : false;
  const meta = (row.changeMeta ?? {}) as ChangeMeta;
  const [pr, merge, promo] = [meta.pullRequest, meta.merge, row.promotion];
  const mergeMatches = Boolean(
    row.verificationCommitSha && merge?.commitSha === row.verificationCommitSha,
  );
  const cleanupPending =
    promo?.state === "succeeded" && !promo.completedAt && promo.lastError === null;
  return {
    verificationId: row.verificationId,
    checksStopId: flags.checksStop ? (meta.sessionStopId ?? null) : null,
    checksRetryAttemptId: flags.checksRetry ? row.vrId : null,
    verificationCommitSha: row.verificationCommitSha,
    verificationComputeWait,
    actionRunUrl: row.actionRunUrl,
    openReviewThreads: row.openReviewThreads,
    approvedAt: row.approvedAt,
    ...mapVerificationPart(row, diag),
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
