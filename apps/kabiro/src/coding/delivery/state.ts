import { DrizzleQueryError, eq, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  agentTurn,
  change,
  type DeliveryApprovalRecord,
  runtimeAttempt,
  type StagingPromotionRecord,
  ticket,
} from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { submittedCandidate } from "../../agents/agent/api";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  deliveryApprovedAtSql,
  isFailedVerificationRuntime,
  isoOpt,
  latestChangeLaterals,
  prNum,
} from "../change/api";
import type { RuntimeAttemptView } from "../runtime/contracts";
import type { DeliveryView, VerificationJobView } from "./contracts";
import type { createChangeIntegration } from "./integration";

export type Database = ReturnType<typeof createDatabase>;
export type ForgeClient = ReturnType<typeof createForgejoClient>;
export type DeliveryIntegration = Pick<ReturnType<typeof createChangeIntegration>, "reconcile">;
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
export async function notifyIf<T extends { id?: string; changeId?: string }>(
  db: DbExecutor,
  rows: readonly T[],
  changeID?: string,
  options?: { releases?: boolean },
): Promise<T | undefined> {
  const row = rows[0];
  const id = changeID ?? row?.changeId ?? row?.id;
  if (row && id) await notifyChangeById(db, id, options);
  return row;
}
export const hasActiveAgentTurn = (db: DbExecutor, changeID: string) =>
  db
    .execute<{ id: string }>(
      query`SELECT id FROM kabiro.agent_turn WHERE change_id=${changeID} AND state IN ('pending','dispatching','running') LIMIT 1`,
    )
    .then((rows) => rows.length > 0);
export async function countFailedCorrections(db: DbExecutor, changeID: string) {
  const [row] = await db.execute<{ count: number }>(query`
    SELECT ((SELECT count(*) FROM kabiro.verification WHERE change_id=${changeID} AND state='failed' AND repair_prompted_at IS NOT NULL)
      + (SELECT count(*) FROM kabiro.verification WHERE change_id=${changeID} AND review_state='changes-requested' AND review_repair_prompted_at IS NOT NULL))::int AS count`);
  return Number(row?.count ?? 0);
}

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
  Record<
    | "commitSHA"
    | "runtimeAttemptID"
    | "sessionState"
    | "ticketApprovedRequirementRevisionID"
    | "latestRequirementRevisionID"
    | "verId"
    | "verCommitSHA"
    | "verState"
    | "verRunnerID"
    | "verRepairPromptedAt"
    | "verRuntimeState"
    | "revId"
    | "revState"
    | "revBaseSHA"
    | "revTurnState"
    | "commitSource"
    | "pullRequestUrl"
    | "mergeState",
    string | null
  > &
  Record<"trashed" | "hasActiveTurn" | "hasReviewAuthority" | "revHasBlockingFindings", boolean> & {
    pullRequestNumber: number | string | null;
    openReviewThreads: number;
    deliveryApproval: DeliveryApprovalRecord | null;
    promotion: StagingPromotionRecord | null;
    revRepairPromptedAt: Date | null;
  };
export type DeliveryState = NonNullable<Awaited<ReturnType<typeof loadDeliveryState>>>;

