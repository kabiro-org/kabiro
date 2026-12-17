import { and, eq, gt, inArray, isNull, lt, lte, sql as typedSQL } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  learningCase as caseTable,
  learningProposal,
  learningReview,
  project,
  projectMembership,
} from "#db/schema";
import {
  type LearningCase,
  type LearningKind,
  type LearningResult,
  LearningResultRejected,
  learningBatchDue,
  learningBatchSize,
  learningCase,
  learningRepoAuditRubric,
  learningRepoAuditTimeoutMs,
  learningReviewWindowMs,
  learningRubric,
  learningWorkTimeoutMs,
  validateLearningResult,
} from "#domain/learning";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { ComputeCapacityError, createUsageJournal } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import {
  createDefaultModelConnections,
  type createModelConnections,
  createModelSettingsController,
} from "../models/api";
import { knownModelRejection } from "../models/execution-policy";
import {
  collectRepoAuditContext,
  type LearningExecutionInput,
  listPriorProposals,
  queryDueRepoAuditProjects,
} from "./runner";
import { collectLearningCases, type LearningSourceCursor } from "./sources";
import {
  eligiblePendingCasePredicate,
  hasRunningReview,
  isProjectRuntimeReadyIn,
  type LearningDrizzle,
  learningAuthorityIn,
  learningEnabledIn,
  learningRejectionReason,
  notifyLearningInvalidation,
  pendingReviewRequests,
  type ReviewRequest,
} from "./support";

type Database = ReturnType<typeof createDatabase>;
type ModelRef = Awaited<ReturnType<ReturnType<typeof createModelConnections>["reference"]>> | null;
type AdmittedReview = {
  id: string;
  fromRequest: boolean;
  kind: LearningKind;
  projectId: string;
  commitSha: string;
  actorId: string;
  modelId: string;
  reference: ModelRef;
  cases: LearningCase[];
};

const failureReason = (cause: unknown) =>
  cause instanceof LearningResultRejected
    ? learningRejectionReason(
        cause,
        "The learning review did not match the evidence it was given, so it was discarded. It will not be repeated automatically.",
      )
    : knownModelRejection(cause)
      ? "The model rejected this review."
      : "The review did not complete. It will not be repeated automatically.";

const isCapacityError = (cause: unknown) =>
  cause instanceof ComputeCapacityError ||
  (cause instanceof SubstrateRPCError && cause.code === "ResourceExhausted");

const runningReviewWhere = (id: string) =>
  and(eq(learningReview.id, id), eq(learningReview.state, "running"));

async function selectPendingBatch(db: LearningDrizzle, projectId: string, request?: ReviewRequest) {
  const rows = await db
    .select({ snapshot: caseTable.snapshot, reviewerId: caseTable.reviewerId })
    .from(caseTable)
    .where(eligiblePendingCasePredicate(projectId))
    .orderBy(caseTable.settledAt, caseTable.id)
    .limit(request?.cases ?? learningBatchSize);
  if (!rows.length) return null;
  const cases = rows.map((r) => {
    const item = learningCase.parse(r.snapshot);
    return { ...item, evidence: [...item.evidence] };
  });
  if (!request && !learningBatchDue(cases)) return null;
  while (cases.length > 1 && Buffer.byteLength(JSON.stringify(cases)) > 128 * 1024) cases.pop();
  return {
    cases,
    candidates: request ? [request.actorId] : [...new Set(rows.map((r) => r.reviewerId))],
  };
}

async function resolveDeveloper(
  sql: DatabaseTransaction,
  db: LearningDrizzle,
  projectId: string,
  preferred: readonly string[],
  ownerId: string,
) {
  const members = await db
    .select({ userId: projectMembership.userId })
    .from(projectMembership)
    .where(and(eq(projectMembership.projectId, projectId), eq(projectMembership.role, "developer")))
    .limit(4);
  for (const c of new Set([...preferred, ...members.map((m) => m.userId), ownerId])) {
    try {
      await learningAuthorityIn(sql, c, projectId, true);
      return c;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
    }
  }
  return null;
}

async function claimReviewIn(
  db: LearningDrizzle,
  params: Omit<AdmittedReview, "id" | "fromRequest"> & { requestId?: string | undefined },
): Promise<AdmittedReview | null> {
  const timeoutSecs =
    Math.ceil(
      (params.kind === "repo-audit" ? learningRepoAuditTimeoutMs : learningWorkTimeoutMs) / 1000,
    ) + 120;
  const fields = {
    commitSha: params.commitSha,
    reviewerId: params.actorId,
    rubric: params.kind === "repo-audit" ? learningRepoAuditRubric : learningRubric,
    modelId: params.modelId,
    modelConnection: params.reference,
    state: "running" as const,
    input: params.cases,
    ownerExpiresAt: typedSQL`now()+make_interval(secs=>${timeoutSecs})`,
  };
  const [row] = params.requestId
    ? await db
        .update(learningReview)
        .set(fields)
        .where(and(eq(learningReview.id, params.requestId), eq(learningReview.state, "requested")))
        .returning({ id: learningReview.id })
    : await db
        .insert(learningReview)
        .values({
          id: crypto.randomUUID(),
          projectId: params.projectId,
          kind: params.kind,
          ownerToken: crypto.randomUUID(),
          ...fields,
        })
        .onConflictDoNothing()
        .returning({ id: learningReview.id });
  if (!row) return null;

  if (params.cases.length) {
    const ids = params.cases.map((i) => i.id);
    await db
      .update(caseTable)
      .set({ batchId: row.id })
      .where(and(inArray(caseTable.id, ids), isNull(caseTable.batchId)));
  }
  await notifyLearningInvalidation(db, params.projectId);
  return { ...params, id: row.id, fromRequest: Boolean(params.requestId) };
}

