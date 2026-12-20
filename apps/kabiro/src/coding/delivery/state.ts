import { DrizzleQueryError, sql as query } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import type { TicketDeliveryState, VerificationState, WorkspaceState } from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { activeRuns } from "../../agents/active-runs";
import { CommandError } from "../../shared/command-error";
import { isoOpt, prNum } from "../change/api";
import type { RuntimeAttemptView } from "../runtime/contracts";
import type { DeliveryView, VerificationJobView } from "./contracts";
import type { createChangeIntegration } from "./integration";

export type Database = ReturnType<typeof createDatabase>;
export type ForgeClient = ReturnType<typeof createForgejoClient>;
export type DeliveryIntegration = Pick<ReturnType<typeof createChangeIntegration>, "reconcile">;
export type RuntimeController = {
  startVerification(verificationID: string, userID: string): Promise<RuntimeAttemptView | null>;
  ensureStaging?(projectID: string, userID: string): Promise<RuntimeAttemptView | null>;
  pause(attemptID: string): Promise<RuntimeAttemptView | null>;
  stop(attemptID: string): Promise<RuntimeAttemptView | null>;
};
export type AgentController = {
  review?(ticketID: string, reviewID: string, userID: string): Promise<unknown>;
  prompt(
    ticketID: string,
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

export async function notifyIf<T extends { id?: string; ticketId?: string }>(
  db: DbExecutor,
  rows: readonly T[],
  ticketID?: string,
  options?: { releases?: boolean },
): Promise<T | undefined> {
  const row = rows[0];
  const id = ticketID ?? row?.ticketId ?? row?.id;
  if (row && id) await notifyChangeById(db, id, options);
  return row;
}

export const hasActiveAgentTurn = (ticketID: string): boolean =>
  activeRuns.hasActiveChange(ticketID);

export async function countFailedCorrections(db: DbExecutor, ticketID: string): Promise<number> {
  const [row] = await db.execute<{ count: number }>(query`
    SELECT count(*)::int AS count FROM kabiro.verification
    WHERE ticket_id=${ticketID} AND (state='failed' OR review_state='changes-requested')`);
  return Number(row?.count ?? 0);
}

type RawDeliveryRow = {
  id: string;
  projectID: string;
  title: string;
  description: string;
  ticketState: string;
  trashed: boolean;
  userID: string;
  approvedRequirementRevisionID: string | null;
  latestRequirementRevisionID: string | null;
  branchName: string | null;
  baseSHA: string | null;
  commitSHA: string | null;
  prNumber: number | string | null;
  prUrl: string | null;
  mergeSha: string | null;
  deliveryState: TicketDeliveryState | null;
  deliveryError: string | null;
  deliveredAt: Date | string | null;
  repositoryURL: string;
  defaultBranch: string;
  workspaceID: string | null;
  workspaceState: WorkspaceState | null;
  openReviewThreads: number;
  verId: string | null;
  verCommitSHA: string | null;
  verState: VerificationState | null;
  verSummary: string | null;
  verDiagnosis: Record<string, unknown> | null;
  verActionRunUrl: string | null;
  verRunnerID: string | null;
  verActorName: string | null;
  verActorState: "starting" | "ready" | "stopped" | "failed" | null;
  revId: string | null;
  revState: "pending" | "running" | "passed" | "changes-requested" | "incomplete" | null;
  revResult: unknown;
};

type DiagnosisMeta = {
  kind?: DeliveryView["verificationFailureKind"];
  runtimeAttemptId?: string;
  jobs?: Array<{ id?: number; name?: string; stepName?: string; output?: string }>;
} | null;

type ReviewResultShape = {
  summary?: string | null;
  ui?: DeliveryView["reviewUi"] | null;
  criteria?: DeliveryView["reviewCriteria"] | null;
  findings?: DeliveryView["reviewFindings"] | null;
} | null;

export type DeliveryState = NonNullable<Awaited<ReturnType<typeof loadDeliveryState>>>;

export async function loadDeliveryState(db: DbExecutor, ticketID: string) {
  const [r] = await db.execute<RawDeliveryRow>(query`
    SELECT t.id, t.project_id AS "projectID", t.title, t.description, t.state AS "ticketState",
      (t.trashed_at IS NOT NULL) AS trashed, t.created_by AS "userID",
      t.approved_requirement_revision_id AS "approvedRequirementRevisionID",
      (SELECT tr.id FROM kabiro.ticket_revision tr WHERE tr.ticket_id=t.id AND tr.kind='requirement' ORDER BY tr.ordinal DESC LIMIT 1) AS "latestRequirementRevisionID",
      t.branch_name AS "branchName", t.base_sha AS "baseSHA", t.head_sha AS "commitSHA",
      t.pr_number AS "prNumber", t.pr_url AS "prUrl", t.merge_sha AS "mergeSha",
      t.delivery_state AS "deliveryState", t.delivery_error AS "deliveryError", t.delivered_at AS "deliveredAt",
      p.repository_url AS "repositoryURL", p.default_branch AS "defaultBranch",
      w.id AS "workspaceID", w.state AS "workspaceState",
      (SELECT count(*)::int FROM kabiro.review_feedback rf WHERE rf.ticket_id=t.id AND rf.kind='thread' AND rf.state<>'resolved') AS "openReviewThreads",
      v.id AS "verId", v.commit_sha AS "verCommitSHA", v.state AS "verState",
      v.summary AS "verSummary", v.diagnosis AS "verDiagnosis", v.action_run_url AS "verActionRunUrl",
      v.runner_id::text AS "verRunnerID", v.actor_name AS "verActorName", v.actor_state AS "verActorState",
      v.review_id AS "revId", v.review_state AS "revState", v.review_result AS "revResult"
    FROM kabiro.ticket t
    JOIN kabiro.project p ON p.id=t.project_id
    LEFT JOIN kabiro.workspace w ON w.ticket_id=t.id AND w.kind='ticket'
    LEFT JOIN LATERAL (
      SELECT id, commit_sha, state, summary, diagnosis, action_run_url, runner_id, actor_name, actor_state,
        review_id, review_state, review_result
      FROM kabiro.verification
      WHERE ticket_id=t.id AND commit_sha=t.head_sha
      ORDER BY created_at DESC LIMIT 1
    ) v ON t.head_sha IS NOT NULL
    WHERE t.id=${ticketID} AND t.branch_name IS NOT NULL
    LIMIT 1`);
  if (!r) return null;
  const activeRun = activeRuns.byChange(ticketID) ?? null;
  const reviewResult = (r.revResult ?? null) as ReviewResultShape;
  const hasBlockingFindings = Boolean(
    reviewResult?.findings?.some((f) => f.severity === "blocking"),
  );
  return {
    ...r,
    activeRun,
    hasActiveTurn: Boolean(activeRun),
    verification:
      r.verId && r.verCommitSHA && r.verState
        ? {
            id: r.verId,
            commitSHA: r.verCommitSHA,
            state: r.verState,
            summary: r.verSummary,
            diagnosis: (r.verDiagnosis ?? null) as DiagnosisMeta,
            actionRunUrl: r.verActionRunUrl,
            runnerID: r.verRunnerID ?? null,
            actorName: r.verActorName ?? null,
            actorState: r.verActorState ?? null,
          }
        : null,
    latestReview:
      r.revId && r.revState
        ? {
            id: r.revId,
            state: r.revState,
            result: reviewResult,
            hasBlockingFindings,
          }
        : null,
  };
}

export type NextDeliveryAction = {
  kind: "cancel" | "noop" | "verify-and-review";
};

export function nextDeliveryAction(s: DeliveryState): NextDeliveryAction {
  if (s.trashed || s.ticketState === "cancelled" || s.deliveryState === null)
    return { kind: "cancel" };
  if (
    !s.commitSHA ||
    s.deliveryState === "failed" ||
    s.deliveryState === "delivered" ||
    s.deliveryState === "delivering"
  )
    return { kind: "noop" };
  if (s.activeRun && s.activeRun.kind !== "review") return { kind: "noop" };
  if (s.latestReview?.state === "incomplete") return { kind: "noop" };
  return { kind: "verify-and-review" };
}

export class IneligibleCommitError extends Error {}

export function assertReadyForDelivery(
  s: DeliveryState | null,
  params: { commitSHA: string; baseSHA: string },
) {
  const [v, r] = [s?.verification, s?.latestReview];
  const passes =
    r && (r.state === "passed" || (r.state === "incomplete" && !r.hasBlockingFindings));
  if (!s || !v || v.commitSHA !== params.commitSHA || v.state !== "succeeded" || !passes)
    throw new IneligibleCommitError();
  if (s.baseSHA !== params.baseSHA) throw new IneligibleCommitError();
  if (
    s.approvedRequirementRevisionID &&
    s.latestRequirementRevisionID &&
    s.approvedRequirementRevisionID !== s.latestRequirementRevisionID
  )
    throw new CommandError(
      "conflict",
      "Requirements changed. Verify and review the current approved scope before Delivery.",
    );
  if (s.openReviewThreads > 0)
    throw new CommandError("conflict", "Resolve the open review Threads before Delivery.");
  if (
    s.trashed ||
    s.ticketState === "cancelled" ||
    s.hasActiveTurn ||
    !s.deliveryState ||
    ["delivering", "delivered", "failed"].includes(s.deliveryState) ||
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
    SELECT DISTINCT t.id, t.project_id AS "projectID", t.created_at AS "createdAt"
    FROM kabiro.ticket t
    WHERE EXISTS(
        SELECT 1 FROM kabiro.verification v
        WHERE v.ticket_id=t.id AND (v.runner_id IS NOT NULL OR v.actor_state IN ('starting','ready'))
      )
      OR (
        t.branch_name IS NOT NULL AND t.head_sha IS NOT NULL AND t.trashed_at IS NULL
        AND t.state <> 'cancelled'
        AND t.delivery_state IN ('building','verifying','reviewing','ready')
      )
    ORDER BY t.created_at ASC, t.id ASC`);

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
const ACTIVE_VER_STATES = new Set(["pending", "runner-starting", "running"]);

export function buildDeliveryView(s: DeliveryState): DeliveryView {
  const v = s.verification;
  const r = s.latestReview;
  const diag = v?.diagnosis ?? null;
  const active =
    !s.trashed &&
    s.ticketState !== "cancelled" &&
    s.deliveryState !== null &&
    !["delivering", "delivered", "failed"].includes(s.deliveryState);
  const failedActor = Boolean(v && ACTIVE_VER_STATES.has(v.state) && v.actorState === "failed");
  const checksRetry = Boolean(
    active &&
      v?.state === "failed" &&
      v.actorState === "stopped" &&
      diag?.kind === "execution-failed" &&
      (diag.jobs?.length ?? 0) === 0 &&
      s.openReviewThreads === 0,
  );
  return {
    openReviewThreads: s.openReviewThreads,
    verificationId: opt(v?.id),
    checksRetryAttemptId: checksRetry ? opt(v?.id) : undefined,
    verificationCommitSha: opt(v?.commitSHA),
    verificationState: failedActor ? "failed" : opt(v?.state),
    verificationSummary: failedActor
      ? "Verification compute failed before checks completed."
      : opt(v?.summary),
    verificationFailureKind: failedActor
      ? "execution-failed"
      : v?.state === "failed"
        ? opt(diag?.kind)
        : undefined,
    verificationJobs: extractVerificationJobs(diag ? { diagnosis: diag } : null),
    actionRunUrl: opt(v?.actionRunUrl),
    reviewId: opt(r?.id),
    reviewState: opt(r?.state),
    reviewCurrent: Boolean(
      r?.id && s.activeRun?.kind === "review" && s.activeRun.reviewId === r.id,
    ),
    reviewSummary: opt(r?.result?.summary),
    reviewUi: opt(r?.result?.ui),
    reviewCriteria: opt(r?.result?.criteria),
    reviewFindings: opt(r?.result?.findings),
    pullRequestNumber: prNum(s.prNumber),
    pullRequestUrl: opt(s.prUrl),
    pullRequestState: s.prNumber != null ? "succeeded" : undefined,
    correctionState: s.activeRun?.kind === "repair" ? "running" : undefined,
    approvedAt: isoOpt(s.deliveredAt),
    mergeState: s.mergeSha ? "succeeded" : s.deliveryState === "delivering" ? "pending" : undefined,
    mergedCommitSha: opt(s.mergeSha),
    promotionState: s.deliveryState === "delivered" ? "succeeded" : undefined,
  };
}

export async function getDeliveryView(
  database: Database,
  ticketID: string,
): Promise<DeliveryView | null> {
  const state = await loadDeliveryState(database.db, ticketID);
  return state ? buildDeliveryView(state) : null;
}