export async function loadDeliveryState(db: DbExecutor, changeID: string) {
  const [r] = await db.execute<RawStateRow>(query`
    SELECT c.id, c.project_id AS "projectID", c.ticket_id AS "ticketID", t.title, t.description,
      c.branch_name AS "branchName", COALESCE(c.integration_base_sha, c.base_sha) AS "baseSHA",
      c.state, (t.trashed_at IS NOT NULL) AS trashed, c.created_by AS "userID",
      p.repository_url AS "repositoryURL", p.default_branch AS "defaultBranch",
      c.head_sha AS "commitSHA", c.runtime_attempt_id AS "runtimeAttemptID", c.session_state AS "sessionState",
      c.approved_requirement_revision_id AS "approvedRequirementRevisionID",
      t.approved_requirement_revision_id AS "ticketApprovedRequirementRevisionID",
      c.commit_source AS "commitSource", c.pull_request_number AS "pullRequestNumber", c.pull_request_url AS "pullRequestUrl",
      c.merge_state AS "mergeState", c.delivery_approval AS "deliveryApproval", c.staging_promotion AS promotion,
      (st.authority->'review' IS NOT NULL) AS "hasReviewAuthority",
      EXISTS(SELECT 1 FROM kabiro.agent_turn at WHERE at.change_id=c.id AND at.state IN ('pending','dispatching','running')) AS "hasActiveTurn",
      (SELECT count(*)::int FROM kabiro.review_feedback rf WHERE rf.change_id=c.id AND rf.kind='thread' AND rf.state<>'resolved') AS "openReviewThreads",
      (SELECT tr.id FROM kabiro.ticket_revision tr WHERE tr.ticket_id=c.ticket_id AND tr.kind='requirement' ORDER BY tr.ordinal DESC LIMIT 1) AS "latestRequirementRevisionID",
      v.id AS "verId", v.commit_sha AS "verCommitSHA", v.state AS "verState",
      v.runner_id::text AS "verRunnerID", v.repair_prompted_at::text AS "verRepairPromptedAt", va.state AS "verRuntimeState",
      v.review_id AS "revId", v.review_state AS "revState", v.review_base_sha AS "revBaseSHA",
      rt.state AS "revTurnState", v.review_repair_prompted_at AS "revRepairPromptedAt",
      EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(v.review_result->'findings', '[]'::jsonb)) f WHERE f->>'severity'='blocking') AS "revHasBlockingFindings"
    FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id JOIN kabiro.project p ON p.id=c.project_id
    LEFT JOIN kabiro.agent_turn st ON st.id=c.session_active_turn_id
    LEFT JOIN LATERAL (SELECT id, commit_sha, state, runner_id, repair_prompted_at, runtime_attempt_id,
      review_id, review_state, review_base_sha, review_repair_prompted_at, review_result, review_turn_id
      FROM kabiro.verification WHERE change_id=c.id AND commit_sha=c.head_sha ORDER BY created_at DESC LIMIT 1) v ON c.head_sha IS NOT NULL
    LEFT JOIN kabiro.runtime_attempt va ON va.id=v.runtime_attempt_id
    LEFT JOIN kabiro.agent_turn rt ON rt.id=v.review_turn_id
    WHERE c.id=${changeID} LIMIT 1`);
  if (!r) return null;
  return {
    ...r,
    hasReviewAuthority: Boolean(r.hasReviewAuthority),
    workspaceSubmitted: r.commitSource === "workspace" && r.commitSHA !== null,
    mergeState: r.mergeState ?? null,
    verification:
      r.verId && r.verCommitSHA && r.verState
        ? {
            id: r.verId,
            commitSHA: r.verCommitSHA,
            state: r.verState,
            runnerID: r.verRunnerID ?? null,
            repairPromptedAt: r.verRepairPromptedAt ?? null,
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
            hasBlockingFindings: Boolean(r.revHasBlockingFindings),
          }
        : null,
  };
}

export type NextDeliveryAction = {
  kind: "cancel" | "noop" | "reconcile-delivered" | "reconcile-merge" | "verify-and-review";
};
export function nextDeliveryAction(s: DeliveryState): NextDeliveryAction {
  if (s.trashed || ["cancelling", "cancelled"].includes(s.state)) return { kind: "cancel" };
  if (!s.commitSHA || s.state === "failed") return { kind: "noop" };
  if (s.state === "delivered") return { kind: "reconcile-delivered" };
  const blocked =
    s.sessionState !== null &&
    ((["failed", "stopped", "waiting"].includes(s.sessionState) && !s.workspaceSubmitted) ||
      (["starting", "working"].includes(s.sessionState) && !s.hasReviewAuthority) ||
      Boolean(
        s.latestReview &&
          (s.latestReview.state === "incomplete" ||
            ["failed", "stopped"].includes(s.latestReview.turnState ?? "")),
      ));
  if (s.state !== "delivering" && blocked) return { kind: "noop" };
  return {
    kind:
      s.mergeState !== null && s.mergeState !== "failed" ? "reconcile-merge" : "verify-and-review",
  };
}

export class IneligibleCommitError extends Error {}

