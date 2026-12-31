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
  reviewFeedback as RF,
  reviewMedia as RM,
  ticket as T,
  verification as V,
  workspace,
} from "#db/schema";
import type { VerificationDiagnosis, VerificationReceipt } from "#domain/agent-execution";
import {
  type BlastRadius,
  detectScopeOverlaps,
  mergeBlastRadius,
  type ScopeOverlapPeer,
} from "#domain/review";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { loadTicketRunReceipt } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import {
  observeWorkspaceComputes,
  type RequestActorLister,
  WORKSPACE_SUMMARY_COLUMNS,
  type WorkspaceActorRow,
} from "../runtime/actor-lifecycle";
import type { RuntimeAttempt } from "../runtime/contracts";
import type { DeliveryView, TicketDeliverySummary, VerificationJobView } from "./contracts";
import type { createChangeIntegration } from "./integration";

export type Database = ReturnType<typeof createDatabase>;
export type ForgeClient = ReturnType<typeof createForgejoClient>;
export type DeliveryIntegration = Pick<ReturnType<typeof createChangeIntegration>, "reconcile">;
export type RuntimeController = {
  startVerification(verificationID: string, userID: string): Promise<RuntimeAttempt | null>;
  ensureStaging?(
    projectID: string,
    userID: string,
    options?: { revision?: string | undefined },
  ): Promise<RuntimeAttempt | null>;
  retireTicketWorkspace(workspaceID: string): Promise<void>;
  stop(attemptID: string): Promise<RuntimeAttempt | null>;
};
export type AgentController = {
  start?(ticketID: string, userID: string): Promise<unknown>;
  review?(
    ticketID: string,
    reviewID: string,
    userID: string,
    changedFiles?: string,
  ): Promise<unknown>;
  prompt(
    ticketID: string,
    text: string,
    userID: string,
    commandID: string,
    repair?: boolean,
  ): Promise<unknown>;
};

const ACTIVE_VER_STATES = new Set(["pending", "runner-starting", "running"]);

export const activeDeliveryWhere = () =>
  and(
    isNull(T.trashedAt),
    ne(T.state, "cancelled"),
    isNotNull(T.branchName),
    isNull(T.mergeSha),
    isNull(T.deliveredAt),
    isNull(T.deliveryApproval),
    isNull(T.codingStoppedAt),
    isNull(T.humanControl),
  );
export const preDeliveryWhere = () =>
  and(isNull(T.mergeSha), isNull(T.deliveredAt), isNull(T.deliveryApproval));
export const queuedDeliveryWhere = () =>
  and(
    isNull(T.trashedAt),
    ne(T.state, "cancelled"),
    isNotNull(T.branchName),
    isNull(T.mergeSha),
    isNull(T.deliveredAt),
    isNotNull(T.deliveryApproval),
    isNotNull(T.deliveryQueuedAt),
    isNull(T.codingStoppedAt),
  );
export const isReviewReady = (r: { state: string; hasBlockingFindings: boolean }) =>
  r.state === "passed" || (r.state === "incomplete" && !r.hasBlockingFindings);

export function isAutoQueueEligible(input: {
  verificationState?: string | null | undefined;
  reviewState?: string | null | undefined;
  blastRadius?: BlastRadius | null | undefined;
  hasDeterministicBlastRadius?: boolean | undefined;
  openReviewThreads: number;
  hasActiveTurn: boolean;
  alreadyQueued: boolean;
  humanReviewRequired: boolean;
  policyAllowsAutoQueue: boolean;
}): boolean {
  return (
    input.policyAllowsAutoQueue &&
    !input.alreadyQueued &&
    !input.hasActiveTurn &&
    !input.humanReviewRequired &&
    input.openReviewThreads === 0 &&
    input.verificationState === "succeeded" &&
    input.reviewState === "passed" &&
    input.hasDeterministicBlastRadius !== false &&
    input.blastRadius === "low"
  );
}
export const isVerificationCleanedUp = (v: {
  runnerID: string | null;
  actorState?: string | null | undefined;
}) => !v.runnerID && (!v.actorState || v.actorState === "stopped" || v.actorState === "failed");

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
  },
): Promise<boolean> {
  const [cnt] = await db
    .select({ count: query<number>`count(*)::int` })
    .from(V)
    .where(
      and(
        eq(V.ticketId, opts.ticketID),
        ne(V.id, opts.verificationID),
        or(isNotNull(V.repairPromptedAt), eq(V.reviewState, "changes-requested")),
      ),
    );
  if (Number(cnt?.count ?? 0) >= 2) throw new Error(opts.limitError);
  const [claimed] = await db
    .update(V)
    .set({ [opts.column]: query`now()`, updatedAt: query`now()` })
    .where(and(eq(V.id, opts.verificationID), isNull(V[opts.column])))
    .returning({ id: V.id });
  if (!claimed) return false;
  await agent.prompt(opts.ticketID, opts.promptText, opts.userID, opts.commandID, true);
  await notifyChangeById(db, opts.ticketID);
  return true;
}

