import { DrizzleQueryError, desc, eq, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  agentTurn,
  candidateReview,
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
    SELECT ((SELECT count(*) FROM kabiro.verification WHERE change_id=${changeID} AND state='failed' AND (meta->>'repairPromptedAt') IS NOT NULL)
      + (SELECT count(*) FROM kabiro.candidate_review WHERE change_id=${changeID} AND state='changes-requested' AND repair_prompted_at IS NOT NULL))::int AS count`);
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
    | "revTurnState",
    string | null
  > &
  Record<"trashed" | "hasActiveTurn" | "hasReviewAuthority" | "revHasBlockingFindings", boolean> &
  Record<"meta", Record<string, unknown> | null> & {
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
      c.head_sha AS "commitSHA", c.runtime_attempt_id AS "runtimeAttemptID",
      c.session_state AS "sessionState",
      c.approved_requirement_revision_id AS "approvedRequirementRevisionID",
      t.approved_requirement_revision_id AS "ticketApprovedRequirementRevisionID",
      c.meta, c.delivery_approval AS "deliveryApproval", c.staging_promotion AS promotion,
      COALESCE((st.authority->>'review')::boolean, false) AS "hasReviewAuthority",
      EXISTS(SELECT 1 FROM kabiro.agent_turn at WHERE at.change_id=c.id AND at.state IN ('pending','dispatching','running')) AS "hasActiveTurn",
      (SELECT count(*)::int FROM kabiro.review_feedback rf WHERE rf.change_id=c.id AND rf.kind='thread' AND rf.state<>'resolved') AS "openReviewThreads",
      (SELECT tr.id FROM kabiro.ticket_revision tr WHERE tr.ticket_id=c.ticket_id AND tr.kind='requirement' ORDER BY tr.ordinal DESC LIMIT 1) AS "latestRequirementRevisionID",
      v.id AS "verId", v.commit_sha AS "verCommitSHA", v.state AS "verState",
      v.meta->>'runnerId' AS "verRunnerID", v.meta->>'repairPromptedAt' AS "verRepairPromptedAt",
      va.state AS "verRuntimeState",
      rev.id AS "revId", rev.state AS "revState", rev.base_sha AS "revBaseSHA",
      rt.state AS "revTurnState", rev.repair_prompted_at AS "revRepairPromptedAt",
      EXISTS(SELECT 1 FROM jsonb_array_elements(COALESCE(rev.result->'findings', '[]'::jsonb)) f WHERE f->>'severity'='blocking') AS "revHasBlockingFindings"
    FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id JOIN kabiro.project p ON p.id=c.project_id
    LEFT JOIN kabiro.agent_turn st ON st.id=c.session_active_turn_id
    LEFT JOIN LATERAL (SELECT id, commit_sha, state, meta, runtime_attempt_id FROM kabiro.verification
      WHERE change_id=c.id AND commit_sha=c.head_sha ORDER BY created_at DESC LIMIT 1) v ON c.head_sha IS NOT NULL
    LEFT JOIN kabiro.runtime_attempt va ON va.id=v.runtime_attempt_id
    LEFT JOIN LATERAL (SELECT id, state, base_sha, repair_prompted_at, result, turn_id FROM kabiro.candidate_review
      WHERE verification_id=v.id ORDER BY ordinal DESC LIMIT 1) rev ON v.id IS NOT NULL
    LEFT JOIN kabiro.agent_turn rt ON rt.id=rev.turn_id
    WHERE c.id=${changeID} LIMIT 1`);
  if (!r) return null;
  const meta = r.meta ?? {};
  const sub = meta["submission"] as { state?: string; commitSha?: string } | null | undefined;
  const merge = meta["merge"] as { state?: string; approvalId?: string } | null | undefined;
  return {
    ...r,
    hasReviewAuthority: Boolean(r.hasReviewAuthority),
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

export const listReconcilableChanges = (db: DbExecutor) =>
  db.execute<{ id: string; projectID: string; createdAt: string }>(query`
    SELECT DISTINCT c.id, c.project_id AS "projectID", c.created_at AS "createdAt"
    FROM kabiro.change c JOIN kabiro.ticket t ON t.id=c.ticket_id
    WHERE EXISTS(SELECT 1 FROM kabiro.verification v LEFT JOIN kabiro.runtime_attempt a ON a.id=v.runtime_attempt_id
        WHERE v.change_id=c.id AND ((v.meta->>'runnerId') IS NOT NULL OR a.state NOT IN ('stopped','failed')))
      OR (c.head_sha IS NOT NULL AND c.state NOT IN ('failed','cancelled') AND t.trashed_at IS NULL
        AND (c.state<>'delivered' OR (c.staging_promotion IS NOT NULL AND (c.staging_promotion->>'state')<>'failed'
          AND ((c.staging_promotion->>'completedAt') IS NULL OR (c.staging_promotion->>'lastError') IS NOT NULL))))
    ORDER BY c.created_at ASC, c.id ASC`);

type DiagnosisJobMeta = { id?: number; name?: string; stepName?: string; output?: string };
type DiagnosisMeta = {
  kind?: DeliveryView["verificationFailureKind"];
  runtimeAttemptId?: string;
  jobs?: DiagnosisJobMeta[];
} | null;
type ObservationsMeta = {
  jobs?: Array<{
    id?: number;
    name?: string;
    status?: string;
    steps?: Array<{ number?: number; name?: string; status?: string }>;
  }>;
} | null;

const VALID_CHECK_STATUS = new Set<VerificationJobView["status"]>([
  "success",
  "failure",
  "cancelled",
  "skipped",
  "pending",
  "unknown",
]);
const normStatus = (v: unknown): VerificationJobView["status"] =>
  typeof v === "string" && VALID_CHECK_STATUS.has(v as VerificationJobView["status"])
    ? (v as VerificationJobView["status"])
    : "unknown";
const isValidJob = <T extends { id?: number; name?: string }>(
  raw: T,
): raw is T & { id: number; name: string } =>
  typeof raw.id === "number" && raw.id > 0 && typeof raw.name === "string" && raw.name.length > 0;

export function extractVerificationJobs(
  verificationMeta: Record<string, unknown> | null | undefined,
): VerificationJobView[] | undefined {
  if (!verificationMeta) return undefined;
  const obs = (verificationMeta["observations"] ?? null) as ObservationsMeta;
  const diag = (verificationMeta["diagnosis"] ?? null) as DiagnosisMeta;
  const [diagById, diagByName] = [
    new Map<number, DiagnosisJobMeta>(),
    new Map<string, DiagnosisJobMeta>(),
  ];
  for (const job of diag?.jobs ?? []) {
    if (typeof job.id === "number" && job.id > 0) diagById.set(job.id, job);
    if (typeof job.name === "string" && job.name) diagByName.set(job.name, job);
  }
  const observed = (obs?.jobs ?? []).flatMap((raw): VerificationJobView[] => {
    if (!isValidJob(raw)) return [];
    const match = diagById.get(raw.id) ?? diagByName.get(raw.name);
    return [
      {
        id: raw.id,
        name: raw.name,
        status: normStatus(raw.status),
        steps: (raw.steps ?? []).flatMap((s, idx) =>
          s.name
            ? [
                {
                  number: typeof s.number === "number" && s.number >= 0 ? s.number : idx + 1,
                  name: s.name,
                  status: normStatus(s.status),
                },
              ]
            : [],
        ),
        ...(match?.stepName ? { failedStepName: match.stepName } : {}),
        ...(match?.output ? { failureOutput: match.output } : {}),
      },
    ];
  });
  if (observed.length > 0) return observed;
  const diagnosed = (diag?.jobs ?? []).flatMap((raw): VerificationJobView[] =>
    isValidJob(raw)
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

function loadDeliveryRow(db: Database["db"], changeID: string) {
  const { turn: lt, verification: v } = latestChangeLaterals(db);
  const [vr, rep, rt] = [
    alias(runtimeAttempt, "vr"),
    alias(runtimeAttempt, "rep"),
    alias(agentTurn, "rt"),
  ];
  const rev = db
    .select({
      id: candidateReview.id,
      state: candidateReview.state,
      turnId: candidateReview.turnId,
      result: candidateReview.result,
    })
    .from(candidateReview)
    .where(eq(candidateReview.verificationId, v.id))
    .orderBy(desc(candidateReview.ordinal))
    .limit(1)
    .as("rev");
  return db
    .select({
      projectId: change.projectId,
      changeState: change.state,
      cancelRequestedAt: change.cancelRequestedAt,
      sessionState: change.sessionState,
      changeMeta: change.meta,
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
      verificationMeta: v.meta,
      vrId: vr.id,
      vrState: vr.state,
      vrFailure: vr.failure,
      vrReadyAt: vr.readyAt,
      vrComputeWaitReason: vr.computeWaitReason,
      reviewId: rev.id,
      reviewState: rev.state,
      reviewTurnId: rev.turnId,
      reviewResult: rev.result,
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
    .leftJoinLateral(rev, query`true`)
    .leftJoin(rt, eq(rt.id, rev.turnId))
    .leftJoin(
      rep,
      query`${rep.id} = (${change.stagingPromotion}->>'replacementRuntimeAttemptId')::uuid`,
    )
    .where(eq(change.id, changeID));
}

type DeliveryQueryRow = Awaited<ReturnType<typeof loadDeliveryRow>>[number];

function deriveCheckFlags(r: DeliveryQueryRow, diag: DiagnosisMeta) {
  const active =
    r.changeState === "active" && !r.cancelRequestedAt && Boolean(r.ticketId) && !r.ticketTrashedAt;
  const [vs, vrs] = [r.verificationState ?? "", r.vrState ?? ""];
  return {
    checksStop:
      active && r.submitted && r.sessionState === "stopped" && Boolean(vs) && vs !== "cancelled",
    checksRetry:
      active &&
      r.submitted &&
      vs === "failed" &&
      vrs === "stopped" &&
      diag?.kind === "execution-failed" &&
      diag.runtimeAttemptId === r.vrId &&
      (diag.jobs?.length ?? 0) === 0 &&
      r.openReviewThreads === 0,
    computeWait:
      active &&
      r.sessionState === "committed" &&
      r.ticketState !== "cancelled" &&
      Boolean(r.verificationCreatedBy) &&
      r.vrComputeWaitReason === "compute-capacity" &&
      vrs === "starting" &&
      !r.vrFailure &&
      !r.vrReadyAt &&
      (vs === "pending" || vs === "runner-starting"),
    failedRt: isFailedVerificationRuntime(vs, r.vrId, vrs, r.vrFailure),
    prepFail:
      ["pending", "runner-starting"].includes(vs) && vrs === "starting" && Boolean(r.vrFailure),
    interrupted:
      ["pending", "running"].includes(r.reviewState ?? "") &&
      ["failed", "stopped"].includes(r.reviewTurnState ?? ""),
  };
}

const formatDeliveryView = (
  r: DeliveryQueryRow,
  verMeta: Record<string, unknown> | null,
  diag: DiagnosisMeta,
  f: ReturnType<typeof deriveCheckFlags>,
  verificationComputeWait: boolean,
): DeliveryView => {
  const meta = (r.changeMeta ?? {}) as {
    pullRequest?: {
      number?: number | string | null;
      url?: string | null;
      state?: string | null;
    } | null;
    merge?: { commitSha?: string | null; state?: string | null; mergeSha?: string | null } | null;
    sessionStopId?: string | null;
  };
  const [pr, merge, promo] = [meta.pullRequest, meta.merge, r.promotion];
  const mergeMatches = Boolean(
    r.verificationCommitSha && merge?.commitSha === r.verificationCommitSha,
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
    verificationId: opt(r.verificationId),
    checksStopId: f.checksStop ? opt(meta.sessionStopId) : undefined,
    checksRetryAttemptId: f.checksRetry ? opt(r.vrId) : undefined,
    reviewId: opt(r.reviewId),
    reviewState: opt(f.interrupted ? r.reviewTurnState : r.reviewState),
    reviewCurrent: Boolean(r.reviewTurnId && r.reviewTurnId === r.latestTurnId),
    reviewSummary: opt(reviewResult?.summary ?? r.reviewTurnOutcomeSummary),
    reviewUi: opt(reviewResult?.ui),
    reviewCriteria: opt(reviewResult?.criteria),
    reviewFindings: opt(reviewResult?.findings),
    cleanupError: cleanupPending ? "Delivery cleanup pending" : opt(promo?.lastError),
    pullRequestNumber: prNum(pr?.number),
    pullRequestUrl: opt(pr?.url),
    pullRequestState: opt(pr?.state),
    verificationCommitSha: opt(r.verificationCommitSha),
    verificationState: f.failedRt ? "failed" : opt(r.verificationState),
    verificationSummary: f.failedRt
      ? (r.vrFailure?.slice(0, 1_000) ?? "Verification compute failed before checks completed.")
      : opt(r.verificationSummary),
    verificationPreparationFailure: f.prepFail ? r.vrFailure?.slice(0, 1_000) : undefined,
    verificationComputeWait,
    verificationFailureKind: f.failedRt
      ? "execution-failed"
      : r.verificationState === "failed"
        ? opt(diag?.kind)
        : undefined,
    verificationJobs: extractVerificationJobs(verMeta),
    correctionState: r.latestTurnKind === "change-repair" ? opt(r.latestTurnState) : undefined,
    actionRunUrl: opt(r.actionRunUrl),
    approvedAt: isoOpt(r.approvedAt),
    mergeState: mergeMatches ? opt(merge?.state) : undefined,
    mergedCommitSha: mergeMatches ? opt(merge?.mergeSha) : undefined,
    promotionId: opt(promo?.id),
    promotionState: opt(promo?.state),
    promotionFailure: r.replacementFailure ? r.replacementFailure.slice(0, 2_000) : undefined,
    replacementRuntimeAttemptId: opt(promo?.replacementRuntimeAttemptId),
    replacementRuntimeState: opt(r.replacementRuntimeState),
  };
};

export async function getDeliveryView(
  database: Database,
  changeID: string,
): Promise<DeliveryView | null> {
  const [r] = await loadDeliveryRow(database.db, changeID);
  if (!r) return null;
  const verMeta = (r.verificationMeta ?? null) as Record<string, unknown> | null;
  const diag = (verMeta?.["diagnosis"] ?? null) as DiagnosisMeta;
  const f = deriveCheckFlags(r, diag);
  const verificationComputeWait =
    f.computeWait && r.verificationCreatedBy
      ? await projectAccessIn(database.db, r.verificationCreatedBy, r.projectId).then(
          () => true,
          () => false,
        )
      : false;
  return formatDeliveryView(r, verMeta, diag, f, verificationComputeWait);
}
