import {
  and,
  asc,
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
  type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById } from "#db/invalidation";
import {
  type TicketDeliveryState,
  ticket as ticketTable,
  type VerificationState,
  verification,
  type WorkspaceState,
  workspace,
} from "#db/schema";
import type { createForgejoClient } from "#forge/forge";
import { activeRuns } from "../../agents/active-runs";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttempt } from "../runtime/contracts";
import type { DeliveryView, TicketDeliverySummary, VerificationJobView } from "./contracts";
import type { createChangeIntegration } from "./integration";

export type Database = ReturnType<typeof createDatabase>;
export type ForgeClient = ReturnType<typeof createForgejoClient>;
export type DeliveryIntegration = Pick<ReturnType<typeof createChangeIntegration>, "reconcile">;
export type RuntimeController = {
  startVerification(verificationID: string, userID: string): Promise<RuntimeAttempt | null>;
  ensureStaging?(projectID: string, userID: string): Promise<RuntimeAttempt | null>;
  pause(attemptID: string): Promise<RuntimeAttempt | null>;
  stop(attemptID: string): Promise<RuntimeAttempt | null>;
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

export const ACTIVE_DELIVERY_STATES = ["building", "verifying", "reviewing", "ready"] as const;
const ACTIVE_STATE_SET = new Set<string>(ACTIVE_DELIVERY_STATES);
const ACTIVE_VER_STATES = new Set(["pending", "runner-starting", "running"]);
const JOB_STATUSES = new Set<VerificationJobView["status"]>([
  "success",
  "failure",
  "cancelled",
  "skipped",
  "pending",
  "unknown",
]);

export const isActiveDeliveryState = (state: string | null | undefined) =>
  Boolean(state && ACTIVE_STATE_SET.has(state));
export const activeDeliveryWhere = () =>
  and(
    isNull(ticketTable.trashedAt),
    ne(ticketTable.state, "cancelled"),
    inArray(ticketTable.deliveryState, [...ACTIVE_DELIVERY_STATES]),
  );
export const preDeliveryWhere = () =>
  notInArray(ticketTable.deliveryState, ["delivering", "delivered"]);
export const isReviewReady = (r: { state: string; hasBlockingFindings: boolean }) =>
  r.state === "passed" || (r.state === "incomplete" && !r.hasBlockingFindings);
export const isVerificationCleanedUp = (v: {
  runnerID: string | null;
  actorState?: string | null | undefined;
}) => !v.runnerID && (!v.actorState || v.actorState === "stopped" || v.actorState === "failed");

export function createBoundedSet(max = 512) {
  const set = new Set<string>();
  return {
    has: (id: string) => set.has(id),
    add(id: string) {
      if (set.size >= max && !set.has(id)) set.delete(set.values().next().value as string);
      set.add(id);
    },
  };
}

export const prNum = (v: number | string | null | undefined): number | undefined => {
  if (v == null) return undefined;
  const n = typeof v === "string" && /^[1-9]\d*$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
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
  const [row] = await db
    .select({ count: query<number>`count(*)::int` })
    .from(verification)
    .where(
      and(
        eq(verification.ticketId, ticketID),
        or(eq(verification.state, "failed"), eq(verification.reviewState, "changes-requested")),
      ),
    );
  return Number(row?.count ?? 0);
}

export type DiagnosisMeta = {
  kind?: DeliveryView["verificationFailureKind"];
  runtimeAttemptId?: string;
  jobs?: Array<{ id?: number; name?: string; stepName?: string; output?: string }>;
  receipt?: {
    jobs?: Array<{
      id?: number;
      name?: string;
      status?: VerificationJobView["status"];
      steps?: Array<{
        number?: number;
        name?: string;
        status?: VerificationJobView["status"];
      }>;
    }>;
  };
} | null;

type ReviewResultShape = {
  summary?: string | null;
  ui?: DeliveryView["reviewUi"] | null;
  criteria?: DeliveryView["reviewCriteria"] | null;
  findings?: DeliveryView["reviewFindings"] | null;
} | null;

export const makeReviewSummary = (
  id: string,
  state: "pending" | "running" | "passed" | "changes-requested" | "incomplete",
  rawResult: unknown,
) => {
  const result = (rawResult ?? null) as ReviewResultShape;
  return {
    id,
    state,
    result,
    hasBlockingFindings: Boolean(result?.findings?.some((f) => f.severity === "blocking")),
  };
};

export type DeliveryState = NonNullable<Awaited<ReturnType<typeof loadDeliveryState>>>;

export async function loadDeliveryState(db: DbExecutor, ticketID: string) {
  const [r] = await db.execute<{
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
    verActorState: WorkspaceState | null;
    revId: string | null;
    revState: "pending" | "running" | "passed" | "changes-requested" | "incomplete" | null;
    revResult: unknown;
  }>(query`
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
      v.runner_id::text AS "verRunnerID", vw.actor_name AS "verActorName", vw.state AS "verActorState",
      v.review_id AS "revId", v.review_state AS "revState", v.review_result AS "revResult"
    FROM kabiro.ticket t
    JOIN kabiro.project p ON p.id=t.project_id
    LEFT JOIN kabiro.workspace w ON w.ticket_id=t.id AND w.kind='ticket'
    LEFT JOIN LATERAL (
      SELECT id, commit_sha, state, summary, diagnosis, action_run_url, runner_id,
        review_id, review_state, review_result
      FROM kabiro.verification WHERE ticket_id=t.id AND commit_sha=t.head_sha
      ORDER BY created_at DESC LIMIT 1
    ) v ON t.head_sha IS NOT NULL
    LEFT JOIN kabiro.workspace vw ON vw.id=v.id
    WHERE t.id=${ticketID} AND t.branch_name IS NOT NULL LIMIT 1`);
  if (!r) return null;
  const activeRun = activeRuns.byChange(ticketID) ?? null;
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
      r.revId && r.revState ? makeReviewSummary(r.revId, r.revState, r.revResult) : null,
  };
}