type DiagnosisMeta =
  (Partial<VerificationDiagnosis> & { receipt?: Pick<VerificationReceipt, "jobs"> }) | null;

type ReviewResultShape = {
  summary?: string | null;
  blastRadius?: BlastRadius | null;
  criteria?: DeliveryView["reviewCriteria"] | null;
  findings?: DeliveryView["reviewFindings"] | null;
  safetyProof?: DeliveryView["reviewSafetyProof"] | null;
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

export const verificationColumns = {
  id: V.id,
  commitSHA: V.commitSha,
  actionRunID: V.actionRunId,
  cancelledAt: V.cancelledAt,
  executionError: V.executionError,
  runnerID: query<string | null>`${V.runnerId}::text`.as("ver_runner_id"),
  runnerUUID: V.runnerUuid,
  runnerToken: V.runnerToken,
  reviewId: V.reviewId,
  reviewState: V.reviewState,
  reviewResult: V.reviewResult,
  reviewScenarios: V.reviewScenarios,
  changedFiles: V.changedFiles,
  blastRadius: V.blastRadius,
};

const verificationSummaryColumns = {
  id: V.id,
  commitSHA: V.commitSha,
  actionRunID: V.actionRunId,
  cancelledAt: V.cancelledAt,
  executionError: V.executionError,
  runnerID: query<string | null>`${V.runnerId}::text`.as("ver_runner_id"),
  runnerUUID: V.runnerUuid,
  runnerToken: V.runnerToken,
  reviewId: V.reviewId,
  reviewState: V.reviewState,
  reviewResult:
    query<unknown>`CASE WHEN ${V.reviewResult} IS NULL THEN NULL ELSE jsonb_build_object('blastRadius', ${V.reviewResult}->>'blastRadius') END`.as(
      "ver_review_summary",
    ),
  reviewScenarios: query<Array<Record<string, unknown>>>`'[]'::jsonb`.as("ver_review_scenarios"),
  changedFiles: V.changedFiles,
  blastRadius: V.blastRadius,
};

export async function observeCandidateChecks(
  forge: Pick<ForgeClient, "listActionRuns" | "readVerificationEvidence"> &
    Partial<Pick<ForgeClient, "getActionRun">>,
  repositoryURL: string,
  candidate: {
    commitSHA: string;
    actionRunID: number | null;
    cancelledAt?: Date | null;
    executionError?: string | null;
    completedAt?: Date | null;
  },
  listed?: Awaited<ReturnType<ForgeClient["listActionRuns"]>>,
  exactLookup = true,
) {
  const run = await findVerificationRun(forge, repositoryURL, candidate, listed, exactLookup);
  const repo = run ? forgeRepositoryFromURL(repositoryURL) : null;
  let state = candidate.cancelledAt
    ? "cancelled"
    : candidate.executionError
      ? "failed"
      : ({
          success: "succeeded",
          failure: "failed",
          cancelled: "failed",
          skipped: "failed",
          running: "running",
        }[run?.status ?? ""] ?? "pending");
  const evidence =
    run && repo && !listed && !candidate.cancelledAt && !candidate.executionError
      ? await forge.readVerificationEvidence(repo, run, candidate.commitSHA)
      : null;
  const receipt = evidence?.receipt ?? null;
  const failure = candidate.executionError ? null : (evidence?.diagnosis ?? null);
  if (state === "succeeded" && receipt && (receipt.status !== "success" || !receipt.complete))
    state = "pending";
  const diagnosis: DiagnosisMeta = candidate.executionError
    ? { kind: "execution-failed", jobs: [] }
    : receipt
      ? { ...failure, receipt }
      : null;
  return {
    state,
    run,
    diagnosis,
    failure: candidate.executionError
      ? { kind: "execution-failed" as const, summary: candidate.executionError, jobs: [] }
      : failure,
    summary:
      candidate.executionError ??
      (diagnosis && "summary" in diagnosis
        ? String(diagnosis.summary)
        : state === "succeeded"
          ? "CI checks passed."
          : null),
    actionRunUrl: run?.url ?? null,
  };
}

async function findVerificationRun(
  forge: Pick<ForgeClient, "listActionRuns"> & Partial<Pick<ForgeClient, "getActionRun">>,
  repositoryURL: string,
  candidate: {
    commitSHA: string;
    actionRunID: number | null;
    completedAt?: Date | null;
    cancelledAt?: Date | null;
    executionError?: string | null;
  },
  listed?: Awaited<ReturnType<ForgeClient["listActionRuns"]>>,
  exactLookup = true,
) {
  exactLookup =
    exactLookup &&
    !candidate.cancelledAt &&
    !candidate.executionError &&
    (listed === undefined || candidate.completedAt == null);
  let repo: ReturnType<typeof forgeRepositoryFromURL>;
  try {
    repo = forgeRepositoryFromURL(repositoryURL);
  } catch {
    return undefined;
  }
  const matches = (run: Awaited<ReturnType<ForgeClient["listActionRuns"]>>[number]) =>
    run.commitSha === candidate.commitSHA &&
    run.workflowID === "kabiro-verification.yml" &&
    run.event === "pull_request" &&
    (candidate.actionRunID == null || run.id === candidate.actionRunID);
  if (!listed && exactLookup && candidate.actionRunID != null && forge.getActionRun) {
    const exact = await forge.getActionRun(repo, candidate.actionRunID).catch(() => null);
    return exact && matches(exact) ? exact : undefined;
  }
  const runs = listed ?? (await forge.listActionRuns(repo, candidate.commitSHA).catch(() => []));
  const run = runs.find(matches);
  if (run || !exactLookup || candidate.actionRunID == null || !forge.getActionRun) return run;
  const exact = await forge.getActionRun(repo, candidate.actionRunID).catch(() => null);
  return exact && matches(exact) ? exact : undefined;
}

export type DeliveryState = NonNullable<Awaited<ReturnType<typeof loadDeliveryState>>>;

/** Presentation only: never persisted or used as a cross-system command claim. */
export function projectDeliveryStatus(s: {
  branchName: string | null;
  ticketState: string;
  trashed: boolean;
  mergeSha: string | null;
  deliveredAt: Date | null;
  commitSHA: string | null;
  baseSHA: string | null;
  codingAdmission: { kind: string } | null;
  codingStoppedAt: Date | null;
  humanControl?: { userId: string } | null | undefined;
  deliveryApproval: { commitSha: string; baseSha: string } | null;
  deliveryError: string | null;
  queuePosition?: number | null | undefined;
  verification: { state: string } | null;
  latestReview: { state: string; hasBlockingFindings: boolean } | null;
}): NonNullable<TicketDeliverySummary["deliveryState"]> | null {
  if (s.mergeSha && s.deliveredAt) return "delivered";
  if (s.deliveryApproval && s.deliveryApproval.commitSha === s.commitSHA) {
    if (s.queuePosition != null && s.queuePosition > 1) return "queued";
    return "delivering";
  }
  if (s.trashed || s.ticketState === "cancelled" || !s.branchName) return null;
  if (s.codingAdmission) return s.codingAdmission.kind === "review" ? "reviewing" : "building";
  if (s.humanControl) return "building";
  if (s.codingStoppedAt) return "stopped";
  if (s.deliveryError) return "failed";
  if (!s.commitSHA) return "building";
  if (s.verification?.state !== "succeeded") return "verifying";
  return s.latestReview && isReviewReady(s.latestReview) ? "ready" : "reviewing";
}

export async function loadDeliveryState(
  db: Database["db"],
  ticketID: string,
  forge: ForgeClient,
  options?: {
    includeOverlaps?: boolean | undefined;
    includeReceipt?: boolean | undefined;
    includeMedia?: boolean | undefined;
  },
) {
  return (
    (
      await loadDeliveryStates(db, forge, eq(T.id, ticketID), {
        listOrder: false,
        evidence: true,
        includeOverlaps: options?.includeOverlaps ?? false,
        includeReceipt: options?.includeReceipt ?? false,
        includeMedia: options?.includeMedia ?? false,
      })
    )[0] ?? null
  );
}

const vw = alias(workspace, "verification_actor");
const verificationActorFields = (evidence: boolean) => ({
  id: evidence ? vw.id : query<string | null>`NULL`,
  projectID: evidence ? vw.projectId : query<string>`NULL`,
  ownerUserID: evidence ? vw.ownerUserId : query<string | null>`NULL`,
  ticketID: evidence ? vw.ticketId : query<string | null>`NULL`,
  branch: evidence ? vw.branch : query<string>`NULL`,
  kind: evidence ? vw.kind : query<typeof workspace.$inferSelect.kind>`NULL`,
  revision: evidence ? vw.revision : query<string>`NULL`,
  atespace: evidence ? vw.atespace : query<string>`NULL`,
  actorName: evidence ? vw.actorName : query<string>`NULL`,
  actorUID: evidence ? vw.actorUid : query<string | null>`NULL`,
  createdAt: evidence ? vw.createdAt : query<Date>`NULL`,
  updatedAt: evidence ? vw.updatedAt : query<Date>`NULL`,
});

async function loadDeliveryStates(
  db: Database["db"],
  forge: ForgeClient,
  filter?: SQL,
  options: {
    listOrder?: boolean | undefined;
    evidence?: boolean | undefined;
    signal?: AbortSignal | undefined;
    includeOverlaps?: boolean | undefined;
    includeReceipt?: boolean | undefined;
    includeMedia?: boolean | undefined;
    actorControl?: RequestActorLister | undefined;
  } = {},
) {
  const {
    listOrder = false,
    evidence = true,
    signal,
    includeOverlaps = !evidence,
    includeReceipt = false,
    includeMedia = !evidence,
    actorControl,
  } = options;
  const base = db
    .select({
      id: T.id,
      projectID: T.projectId,
      title: T.title,
      description: evidence ? T.description : query<string>`''`,
      ticketState: T.state,
      trashed: query<boolean>`(${T.trashedAt} IS NOT NULL)`,
      userID: T.createdBy,
      branchName: T.branchName,
      baseSHA: T.baseSha,
      commitSHA: T.headSha,
      prNumber: T.prNumber,
      mergeSha: T.mergeSha,
      deliveryApproval: T.deliveryApproval,
      carriedApproval: T.carriedApproval,
      requirementApprovedAt: T.requirementApprovedAt,
      deliveryQueuedAt: T.deliveryQueuedAt,
      humanReviewRequired: T.humanReviewRequired,
      codingStoppedAt: T.codingStoppedAt,
      codingAdmission: T.codingAdmission,
      humanControl: T.humanControl,
      deliveryError: T.deliveryError,
      deliveredAt: T.deliveredAt,
      repositoryURL: project.repositoryUrl,
      defaultBranch: project.defaultBranch,
      workspace: WORKSPACE_SUMMARY_COLUMNS,
      candidate: evidence ? verificationColumns : verificationSummaryColumns,
      candidateCompletedAt: V.completedAt,
      verificationActor: verificationActorFields(evidence),
    })
    .from(T)
    .innerJoin(project, eq(project.id, T.projectId))
    .leftJoin(workspace, and(eq(workspace.ticketId, T.id), eq(workspace.kind, "ticket")))
    .leftJoin(V, and(eq(V.ticketId, T.id), eq(V.commitSha, T.headSha)))
    .where(and(isNotNull(T.branchName), filter))
    .$dynamic();
  const q = evidence ? base.leftJoin(vw, eq(vw.id, V.id)) : base;
  const rows = listOrder
    ? await q
        .orderBy(
          query`CASE WHEN ${T.mergeSha} IS NULL AND ${T.codingStoppedAt} IS NULL THEN 0 ELSE 1 END`,
          desc(T.createdAt),
        )
        .limit(200)
    : await q.limit(200);
  const runsByRepository = new Map<string, Awaited<ReturnType<ForgeClient["listActionRuns"]>>>();
  const projectIDs = [...new Set(rows.map((r) => r.projectID))];
  const queuePositions = new Map<string, number>();
  const scopeOverlapsByTicket = new Map<string, ScopeOverlapPeer[]>();
  const ticketIDs = rows.map((r) => r.id);
  const mediaMatches = rows.flatMap((r) =>
    r.commitSHA ? [and(eq(RM.ticketId, r.id), eq(RM.commitSha, r.commitSHA))] : [],
  );
  const hasQueued = rows.some((r) => r.deliveryApproval && !r.mergeSha);
  const [openRows, mediaRows, queuedRows, overlapRows, computes] = await Promise.all([
    ticketIDs.length
      ? db
          .select({ ticketId: RF.ticketId, count: query<number>`count(*)::int` })
          .from(RF)
          .where(and(inArray(RF.ticketId, ticketIDs), ne(RF.state, "resolved")))
          .groupBy(RF.ticketId)
      : Promise.resolve([]),
    includeMedia && mediaMatches.length
      ? db
          .selectDistinctOn([RM.ticketId, RM.commitSha], {
            ticketId: RM.ticketId,
            commitSha: RM.commitSha,
            id: RM.id,
          })
          .from(RM)
          .where(and(isNotNull(RM.reviewId), or(...mediaMatches)))
          .orderBy(RM.ticketId, RM.commitSha, desc(RM.createdAt), desc(RM.id))
      : Promise.resolve([]),
    hasQueued
      ? db
          .select({ id: T.id, projectID: T.projectId })
          .from(T)
          .where(
            and(
              inArray(T.projectId, projectIDs),
              isNotNull(T.deliveryApproval),
              isNotNull(T.deliveryQueuedAt),
              isNull(T.mergeSha),
              isNull(T.trashedAt),
              ne(T.state, "cancelled"),
            ),
          )
          .orderBy(asc(T.deliveryQueuedAt), asc(T.createdAt), asc(T.id))
      : Promise.resolve([]),
    includeOverlaps && projectIDs.length
      ? db
          .select({
            id: T.id,
            projectID: T.projectId,
            title: T.title,
            changedFiles: V.changedFiles,
          })
          .from(T)
          .innerJoin(V, and(eq(V.ticketId, T.id), eq(V.commitSha, T.headSha)))
          .where(
            and(
              inArray(T.projectId, projectIDs),
              isNotNull(T.branchName),
              isNotNull(V.changedFiles),
              isNull(T.mergeSha),
              isNull(T.deliveredAt),
              isNull(T.trashedAt),
              ne(T.state, "cancelled"),
            ),
          )
          .limit(100)
      : Promise.resolve([]),
    observeWorkspaceComputes(
      rows.flatMap((r) => [
        ...(r.workspace ? [r.workspace] : []),
        ...(evidence && r.verificationActor?.id ? [r.verificationActor as WorkspaceActorRow] : []),
      ]),
      actorControl,
      signal,
    ),
    !evidence
      ? runBounded(
          [
            ...new Set(
              rows.filter((r) => !(r.mergeSha && r.deliveredAt)).map((r) => r.repositoryURL),
            ),
          ],
          4,
          async (url) => {
            runsByRepository.set(
              url,
              await Promise.resolve()
                .then(() => forge.listActionRuns(forgeRepositoryFromURL(url)))
                .catch(() => []),
            );
          },
        )
      : Promise.resolve(),
  ]);
  const openThreads = new Map(openRows.map((r) => [r.ticketId, r.count]));
  const evidenceMedia = new Map(mediaRows.map((r) => [`${r.ticketId}:${r.commitSha}`, r.id]));
  const countsByProject = new Map<string, number>();
  for (const qRow of queuedRows) {
    const next = (countsByProject.get(qRow.projectID) ?? 0) + 1;
    countsByProject.set(qRow.projectID, next);
    queuePositions.set(qRow.id, next);
  }
  if (overlapRows.length >= 2) {
    for (const pid of projectIDs) {
      const peers = overlapRows
        .filter(
          (p) => p.projectID === pid && Array.isArray(p.changedFiles) && p.changedFiles.length,
        )
        .map((p) => ({
          id: p.id,
          title: p.title,
          files: p.changedFiles as string[],
        }));
      if (peers.length < 2) continue;
      for (const [tid, list] of detectScopeOverlaps(peers)) scopeOverlapsByTicket.set(tid, list);
    }
  }
  const loadPull = (r: (typeof rows)[number]) =>
    evidence && r.branchName
      ? Promise.resolve()
          .then(() =>
            forge.getPullRequest(
              forgeRepositoryFromURL(r.repositoryURL),
              r.defaultBranch,
              r.branchName ?? "",
            ),
          )
          .catch(() => null)
      : null;

  const resolveBlast = (
    deterministic: BlastRadius | null | undefined,
    latestReview: ReturnType<typeof makeReviewSummary> | null,
  ): BlastRadius | undefined => {
    const reported = latestReview?.result?.blastRadius ?? undefined;
    return deterministic ? mergeBlastRadius(deterministic, reported) : reported;
  };
  const loadChecks = (r: (typeof rows)[number]) =>
    r.candidate && (evidence || !(r.mergeSha && r.deliveredAt))
      ? observeCandidateChecks(
          forge,
          r.repositoryURL,
          { ...r.candidate, completedAt: r.candidateCompletedAt },
          runsByRepository.get(r.repositoryURL),
          evidence || !r.mergeSha,
        )
      : null;
  const projectState = async (r: (typeof rows)[number]) => {
    const [compute, verCompute, checks, pull, runReceipt] = await Promise.all([
      r.workspace ? computes.get(r.workspace.id) : null,
      evidence && r.verificationActor?.id ? computes.get(r.verificationActor.id) : null,
      loadChecks(r),
      loadPull(r),
      includeReceipt ? loadTicketRunReceipt(db, r.id).catch(() => null) : null,
    ]);
    const activeRun = activeRuns.byChange(r.id) ?? null;
    const latestReview =
      r.candidate?.reviewId && r.candidate.reviewState
        ? makeReviewSummary(r.candidate.reviewId, r.candidate.reviewState, r.candidate.reviewResult)
        : null;
    const result = {
      ...r,
      openReviewThreads: openThreads.get(r.id) ?? 0,
      evidenceMediaId: evidenceMedia.get(`${r.id}:${r.commitSHA}`) ?? null,
      runReceipt,
      activeRun,
      hasActiveTurn: Boolean(r.codingAdmission || activeRun),
      workspaceID: r.workspace?.id ?? null,
      workspaceState: compute?.state ?? null,
      prNumber: pull?.number ?? r.prNumber,
      prUrl: pull?.url ?? null,
      pullRequest: pull,
      queuePosition: queuePositions.get(r.id),
      hasDeterministicBlastRadius: Boolean(r.candidate?.blastRadius),
      blastRadius: resolveBlast(r.candidate?.blastRadius, latestReview),
      scopeOverlaps: scopeOverlapsByTicket.get(r.id),
      verification:
        r.candidate && checks
          ? {
              ...r.candidate,
              ...checks,
              actorName: r.verificationActor?.actorName ?? null,
              actorState: verCompute?.state ?? null,
            }
          : null,
      latestReview,
    };
    return { ...result, deliveryState: projectDeliveryStatus(result) };
  };
  const projected: Array<Awaited<ReturnType<typeof projectState>>> = [];
  await runBounded(rows, 8, async (r, i) => {
    projected[i] = await projectState(r);
  });
  return projected;
}

const isActorFailed = (
  verState: string | null | undefined,
  actorState: string | null | undefined,
) => actorState === "failed" && ACTIVE_VER_STATES.has(verState ?? "");

function toSummary(row: DeliveryState): TicketDeliverySummary {
  const run = activeRuns.byChange(row.id);
  const verState = isActorFailed(row.verification?.state, row.verification?.actorState)
    ? "failed"
    : row.verification?.state;
  const state =
    row.deliveryState && ["delivered", "delivering", "queued", "failed"].includes(row.deliveryState)
      ? row.deliveryState
      : row.ticketState === "cancelled" || !row.deliveryState
        ? "cancelled"
        : "active";
  return {
    id: row.id,
    projectId: row.projectID,
    branchName: row.branchName ?? "",
    baseSha: row.baseSHA ?? "",
    state,
    ...(row.commitSHA ? { headSha: row.commitSHA } : {}),
    ...(row.deliveryState ? { deliveryState: row.deliveryState } : {}),
    ...(row.queuePosition ? { queuePosition: row.queuePosition } : {}),
    ...(row.deliveryError ? { failure: row.deliveryError } : {}),
    ...(row.workspaceState ? { runtimeState: row.workspaceState } : {}),
    ...(verState ? { verificationState: verState } : {}),
    ...(row.latestReview?.state ? { reviewState: row.latestReview.state } : {}),
    ...(row.blastRadius ? { blastRadius: row.blastRadius } : {}),
    ...(row.scopeOverlaps?.length ? { scopeOverlaps: row.scopeOverlaps } : {}),
    ...(row.openReviewThreads > 0 ? { openReviewThreads: row.openReviewThreads } : {}),
    ...(row.evidenceMediaId ? { evidenceMediaId: row.evidenceMediaId } : {}),
    ...(run
      ? {
          buildTurnState: "running" as const,
          buildTurnPurpose:
            run.kind === "review" ? ("review" as const) : ("implementation" as const),
        }
      : {}),
    ...(row.humanControl ? { humanControl: row.humanControl } : {}),
  };
}

export async function loadDeliverySummaries(
  db: Database["db"],
  forge: ForgeClient,
  filter?: SQL,
  listOrder = false,
  signal?: AbortSignal,
  actorControl?: RequestActorLister,
): Promise<TicketDeliverySummary[]> {
  return (
    await loadDeliveryStates(db, forge, filter, {
      listOrder,
      evidence: false,
      signal,
      includeMedia: true,
      includeOverlaps: true,
      actorControl,
    })
  ).map(toSummary);
}

export function nextDeliveryAction(s: DeliveryState): "cancel" | "noop" | "verify-and-review" {
  if (s.trashed || s.ticketState === "cancelled" || !s.branchName) return "cancel";
  if (
    !s.commitSHA ||
    s.mergeSha ||
    s.deliveredAt ||
    s.deliveryApproval ||
    s.codingStoppedAt ||
    s.humanControl ||
    (s.codingAdmission && s.codingAdmission.kind !== "review") ||
    (s.activeRun && s.activeRun.kind !== "review") ||
    (s.latestReview?.state === "incomplete" && s.latestReview.hasBlockingFindings)
  )
    return "noop";
  return "verify-and-review";
}

export function checkReadyForDelivery(
  s: DeliveryState | null,
  params: { commitSHA: string; baseSHA: string; requireCurrentBase?: boolean | undefined },
): boolean {
  const [v, r] = [s?.verification, s?.latestReview];
  if (
    !s ||
    !v ||
    v.commitSHA !== params.commitSHA ||
    v.state !== "succeeded" ||
    !r ||
    !isReviewReady(r) ||
    (r.state === "incomplete" && Boolean(s?.deliveryError)) ||
    (params.requireCurrentBase !== false && s.baseSHA !== params.baseSHA)
  )
    return false;
  if (s.openReviewThreads > 0)
    throw new CommandError("conflict", "Resolve the open review Threads before Delivery.");
  if (s.humanControl)
    throw new CommandError(
      "conflict",
      "Hand back or submit your Workspace changes before delivery.",
    );
  if (
    s.trashed ||
    s.ticketState === "cancelled" ||
    s.hasActiveTurn ||
    s.mergeSha ||
    s.deliveredAt ||
    s.deliveryApproval ||
    s.codingStoppedAt ||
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
              and(eq(V.ticketId, T.id), or(isNotNull(V.runnerId), isNotNull(workspace.actorUid))),
            ),
        ),
        activeDeliveryWhere(),
        and(isNotNull(T.deliveryApproval), isNotNull(T.deliveryQueuedAt), isNull(T.mergeSha)),
      ),
    )
    .orderBy(asc(T.createdAt), asc(T.id));