export type LearningWorkerInput = {
  signingKey: string;
  runLearning?: (input: LearningExecutionInput) => Promise<LearningResult>;
  forge?: Pick<ReturnType<typeof createForgejoClient>, "getDefaultBranch">;
  resolveHeadCommit?: (repositoryUrl: string, defaultBranch: string) => Promise<string>;
};

export function createLearningWorker(database: Database, input: LearningWorkerInput) {
  const models = createModelSettingsController(database);
  const connections = createDefaultModelConnections(database, { signingKey: input.signingKey });
  const resolveHead =
    input.resolveHeadCommit ??
    (input.forge
      ? async (url: string) =>
          (await input.forge?.getDefaultBranch(forgeRepositoryFromURL(url)))?.headSha ?? ""
      : undefined);

  const running = new Set<AbortController>();
  let [sweeping, closed, projectCursor, sourceCursor] = [
    false,
    false,
    "",
    null as LearningSourceCursor | null,
  ];

  async function failReview(id: string, projectId: string, reason: string) {
    await database.db
      .update(learningReview)
      .set({ state: "failed", reason, completedAt: typedSQL`now()` })
      .where(runningReviewWhere(id));
    await notifyLearningInvalidation(database.db, projectId);
  }

  async function admit(projectId: string, kind: LearningKind, request?: ReviewRequest) {
    if (!resolveHead) return null;
    const [proj] = await database.db
      .select({
        repositoryUrl: project.repositoryUrl,
        defaultBranch: project.defaultBranch,
        createdBy: project.createdBy,
        learningPolicy: project.learningPolicy,
      })
      .from(project)
      .where(eq(project.id, projectId));
    if (
      !proj ||
      proj.learningPolicy?.["project"]?.enabled === false ||
      (await hasRunningReview(database.db, projectId)) ||
      !(await isProjectRuntimeReadyIn(database.client, projectId))
    )
      return null;
    const commitSha = await resolveHead(proj.repositoryUrl, proj.defaultBranch).catch(() => null);
    if (!commitSha) return null;

    return database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const batch = kind === "work" ? await selectPendingBatch(db, projectId, request) : null;
      if (kind === "work" && !batch) return null;
      const preferred = batch ? batch.candidates : request?.actorId ? [request.actorId] : [];
      const actorId = await resolveDeveloper(sql, db, projectId, preferred, proj.createdBy);
      if (
        !actorId ||
        !(await isProjectRuntimeReadyIn(sql, projectId)) ||
        !(await learningEnabledIn(sql, projectId)) ||
        (await hasRunningReview(db, projectId))
      )
        return null;
      return claimReviewIn(db, {
        kind,
        projectId,
        commitSha,
        actorId,
        modelId: await models.resolve("build", sql, {
          projectID: projectId,
          userID: actorId,
          personal: false,
        }),
        reference: (await connections.reference("build", sql)) ?? null,
        cases: batch?.cases ?? [],
        requestId: request?.id,
      });
    });
  }

  async function settleFailure(admitted: AdmittedReview, cause: unknown) {
    if (isCapacityError(cause)) {
      await database.client.begin(async (sql) => {
        const tx = drizzleTransaction(sql);
        await tx.update(caseTable).set({ batchId: null }).where(eq(caseTable.batchId, admitted.id));
        const where = runningReviewWhere(admitted.id);
        if (admitted.fromRequest)
          await tx
            .update(learningReview)
            .set({
              state: "requested",
              commitSha: null,
              rubric: "",
              modelId: "",
              modelConnection: null,
              input: [],
              ownerExpiresAt: typedSQL`now()`,
            })
            .where(where);
        else await tx.delete(learningReview).where(where);
        await notifyLearningInvalidation(tx, admitted.projectId);
      });
    } else {
      await failReview(admitted.id, admitted.projectId, failureReason(cause));
    }
    await createUsageJournal(database).abandon(`learning:${admitted.id}`);
  }

  async function execute(admitted: AdmittedReview) {
    if (!input.runLearning)
      return failReview(
        admitted.id,
        admitted.projectId,
        "OpenCode learning runner is not configured.",
      );
    const controller = new AbortController();
    running.add(controller);
    try {
      const db = drizzleTransaction(database.client);
      const auditContext =
        admitted.kind === "repo-audit"
          ? await collectRepoAuditContext(db, admitted.projectId)
          : undefined;
      const priorProposals =
        auditContext?.priorProposals ?? (await listPriorProposals(db, admitted.projectId, 30));
      const result = validateLearningResult(
        await input.runLearning({
          reviewId: admitted.id,
          projectId: admitted.projectId,
          actorId: admitted.actorId,
          kind: admitted.kind,
          commitSha: admitted.commitSha,
          modelId: admitted.modelId,
          modelConnection: admitted.reference ?? null,
          cases: admitted.cases,
          priorProposals,
          auditContext,
          signal: controller.signal,
        }),
        admitted.cases,
        admitted.kind,
      );

      await database.client.begin(async (sql) => {
        await learningAuthorityIn(sql, admitted.actorId, admitted.projectId, true);
        if (!(await learningEnabledIn(sql, admitted.projectId)))
          throw new CommandError("forbidden", "Learning is paused");
        const tx = drizzleTransaction(sql);
        const [settled] = await tx
          .update(learningReview)
          .set({ state: "completed", result, completedAt: typedSQL`now()` })
          .where(runningReviewWhere(admitted.id))
          .returning({ id: learningReview.id });
        if (!settled) throw new CommandError("conflict", "Learning review is no longer running");
        if (result.proposals.length)
          await tx.insert(learningProposal).values(
            result.proposals.map((content, ordinal) => ({
              id: crypto.randomUUID(),
              reviewId: admitted.id,
              ordinal,
              content,
            })),
          );
        await notifyLearningInvalidation(tx, admitted.projectId, true);
      });
    } catch (cause) {
      await settleFailure(admitted, cause);
    } finally {
      running.delete(controller);
    }
  }

  async function tryRun(projectId: string, kind: LearningKind, request?: ReviewRequest) {
    try {
      const admitted = await admit(projectId, kind, request);
      if (!admitted) return false;
      await execute(admitted);
      return true;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
      return false;
    }
  }

  async function sweep(): Promise<boolean> {
    if (closed || sweeping) return false;
    sweeping = true;
    try {
      const [expired, staleRequests] = await Promise.all([
        database.db
          .update(learningReview)
          .set({
            state: "failed",
            completedAt: typedSQL`now()`,
            reason: "Review timed out before completing. It will not be repeated automatically.",
          })
          .where(
            and(
              eq(learningReview.state, "running"),
              lt(learningReview.ownerExpiresAt, typedSQL`now()`),
            ),
          )
          .returning({ id: learningReview.id, projectId: learningReview.projectId }),
        database.db
          .delete(learningReview)
          .where(
            and(
              eq(learningReview.state, "requested"),
              lte(
                learningReview.createdAt,
                typedSQL`now()-make_interval(secs=>${learningReviewWindowMs / 1000})`,
              ),
            ),
          )
          .returning({ projectId: learningReview.projectId }),
      ]);
      for (const row of expired) await createUsageJournal(database).abandon(`learning:${row.id}`);
      for (const pid of new Set([...expired, ...staleRequests].map((r) => r.projectId)))
        await notifyLearningInvalidation(database.db, pid);

      sourceCursor = await collectLearningCases(database, sourceCursor);
      let didWork = expired.length > 0 || staleRequests.length > 0 || sourceCursor !== null;
      let remaining = 4;

      const drain = async <T>(items: readonly T[], runItem: (item: T) => Promise<boolean>) => {
        if (remaining <= 0 || closed || !items.length) return;
        let done = 0;
        await runBounded(
          items,
          Math.min(2, remaining),
          async (item) => {
            if (!closed && done < remaining && (await runItem(item))) done++;
          },
          { shouldStop: () => closed || done >= remaining },
        );
        remaining -= done;
        didWork ||= done > 0;
      };

      await drain(await pendingReviewRequests(database.client), (r) =>
        tryRun(r.projectId, r.kind, r),
      );
      if (!closed && remaining > 0) {
        const key = typedSQL<string>`${caseTable.projectId}::text`;
        const load = (c: string) =>
          database.db
            .select({ projectId: caseTable.projectId, key })
            .from(caseTable)
            .where(and(eq(caseTable.selected, true), isNull(caseTable.batchId), gt(key, c)))
            .groupBy(caseTable.projectId)
            .orderBy(key)
            .limit(32);
        let projects = await load(projectCursor);
        if (!projects.length && projectCursor) {
          projectCursor = "";
          projects = await load("");
        }
        await drain(projects, (e) => {
          projectCursor = e.key;
          return tryRun(e.projectId, "work");
        });
      }
      if (!closed && remaining > 0)
        await drain(await queryDueRepoAuditProjects(drizzleTransaction(database.client)), (pid) =>
          tryRun(pid, "repo-audit"),
        );
      return didWork;
    } finally {
      sweeping = false;
    }
  }

  return {
    sweep,
    close() {
      closed = true;
      for (const c of running) c.abort();
    },
  };
}