export function nextDeliveryAction(s: DeliveryState): "cancel" | "noop" | "verify-and-review" {
  if (s.trashed || s.ticketState === "cancelled" || s.deliveryState === null) return "cancel";
  if (
    !s.commitSHA ||
    ["failed", "stopped", "delivered", "delivering"].includes(s.deliveryState) ||
    (s.activeRun && s.activeRun.kind !== "review") ||
    (s.latestReview?.state === "incomplete" &&
      (s.latestReview.hasBlockingFindings || s.deliveryState === "ready"))
  )
    return "noop";
  return "verify-and-review";
}

export class IneligibleCommitError extends Error {}

export function assertReadyForDelivery(
  s: DeliveryState | null,
  params: { commitSHA: string; baseSHA: string },
) {
  const [v, r] = [s?.verification, s?.latestReview];
  if (
    !s ||
    !v ||
    v.commitSHA !== params.commitSHA ||
    v.state !== "succeeded" ||
    !r ||
    !isReviewReady(r) ||
    s.baseSHA !== params.baseSHA
  )
    throw new IneligibleCommitError();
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
    !isActiveDeliveryState(s.deliveryState) ||
    s.commitSHA !== v.commitSHA
  )
    throw new CommandError(
      "conflict",
      "Wait for the current implementation to finish before delivery.",
    );
  return { id: v.id, commitSHA: v.commitSHA, reviewID: r.id };
}

export const listReconcilableChanges = (db: DbExecutor) =>
  db
    .selectDistinct({
      id: ticketTable.id,
      projectID: ticketTable.projectId,
      createdAt: ticketTable.createdAt,
    })
    .from(ticketTable)
    .where(
      or(
        exists(
          db
            .select({ one: query`1` })
            .from(verification)
            .leftJoin(workspace, eq(workspace.id, verification.id))
            .where(
              and(
                eq(verification.ticketId, ticketTable.id),
                or(
                  isNotNull(verification.runnerId),
                  inArray(workspace.state, ["starting", "ready"]),
                ),
              ),
            ),
        ),
        and(
          isNotNull(ticketTable.branchName),
          isNotNull(ticketTable.headSha),
          activeDeliveryWhere(),
        ),
      ),
    )
    .orderBy(asc(ticketTable.createdAt), asc(ticketTable.id));

const jobStatus = (v: unknown): VerificationJobView["status"] =>
  typeof v === "string" && JOB_STATUSES.has(v as VerificationJobView["status"])
    ? (v as VerificationJobView["status"])
    : "unknown";