export function extractVerificationJobs(
  diagnosis: DiagnosisMeta | null | undefined,
): VerificationJobView[] | undefined {
  const failures = diagnosis?.jobs ?? [];
  const jobs = diagnosis?.receipt?.jobs?.length
    ? diagnosis.receipt.jobs
    : failures.map((f) => ({
        ...f,
        status: "failure" as const,
        steps: f.stepName ? [{ number: 1, name: f.stepName, status: "failure" as const }] : [],
      }));
  const result = (jobs ?? []).flatMap((r): VerificationJobView[] => {
    if (!r.id || !r.name) return [];
    const f = failures.find((f) => f.id === r.id);
    return [
      {
        id: r.id,
        name: r.name,
        status: r.status ?? "unknown",
        steps: (r.steps ?? []).flatMap((s) =>
          s.number != null && s.name
            ? [{ number: s.number, name: s.name, status: s.status ?? "unknown" }]
            : [],
        ),
        ...(f?.stepName ? { failedStepName: f.stepName } : {}),
        ...(f?.output ? { failureOutput: f.output } : {}),
      },
    ];
  });
  return result.length ? result : undefined;
}

const opt = <T>(v: T | null | undefined): T | undefined => (v == null ? undefined : v);

export function buildDeliveryView(s: DeliveryState): DeliveryView {
  const [v, r] = [s.verification, s.latestReview];
  const diag = v?.diagnosis ?? null;
  const active =
    !s.trashed &&
    s.ticketState !== "cancelled" &&
    !s.mergeSha &&
    !s.deliveredAt &&
    !s.deliveryApproval &&
    !s.codingStoppedAt;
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
    verificationState: failedActor ? "failed" : opt(v?.state),
    verificationSummary: failedActor
      ? "Verification compute failed before checks completed."
      : opt(v?.summary),
    verificationJobs: extractVerificationJobs(diag),
    actionRunUrl: opt(v?.actionRunUrl),
    reviewId: opt(r?.id),
    reviewState: opt(r?.state),
    reviewSummary: opt(r?.result?.summary),
    reviewCriteria: opt(r?.result?.criteria),
    reviewFindings: opt(r?.result?.findings),
    reviewSafetyProof: opt(r?.result?.safetyProof),
    pullRequestNumber: prNum(s.prNumber),
    pullRequestUrl: opt(s.prUrl),
    correctionState: s.activeRun?.kind === "repair" ? "running" : undefined,
    approvedAt: s.deliveredAt?.toISOString(),
    carriedApproval: s.carriedApproval ?? null,
    runReceipt: s.runReceipt ?? null,
    queuePosition: opt(s.queuePosition),
    autoQueued: s.deliveryApproval?.autoQueued ? true : undefined,
    blastRadius: opt(s.blastRadius),
    scopeOverlaps: s.scopeOverlaps?.length ? s.scopeOverlaps : undefined,
  };
}

export const getDeliveryView = async (
  database: Database,
  ticketID: string,
  forge: ForgeClient,
): Promise<DeliveryView | null> => {
  const state = await loadDeliveryState(database.db, ticketID, forge, {
    includeOverlaps: true,
    includeReceipt: true,
  });
  return state ? buildDeliveryView(state) : null;
};
