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
import {
  changeInvalidationEvents,
  notifyChangeById,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import {
  project,
  ticket as T,
  verification as V,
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
    isNull(T.trashedAt),
    ne(T.state, "cancelled"),
    inArray(T.deliveryState, [...ACTIVE_DELIVERY_STATES]),
  );
export const preDeliveryWhere = () => notInArray(T.deliveryState, ["delivering", "delivered"]);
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
export async function notifyIf<Row extends { id?: string; ticketId?: string }>(
  db: DbExecutor,
  rows: readonly Row[],
  ticketID?: string,
  options?: { releases?: boolean },
): Promise<Row | undefined> {
  const row = rows[0];
  const id = ticketID ?? row?.ticketId ?? row?.id;
  if (row && id) await notifyChangeById(db, id, options);
  return row;
}
export const patchTicket = (
  db: DbExecutor,
  where: SQL | undefined,
  set: Record<string, unknown>,
  ticketID?: string,
) =>
  db
    .update(T)
    .set({ ...set, updatedAt: query`now()` })
    .where(where)
    .returning({ id: T.id })
    .then((r) => notifyIf(db, r, ticketID));

export const patchVerification = (
  db: DbExecutor,
  where: SQL | undefined,
  set: Record<string, unknown>,
  ticketID?: string,
) =>
  db
    .update(V)
    .set({ ...set, updatedAt: query`now()` })
    .where(where)
    .returning({ id: V.id, ticketId: V.ticketId })
    .then((r) => notifyIf(db, r, ticketID));

export const notifyTicketAndChange = (
  tx: DbExecutor,
  projectId: string,
  ticketId: string,
  releases = false,
) =>
  notifyInvalidation(tx, [
    ...changeInvalidationEvents({
      projectId,
      changeId: ticketId,
      ticketId,
      ...(releases ? { releases: true } : {}),
    }),
    ...ticketInvalidationEvents({ projectId, ticketId, planning: true, conversation: true }),
  ]);

export const hasActiveAgentTurn = (ticketID: string): boolean =>
  activeRuns.hasActiveChange(ticketID);

export async function promptAutomaticRepair(
  db: DbExecutor,
  agent: Pick<AgentController, "prompt">,
  opts: {
    ticketID: string;
    verificationID: string;
    userID: string;
    commandID: string;
    promptText: string;
    column: "repairPromptedAt" | "reviewRepairPromptedAt";
    limitError: string;
    fromStates: readonly ("verifying" | "reviewing" | "ready")[];
  },
): Promise<boolean> {
  const [cnt] = await db
    .select({ count: query<number>`count(*)::int` })
    .from(V)
    .where(
      and(
        eq(V.ticketId, opts.ticketID),
        or(eq(V.state, "failed"), eq(V.reviewState, "changes-requested")),
      ),
    );
  if (Number(cnt?.count ?? 0) >= 3) throw new Error(opts.limitError);
  const [claimed] = await db
    .update(V)
    .set({ [opts.column]: query`now()`, updatedAt: query`now()` })
    .where(and(eq(V.id, opts.verificationID), isNull(V[opts.column])))
    .returning({ id: V.id });
  if (!claimed) return false;
  await agent.prompt(opts.ticketID, opts.promptText, opts.userID, opts.commandID, true);
  await db
    .update(T)
    .set({ deliveryState: "building", updatedAt: query`now()` })
    .where(and(eq(T.id, opts.ticketID), inArray(T.deliveryState, [...opts.fromStates])));
  await notifyChangeById(db, opts.ticketID);
  return true;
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
      steps?: Array<{ number?: number; name?: string; status?: VerificationJobView["status"] }>;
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

function latestVerificationSubquery(db: Database["db"]) {
  const vw = alias(workspace, "ver_workspace");
  return db
    .select({
      id: V.id,
      commitSha: V.commitSha,
      state: V.state,
      summary: V.summary,
      diagnosis: V.diagnosis,
      actionRunUrl: V.actionRunUrl,
      runnerId: query<string | null>`${V.runnerId}::text`.as("ver_runner_id"),
      actorName: query<string | null>`${vw.actorName}`.as("ver_actor_name"),
      actorState: query<WorkspaceState | null>`${vw.state}`.as("ver_actor_state"),
      reviewId: V.reviewId,
      reviewState: V.reviewState,
      reviewResult: V.reviewResult,
    })
    .from(V)
    .leftJoin(vw, eq(vw.id, V.id))
    .where(and(eq(V.ticketId, T.id), eq(V.commitSha, T.headSha)))
    .orderBy(desc(V.createdAt))
    .limit(1)
    .as("latest_verification");
}

export type DeliveryState = NonNullable<Awaited<ReturnType<typeof loadDeliveryState>>>;

export async function loadDeliveryState(db: Database["db"], ticketID: string) {
  const lv = latestVerificationSubquery(db);
  const [r] = await db
    .select({
      id: T.id,
      projectID: T.projectId,
      title: T.title,
      description: T.description,
      ticketState: T.state,
      trashed: query<boolean>`(${T.trashedAt} IS NOT NULL)`,
      userID: T.createdBy,
      branchName: T.branchName,
      baseSHA: T.baseSha,
      commitSHA: T.headSha,
      prNumber: T.prNumber,
      prUrl: T.prUrl,
      mergeSha: T.mergeSha,
      deliveryState: T.deliveryState,
      deliveryError: T.deliveryError,
      deliveredAt: T.deliveredAt,
      repositoryURL: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
      workspaceID: workspace.id,
      workspaceState: workspace.state,
      openReviewThreads: query<number>`(SELECT count(*)::int FROM kabiro.review_feedback rf WHERE rf.ticket_id=${T.id} AND rf.kind='thread' AND rf.state<>'resolved')`,
      verId: lv.id,
      verCommitSHA: lv.commitSha,
      verState: lv.state,
      verSummary: lv.summary,
      verDiagnosis: lv.diagnosis,
      verActionRunUrl: lv.actionRunUrl,
      verRunnerID: lv.runnerId,
      verActorName: lv.actorName,
      verActorState: lv.actorState,
      revId: lv.reviewId,
      revState: lv.reviewState,
      revResult: lv.reviewResult,
    })
    .from(T)
    .innerJoin(project, eq(project.id, T.projectId))
    .leftJoin(workspace, and(eq(workspace.ticketId, T.id), eq(workspace.kind, "ticket")))
    .leftJoinLateral(lv, query`true`)
    .where(and(eq(T.id, ticketID), isNotNull(T.branchName)))
    .limit(1);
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

const isActorFailed = (
  verState: string | null | undefined,
  actorState: WorkspaceState | null | undefined,
) => actorState === "failed" && ACTIVE_VER_STATES.has(verState ?? "");

function toSummary(row: {
  id: string;
  projectId: string;
  ticketState: string;
  branchName: string | null;
  baseSha: string | null;
  headSha: string | null;
  deliveryState: TicketDeliverySummary["deliveryState"] | null;
  deliveryError: string | null;
  workspaceState: WorkspaceState | null;
  verificationState: string | null;
  verificationActorState: WorkspaceState | null;
}): TicketDeliverySummary {
  const run = activeRuns.byChange(row.id);
  const verState = isActorFailed(row.verificationState, row.verificationActorState)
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
    ...(row.headSha ? { headSha: row.headSha } : {}),
    ...(row.deliveryState ? { deliveryState: row.deliveryState } : {}),
    ...(row.deliveryError ? { failure: row.deliveryError } : {}),
    ...(row.workspaceState ? { runtimeState: row.workspaceState } : {}),
    ...(verState ? { verificationState: verState } : {}),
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
  const lv = latestVerificationSubquery(db);
  const q = db
    .select({
      id: T.id,
      projectId: T.projectId,
      ticketState: T.state,
      branchName: T.branchName,
      baseSha: T.baseSha,
      headSha: T.headSha,
      deliveryState: T.deliveryState,
      deliveryError: T.deliveryError,
      workspaceState: workspace.state,
      verificationState: lv.state,
      verificationActorState: lv.actorState,
    })
    .from(T)
    .leftJoin(workspace, and(eq(workspace.ticketId, T.id), eq(workspace.kind, "ticket")))
    .leftJoinLateral(lv, query`true`)
    .where(filter ? and(isNotNull(T.branchName), filter) : isNotNull(T.branchName));
  const rows = listOrder
    ? await q
        .orderBy(
          query`CASE WHEN ${inArray(T.deliveryState, [...ACTIVE_DELIVERY_STATES, "delivering"])} THEN 0 ELSE 1 END`,
          desc(T.createdAt),
        )
        .limit(200)
    : await q;
  return rows.map(toSummary);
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

export function checkReadyForDelivery(
  s: DeliveryState | null,
  params: { commitSHA: string; baseSHA: string },
): boolean {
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
    return false;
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
  return true;
}

export const listReconcilableChanges = (db: DbExecutor) =>
  db
    .selectDistinct({ id: T.id, projectID: T.projectId, createdAt: T.createdAt })
    .from(T)
    .where(
      or(
        exists(
          db
            .select({ one: query`1` })
            .from(V)
            .leftJoin(workspace, eq(workspace.id, V.id))
            .where(
              and(
                eq(V.ticketId, T.id),
                or(isNotNull(V.runnerId), inArray(workspace.state, ["starting", "ready"])),
              ),
            ),
        ),
        and(isNotNull(T.branchName), isNotNull(T.headSha), activeDeliveryWhere()),
      ),
    )
    .orderBy(asc(T.createdAt), asc(T.id));

const jobStatus = (v: unknown): VerificationJobView["status"] =>
  typeof v === "string" && JOB_STATUSES.has(v as VerificationJobView["status"])
    ? (v as VerificationJobView["status"])
    : "unknown";

export function extractVerificationJobs(
  diagnosis: DiagnosisMeta | null | undefined,
): VerificationJobView[] | undefined {
  const failures = new Map(
    (diagnosis?.jobs ?? [])
      .filter(
        (r): r is { id: number; name?: string; stepName?: string; output?: string } =>
          typeof r.id === "number" && r.id > 0,
      )
      .map((r) => [r.id, r]),
  );
  const receipt = (diagnosis?.receipt?.jobs ?? []).flatMap((r): VerificationJobView[] => {
    if (typeof r.id !== "number" || r.id <= 0 || !r.name) return [];
    const f = failures.get(r.id);
    return [
      {
        id: r.id,
        name: r.name,
        status: jobStatus(r.status),
        steps: (r.steps ?? []).flatMap((s) =>
          typeof s.number === "number" && s.name
            ? [{ number: s.number, name: s.name, status: jobStatus(s.status) }]
            : [],
        ),
        ...(f?.stepName ? { failedStepName: f.stepName } : {}),
        ...(f?.output ? { failureOutput: f.output } : {}),
      },
    ];
  });
  if (receipt.length) return receipt;
  const diagnosed = (diagnosis?.jobs ?? []).flatMap((r): VerificationJobView[] =>
    typeof r.id === "number" && r.id > 0 && r.name
      ? [
          {
            id: r.id,
            name: r.name,
            status: "failure",
            steps: r.stepName ? [{ number: 1, name: r.stepName, status: "failure" }] : [],
            ...(r.stepName ? { failedStepName: r.stepName } : {}),
            ...(r.output ? { failureOutput: r.output } : {}),
          },
        ]
      : [],
  );
  return diagnosed.length ? diagnosed : undefined;
}

const opt = <T>(v: T | null | undefined): T | undefined => (v == null ? undefined : v);

export function buildDeliveryView(s: DeliveryState): DeliveryView {
  const [v, r] = [s.verification, s.latestReview];
  const diag = v?.diagnosis ?? null;
  const active =
    !s.trashed && s.ticketState !== "cancelled" && isActiveDeliveryState(s.deliveryState);
  const failedActor = isActorFailed(v?.state, v?.actorState);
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
    approvedAt: s.deliveredAt?.toISOString(),
    mergeState: s.mergeSha ? "succeeded" : s.deliveryState === "delivering" ? "pending" : undefined,
    mergedCommitSha: opt(s.mergeSha),
    promotionState: s.deliveryState === "delivered" ? "succeeded" : undefined,
  };
}

export const getDeliveryView = async (
  database: Database,
  ticketID: string,
): Promise<DeliveryView | null> => {
  const state = await loadDeliveryState(database.db, ticketID);
  return state ? buildDeliveryView(state) : null;
};