export function extractVerificationJobs(
  diagnosis: DiagnosisMeta | null | undefined,
): VerificationJobView[] | undefined {
  const failuresById = new Map<number, { stepName?: string; output?: string }>();
  for (const raw of diagnosis?.jobs ?? [])
    if (typeof raw.id === "number" && raw.id > 0)
      failuresById.set(raw.id, {
        ...(raw.stepName ? { stepName: raw.stepName } : {}),
        ...(raw.output ? { output: raw.output } : {}),
      });
  if (diagnosis?.receipt?.jobs?.length) {
    const fromReceipt = diagnosis.receipt.jobs.flatMap((raw): VerificationJobView[] => {
      if (typeof raw.id !== "number" || raw.id <= 0 || typeof raw.name !== "string" || !raw.name)
        return [];
      const fail = failuresById.get(raw.id);
      const steps = (raw.steps ?? []).flatMap((s) =>
        typeof s.number === "number" && typeof s.name === "string" && s.name.length > 0
          ? [{ number: s.number, name: s.name, status: jobStatus(s.status) }]
          : [],
      );
      return [
        {
          id: raw.id,
          name: raw.name,
          status: jobStatus(raw.status),
          steps,
          ...(fail?.stepName ? { failedStepName: fail.stepName } : {}),
          ...(fail?.output ? { failureOutput: fail.output } : {}),
        },
      ];
    });
    if (fromReceipt.length > 0) return fromReceipt;
  }
  const diagnosed = (diagnosis?.jobs ?? []).flatMap((raw): VerificationJobView[] =>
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

function toDeliverySummary(row: {
  id: string;
  projectId: string;
  ticketState: string;
  approvedRequirementRevisionId: string | null;
  branchName: string | null;
  baseSha: string | null;
  headSha: string | null;
  deliveryState: TicketDeliveryState | null;
  deliveryError: string | null;
  workspaceState: WorkspaceState | null;
  verificationState: VerificationState | null;
  verificationActorState: WorkspaceState | null;
}): TicketDeliverySummary {
  const run = activeRuns.byChange(row.id);
  const verificationState =
    row.verificationActorState === "failed" && ACTIVE_VER_STATES.has(row.verificationState ?? "")
      ? "failed"
      : (row.verificationState ?? undefined);
  const state =
    row.deliveryState && ["delivered", "delivering", "failed"].includes(row.deliveryState)
      ? row.deliveryState
      : row.ticketState === "cancelled" || !row.deliveryState
        ? "cancelled"
        : "active";
  return {
    id: row.id,
    projectId: row.projectId,
    branchName: row.branchName ?? "",
    baseSha: row.baseSha ?? "",
    state,
    ...(row.approvedRequirementRevisionId
      ? { approvedRequirementRevisionId: row.approvedRequirementRevisionId }
      : {}),
    ...(row.headSha ? { headSha: row.headSha } : {}),
    ...(row.deliveryState ? { deliveryState: row.deliveryState } : {}),
    ...(row.deliveryError ? { failure: row.deliveryError } : {}),
    ...(row.workspaceState ? { runtimeState: row.workspaceState } : {}),
    ...(verificationState ? { verificationState } : {}),
    ...(run
      ? {
          buildTurnState: "running" as const,
          buildTurnPurpose:
            run.kind === "review" ? ("review" as const) : ("implementation" as const),
        }
      : {}),
  };
}

export async function loadDeliverySummaries(
  db: Database["db"],
  filter?: SQL,
  listOrder = false,
): Promise<TicketDeliverySummary[]> {
  const vw = alias(workspace, "ver_workspace");
  const latestVer = db
    .select({
      state: verification.state,
      actorState: query<WorkspaceState | null>`${vw.state}`.as("actor_state"),
    })
    .from(verification)
    .leftJoin(vw, eq(vw.id, verification.id))
    .where(
      and(
        eq(verification.ticketId, ticketTable.id),
        eq(verification.commitSha, ticketTable.headSha),
      ),
    )
    .orderBy(desc(verification.createdAt))
    .limit(1)
    .as("latest_verification");

  const baseQuery = db
    .select({
      id: ticketTable.id,
      projectId: ticketTable.projectId,
      ticketState: ticketTable.state,
      approvedRequirementRevisionId: ticketTable.approvedRequirementRevisionId,
      branchName: ticketTable.branchName,
      baseSha: ticketTable.baseSha,
      headSha: ticketTable.headSha,
      deliveryState: ticketTable.deliveryState,
      deliveryError: ticketTable.deliveryError,
      workspaceState: workspace.state,
      verificationState: latestVer.state,
      verificationActorState: latestVer.actorState,
    })
    .from(ticketTable)
    .leftJoin(workspace, and(eq(workspace.ticketId, ticketTable.id), eq(workspace.kind, "ticket")))
    .leftJoinLateral(latestVer, query`true`)
    .where(
      filter ? and(isNotNull(ticketTable.branchName), filter) : isNotNull(ticketTable.branchName),
    );

  const rows = listOrder
    ? await baseQuery
        .orderBy(
          query`CASE WHEN ${inArray(ticketTable.deliveryState, [...ACTIVE_DELIVERY_STATES, "delivering"])} THEN 0 ELSE 1 END`,
          desc(ticketTable.createdAt),
        )
        .limit(200)
    : await baseQuery;

  return rows.map(toDeliverySummary);
}

const opt = <T>(v: T | null | undefined): T | undefined => (v == null ? undefined : v);

export function buildDeliveryView(s: DeliveryState): DeliveryView {
  const [v, r] = [s.verification, s.latestReview];
  const diag = v?.diagnosis ?? null;
  const active =
    !s.trashed && s.ticketState !== "cancelled" && isActiveDeliveryState(s.deliveryState);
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
    verificationJobs: extractVerificationJobs(diag),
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
    approvedAt:
      s.deliveredAt == null
        ? undefined
        : s.deliveredAt instanceof Date
          ? s.deliveredAt.toISOString()
          : s.deliveredAt,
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