export function assertReadyForDelivery(
  s: DeliveryState | null,
  params: { commitSHA: string; baseSHA: string },
) {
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

export const listReconcilableChanges = (db: DbExecutor) =>
  db.execute<{ id: string; projectID: string; createdAt: string }>(query`
  SELECT DISTINCT c.id, c.project_id AS "projectID", c.created_at AS "createdAt"
  FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
  WHERE EXISTS(SELECT 1 FROM kabiro.verification v LEFT JOIN kabiro.runtime_attempt a ON a.id=v.runtime_attempt_id
      WHERE v.change_id=c.id AND (v.runner_id IS NOT NULL OR a.state NOT IN ('stopped','failed')))
    OR (c.head_sha IS NOT NULL AND c.state NOT IN ('failed','cancelled') AND t.trashed_at IS NULL
      AND (c.state<>'delivered' OR (c.staging_promotion IS NOT NULL AND (c.staging_promotion->>'state')<>'failed'
        AND ((c.staging_promotion->>'completedAt') IS NULL OR (c.staging_promotion->>'lastError') IS NOT NULL))))
  ORDER BY c.created_at ASC, c.id ASC`);

type DiagnosisMeta = {
  kind?: DeliveryView["verificationFailureKind"];
  runtimeAttemptId?: string;
  jobs?: Array<{ id?: number; name?: string; stepName?: string; output?: string }>;
} | null;

export function extractVerificationJobs(
  verificationMeta: Record<string, unknown> | null | undefined,
): VerificationJobView[] | undefined {
  if (!verificationMeta) return undefined;
  const diagnosed = (
    ((verificationMeta["diagnosis"] ?? null) as DiagnosisMeta)?.jobs ?? []
  ).flatMap((raw): VerificationJobView[] =>
    typeof raw.id === "number" && raw.id > 0 && typeof raw.name === "string" && raw.name.length > 0
      ? [
          {
            id: raw.id,
            name: raw.name,
            status: "failure",
            steps: raw.stepName ? [{ number: 1, name: raw.stepName, status: "failure" }] : [],
            ...(raw.stepName ? { failedStepName: raw.stepName } : {}),
            ...(raw.output ? { failureOutput: raw.output } : {}),
          },
        ]
      : [],
  );
  return diagnosed.length > 0 ? diagnosed : undefined;
}

const opt = <T>(v: T | null | undefined): T | undefined => (v == null ? undefined : v);

export async function getDeliveryView(
  database: Database,
  changeID: string,
): Promise<DeliveryView | null> {
  const { turn: lt, verification: v } = latestChangeLaterals(database.db);
  const [vr, rep, rt] = [
    alias(runtimeAttempt, "vr"),
    alias(runtimeAttempt, "rep"),
    alias(agentTurn, "rt"),
  ];
  const [r] = await database.db
    .select({
      projectId: change.projectId,
      changeState: change.state,
      cancelRequestedAt: change.cancelRequestedAt,
      sessionState: change.sessionState,
      pullRequestNumber: change.pullRequestNumber,
      pullRequestUrl: change.pullRequestUrl,
      mergeCommitSha: query<string | null>`${change.deliveryApproval}->>'commitSha'`,
      mergeState: change.mergeState,
      mergeSha: change.mergeSha,
      submitted: query<boolean>`${submittedCandidate()}`,
      ticketId: ticket.id,
      ticketState: ticket.state,
      ticketTrashedAt: ticket.trashedAt,
      latestTurnId: lt.id,
      latestTurnKind: query<string | null>`${lt.input}->>'kind'`,
      latestTurnState: lt.state,
      verificationId: v.id,
      verificationCommitSha: v.commitSha,
      verificationState: v.state,
      verificationSummary: v.summary,
      actionRunUrl: v.actionRunUrl,
      verificationCreatedBy: v.createdBy,
      verificationDiagnosis: v.diagnosis,
      vrId: vr.id,
      vrState: vr.state,
      vrFailure: vr.failure,
      vrReadyAt: vr.readyAt,
      vrComputeWaitReason: vr.computeWaitReason,
      reviewId: v.reviewId,
      reviewState: v.reviewState,
      reviewTurnId: v.reviewTurnId,
      reviewResult: v.reviewResult,
      reviewTurnState: rt.state,
      reviewTurnOutcomeSummary: rt.outcomeSummary,
      openReviewThreads: query<number>`(SELECT count(*)::int FROM kabiro.review_feedback WHERE change_id=${change.id} AND kind='thread' AND state<>'resolved')`,
      approvedAt: deliveryApprovedAtSql(v.id, v.commitSha),
      promotion: change.stagingPromotion,
      replacementRuntimeState: rep.state,
      replacementFailure: rep.failure,
    })
    .from(change)
    .leftJoin(ticket, eq(ticket.id, change.ticketId))
    .leftJoinLateral(lt, query`true`)
    .leftJoinLateral(v, query`true`)
    .leftJoin(vr, eq(vr.id, v.runtimeAttemptId))
    .leftJoin(rt, eq(rt.id, v.reviewTurnId))
    .leftJoin(
      rep,
      query`${rep.id} = (${change.stagingPromotion}->>'replacementRuntimeAttemptId')::uuid`,
    )
    .where(eq(change.id, changeID));
  if (!r) return null;

  const diag = (r.verificationDiagnosis ?? null) as DiagnosisMeta;
  const active =
    r.changeState === "active" && !r.cancelRequestedAt && Boolean(r.ticketId) && !r.ticketTrashedAt;
  const [vs, vrs] = [r.verificationState ?? "", r.vrState ?? ""];
  const verificationComputeWait = await isVerificationComputeWait(database.db, r, active, vs, vrs);
  return buildDeliveryView(r, diag, active, vs, vrs, verificationComputeWait);
}

async function isVerificationComputeWait(
  db: DbExecutor,
  r: {
    projectId: string;
    sessionState: string | null;
    ticketState: string | null;
    verificationCreatedBy: string | null;
    vrComputeWaitReason: string | null;
    vrFailure: string | null;
    vrReadyAt: Date | null;
  },
  active: boolean,
  vs: string,
  vrs: string,
) {
  if (
    !active ||
    r.sessionState !== "committed" ||
    r.ticketState === "cancelled" ||
    !r.verificationCreatedBy ||
    r.vrComputeWaitReason !== "compute-capacity" ||
    vrs !== "starting" ||
    r.vrFailure ||
    r.vrReadyAt ||
    (vs !== "pending" && vs !== "runner-starting")
  )
    return false;
  return projectAccessIn(db, r.verificationCreatedBy, r.projectId).then(
    () => true,
    () => false,
  );
}

function verificationViewFields(
  r: {
    verificationId: string | null;
    verificationCommitSha: string | null;
    verificationState: string | null;
    verificationSummary: string | null;
    actionRunUrl: string | null;
    vrId: string | null;
    vrFailure: string | null;
    openReviewThreads: number;
    submitted: boolean;
    sessionState: string | null;
  },
  diag: DiagnosisMeta,
  active: boolean,
  vs: string,
  vrs: string,
  verificationComputeWait: boolean,
) {
  const failedRt = isFailedVerificationRuntime(vs, r.vrId, vrs, r.vrFailure);
  const prepFail =
    ["pending", "runner-starting"].includes(vs) && vrs === "starting" && Boolean(r.vrFailure);
  const checksStop =
    active && r.submitted && r.sessionState === "stopped" && Boolean(vs) && vs !== "cancelled";
  const checksRetry =
    active &&
    r.submitted &&
    vs === "failed" &&
    vrs === "stopped" &&
    diag?.kind === "execution-failed" &&
    diag.runtimeAttemptId === r.vrId &&
    (diag.jobs?.length ?? 0) === 0 &&
    r.openReviewThreads === 0;
  return {
    verificationId: opt(r.verificationId),
    checksStopId: checksStop ? (r.verificationId ?? "stopped") : undefined,
    checksRetryAttemptId: checksRetry ? opt(r.vrId) : undefined,
    verificationCommitSha: opt(r.verificationCommitSha),
    verificationState: failedRt ? "failed" : opt(r.verificationState),
    verificationSummary: failedRt
      ? (r.vrFailure?.slice(0, 1_000) ?? "Verification compute failed before checks completed.")
      : opt(r.verificationSummary),
    verificationPreparationFailure: prepFail ? r.vrFailure?.slice(0, 1_000) : undefined,
    verificationComputeWait,
    verificationFailureKind: failedRt
      ? "execution-failed"
      : r.verificationState === "failed"
        ? opt(diag?.kind)
        : undefined,
    verificationJobs: extractVerificationJobs(diag ? { diagnosis: diag } : null),
    actionRunUrl: opt(r.actionRunUrl),
  };
}

function buildDeliveryView(
  r: {
    sessionState: string | null;
    pullRequestNumber: number | null;
    pullRequestUrl: string | null;
    mergeCommitSha: string | null;
    mergeState: string | null;
    mergeSha: string | null;
    submitted: boolean;
    latestTurnId: string | null;
    latestTurnKind: string | null;
    latestTurnState: string | null;
    verificationId: string | null;
    verificationCommitSha: string | null;
    verificationState: string | null;
    verificationSummary: string | null;
    actionRunUrl: string | null;
    vrId: string | null;
    vrFailure: string | null;
    reviewId: string | null;
    reviewState: string | null;
    reviewTurnId: string | null;
    reviewResult: unknown;
    reviewTurnState: string | null;
    reviewTurnOutcomeSummary: string | null;
    openReviewThreads: number;
    approvedAt: Date | string | null;
    promotion: StagingPromotionRecord | null;
    replacementRuntimeState: string | null;
    replacementFailure: string | null;
  },
  diag: DiagnosisMeta,
  active: boolean,
  vs: string,
  vrs: string,
  verificationComputeWait: boolean,
): DeliveryView {
  const interrupted =
    ["pending", "running"].includes(r.reviewState ?? "") &&
    ["failed", "stopped"].includes(r.reviewTurnState ?? "");
  const promo = r.promotion;
  const mergeMatches = Boolean(
    r.verificationCommitSha && r.mergeCommitSha === r.verificationCommitSha,
  );
  const cleanupPending =
    promo?.state === "succeeded" && !promo.completedAt && promo.lastError === null;
  const reviewResult = (r.reviewResult ?? null) as {
    summary?: string | null;
    ui?: DeliveryView["reviewUi"] | null;
    criteria?: DeliveryView["reviewCriteria"] | null;
    findings?: DeliveryView["reviewFindings"] | null;
  } | null;

  return {
    openReviewThreads: r.openReviewThreads,
    ...verificationViewFields(r, diag, active, vs, vrs, verificationComputeWait),
    reviewId: opt(r.reviewId),
    reviewState: opt(interrupted ? r.reviewTurnState : r.reviewState),
    reviewCurrent: Boolean(r.reviewTurnId && r.reviewTurnId === r.latestTurnId),
    reviewSummary: opt(reviewResult?.summary ?? r.reviewTurnOutcomeSummary),
    reviewUi: opt(reviewResult?.ui),
    reviewCriteria: opt(reviewResult?.criteria),
    reviewFindings: opt(reviewResult?.findings),
    cleanupError: cleanupPending ? "Delivery cleanup pending" : opt(promo?.lastError),
    pullRequestNumber: prNum(r.pullRequestNumber),
    pullRequestUrl: opt(r.pullRequestUrl),
    pullRequestState: r.pullRequestNumber != null ? "succeeded" : undefined,
    correctionState: r.latestTurnKind === "change-repair" ? opt(r.latestTurnState) : undefined,
    approvedAt: isoOpt(r.approvedAt),
    mergeState: mergeMatches ? opt(r.mergeState) : undefined,
    mergedCommitSha: mergeMatches ? opt(r.mergeSha) : undefined,
    promotionId: opt(promo?.id),
    promotionState: opt(promo?.state),
    promotionFailure: r.replacementFailure ? r.replacementFailure.slice(0, 2_000) : undefined,
    replacementRuntimeAttemptId: opt(promo?.replacementRuntimeAttemptId),
    replacementRuntimeState: opt(r.replacementRuntimeState),
  };
}
