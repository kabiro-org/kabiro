import { createHash } from "node:crypto";
import { and, eq, gt, inArray, isNull, lt, sql as typedSQL } from "drizzle-orm";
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
  learningRepoAuditRubric,
  learningRubric,
  validateLearningResult,
} from "#domain/learning";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import {
  assertSpendingBudgetIn,
  ComputeCapacityError,
  createUsageJournal,
} from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import {
  createDefaultModelConnections,
  type createModelConnections,
  createModelSettingsController,
} from "../models/api";
import { knownModelRejection } from "../models/execution-policy";
import { startLeaseRenewal } from "../turn-authority/api";
import {
  collectRepoAuditContext,
  type LearningExecutionInput,
  listPriorProposals,
  type PriorProposalSummary,
  queryDueRepoAuditProjects,
  type RepoAuditContext,
} from "./runner";
import { collectLearningCases, type LearningSourceCursor } from "./sources";
import {
  eligiblePendingCasePredicate,
  hasRunningReview,
  isProjectRuntimeReadyIn,
  learningAuthorityIn,
  learningEnabledIn,
  learningRejectionReason,
  pendingReviewRequests,
  type ReviewRequest,
  readLearningCaseSnapshot,
  serializeLearningProject,
  storeLearningReviewInput,
} from "./support";

type Database = ReturnType<typeof createDatabase>;
type WorkerDrizzle = ReturnType<typeof drizzleTransaction>;
type PreparedInput = { digest: string; stored: unknown };
type ReadyWorkBatch = { cases: LearningCase[]; candidates: string[] };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const decodeMissingCases = async (
  rows: readonly { id: string; snapshot: unknown }[],
  decodedById: Map<string, LearningCase>,
) =>
  Promise.all(
    rows.map(async (row) => decodedById.set(row.id, await readLearningCaseSnapshot(row.snapshot))),
  );

async function selectPendingCaseBatch(
  db: WorkerDrizzle,
  projectId: string,
  decodedById: Map<string, LearningCase>,
  request: ReviewRequest | undefined,
  lock: boolean,
) {
  const query = db
    .select({ id: caseTable.id, snapshot: caseTable.snapshot, reviewerId: caseTable.reviewerId })
    .from(caseTable)
    .where(eligiblePendingCasePredicate(projectId))
    .orderBy(caseTable.settledAt, caseTable.id)
    .limit(request?.cases ?? learningBatchSize);
  const rows = lock ? await query.for("update") : await query;
  if (!rows.length) return { status: "empty" as const };
  const missing = rows.filter((r) => !decodedById.has(r.id));
  if (missing.length) {
    if (lock) return { status: "needs-decode" as const, missing };
    await decodeMissingCases(missing, decodedById);
  }
  const cases = rows.flatMap((row) => {
    const item = decodedById.get(row.id);
    return item ? [{ ...item, evidence: [...item.evidence] }] : [];
  });
  if (request ? !cases.length : !learningBatchDue(cases)) return { status: "empty" as const };
  while (cases.length > 1 && Buffer.byteLength(JSON.stringify(cases)) > 128 * 1024) cases.pop();
  return {
    status: "ready" as const,
    cases,
    candidates: request ? [request.actorId] : [...new Set(rows.map((row) => row.reviewerId))],
  };
}

async function resolveProjectActorCandidates(
  db: WorkerDrizzle,
  projectId: string,
  preferred: readonly string[],
): Promise<string[]> {
  const members = await db
    .select({ userId: projectMembership.userId })
    .from(projectMembership)
    .where(and(eq(projectMembership.projectId, projectId), eq(projectMembership.role, "developer")))
    .limit(4);
  const [proj] = await db
    .select({ createdBy: project.createdBy })
    .from(project)
    .where(eq(project.id, projectId));
  return [
    ...new Set([...preferred, ...members.map((m) => m.userId), ...(proj ? [proj.createdBy] : [])]),
  ];
}

async function findAuthorizedDeveloperIn(
  sql: DatabaseTransaction,
  projectId: string,
  candidates: readonly string[],
): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      await learningAuthorityIn(sql, candidate, projectId, true);
      return candidate;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
    }
  }
  return undefined;
}

async function resolveProjectHeadSha(
  database: Database,
  projectId: string,
  resolveHead?: (repositoryUrl: string, defaultBranch: string) => Promise<string>,
): Promise<string | null> {
  const [proj] = await database.db
    .select({ repositoryUrl: project.repositoryUrl, defaultBranch: project.defaultBranch })
    .from(project)
    .where(eq(project.id, projectId));
  if (!proj) return null;
  if (!resolveHead) return null;
  try {
    return await resolveHead(proj.repositoryUrl, proj.defaultBranch);
  } catch {
    /* Forge unreachable or empty repository — retry on a later sweep. */
    return null;
  }
}

async function admitLearningAuthorityIn(
  database: Database,
  sql: DatabaseTransaction,
  db: WorkerDrizzle,
  projectId: string,
  preferredCandidates: readonly string[],
  models: ReturnType<typeof createModelSettingsController>,
  connections: ReturnType<typeof createModelConnections>,
) {
  const candidates = await resolveProjectActorCandidates(db, projectId, preferredCandidates);
  const actorId = await findAuthorizedDeveloperIn(sql, projectId, candidates);
  if (!actorId) return null;
  if (!(await isProjectRuntimeReadyIn(sql, projectId))) return null;
  if (!(await learningEnabledIn(sql, projectId))) return null;
  if (await hasRunningReview(db, projectId)) return null;

  const modelId = await models.resolve("build", sql, {
    projectID: projectId,
    userID: actorId,
    personal: false,
  });
  const reference = (await connections.reference("build", sql)) ?? null;
  try {
    await assertSpendingBudgetIn(database, sql, {
      projectID: projectId,
      userID: null,
      purpose: "learning",
      modelID: modelId,
      modelConnection: reference ?? undefined,
    });
  } catch (cause) {
    if (cause instanceof CommandError && cause.code === "conflict") return null;
    throw cause;
  }
  return { actorId, modelId, reference };
}

async function admitWorkInTransaction(
  database: Database,
  sql: DatabaseTransaction,
  projectId: string,
  commitSha: string,
  preview: ReadyWorkBatch,
  models: ReturnType<typeof createModelSettingsController>,
  connections: ReturnType<typeof createModelConnections>,
  decodedById: Map<string, LearningCase>,
  preparedInput: PreparedInput,
  request?: ReviewRequest,
) {
  const db = drizzleTransaction(sql);
  const auth = await admitLearningAuthorityIn(
    database,
    sql,
    db,
    projectId,
    preview.candidates,
    models,
    connections,
  );
  if (!auth) return null;
  const { actorId, modelId, reference } = auth;

  const locked = await selectPendingCaseBatch(db, projectId, decodedById, request, true);
  if (locked.status === "empty") return null;
  if (locked.status === "needs-decode") return { retry: { decode: locked.missing } } as const;

  const digest = hash(locked.cases);
  if (preparedInput.digest !== digest) return { retry: { preview: locked, digest } } as const;

  const id = crypto.randomUUID();
  const token = crypto.randomUUID();
  await db.insert(learningReview).values({
    id,
    projectId,
    kind: "work",
    commitSha,
    reviewerId: actorId,
    rubric: learningRubric,
    modelId,
    modelConnection: reference,
    state: "running",
    input: preparedInput.stored,
    ownerToken: token,
    ownerExpiresAt: typedSQL`now()+interval '2 minutes'`,
  });
  await db
    .update(caseTable)
    .set({ batchId: id })
    .where(
      and(
        inArray(
          caseTable.id,
          locked.cases.map((i) => i.id),
        ),
        isNull(caseTable.batchId),
      ),
    );
  return {
    kind: "work" as const,
    projectId,
    commitSha,
    id,
    token,
    actorId,
    modelId,
    reference,
    cases: locked.cases,
  };
}

async function admitRepoAuditInTransaction(
  database: Database,
  sql: DatabaseTransaction,
  projectId: string,
  commitSha: string,
  preferredActorId: string | undefined,
  models: ReturnType<typeof createModelSettingsController>,
  connections: ReturnType<typeof createModelConnections>,
) {
  const db = drizzleTransaction(sql);
  const auth = await admitLearningAuthorityIn(
    database,
    sql,
    db,
    projectId,
    preferredActorId ? [preferredActorId] : [],
    models,
    connections,
  );
  if (!auth) return null;
  const { actorId, modelId, reference } = auth;

  const id = crypto.randomUUID();
  const token = crypto.randomUUID();
  await db.insert(learningReview).values({
    id,
    projectId,
    kind: "repo-audit",
    commitSha,
    reviewerId: actorId,
    rubric: learningRepoAuditRubric,
    modelId,
    modelConnection: reference,
    state: "running",
    input: [],
    ownerToken: token,
    ownerExpiresAt: typedSQL`now()+interval '2 minutes'`,
  });
  return {
    kind: "repo-audit" as const,
    projectId,
    commitSha,
    id,
    token,
    actorId,
    modelId,
    reference,
    cases: [] as LearningCase[],
  };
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
      ? async (repositoryUrl: string) =>
          (await input.forge?.getDefaultBranch(forgeRepositoryFromURL(repositoryUrl)))?.headSha ??
          ""
      : undefined);

  const running = new Set<AbortController>();
  let sweeping = false;
  let closed = false;
  let projectCursor = "";
  let sourceCursor: LearningSourceCursor | null = null;

  async function runWorkAdmissionLoop(
    projectId: string,
    commitSha: string,
    initial: ReadyWorkBatch,
    decodedById: Map<string, LearningCase>,
    request?: ReviewRequest,
  ) {
    let preview: ReadyWorkBatch = initial;
    let prepared: PreparedInput = {
      digest: hash(initial.cases),
      stored: await storeLearningReviewInput(initial.cases),
    };
    for (let attempt = 0; attempt < 4; attempt++) {
      const outcome = await database.client.begin((sql) =>
        admitWorkInTransaction(
          database,
          sql,
          projectId,
          commitSha,
          preview,
          models,
          connections,
          decodedById,
          prepared,
          request,
        ),
      );
      if (!outcome || !("retry" in outcome)) return outcome;
      if ("decode" in outcome.retry) {
        await decodeMissingCases(outcome.retry.decode, decodedById);
        continue;
      }
      preview = outcome.retry.preview;
      if (prepared.digest !== outcome.retry.digest)
        prepared = {
          digest: outcome.retry.digest,
          stored: await storeLearningReviewInput(preview.cases),
        };
    }
    return null;
  }

  async function admitWork(projectId: string, request?: ReviewRequest) {
    return serializeLearningProject(projectId, async () => {
      if (!(await isProjectRuntimeReadyIn(database.client, projectId))) return null;
      const decodedById = new Map<string, LearningCase>();
      const initial = await selectPendingCaseBatch(
        database.db,
        projectId,
        decodedById,
        request,
        false,
      );
      if (initial.status !== "ready") return null;
      if (
        (await hasRunningReview(database.db, projectId)) ||
        !(await learningEnabledIn(database.client, projectId, false))
      )
        return null;
      const commitSha = await resolveProjectHeadSha(database, projectId, resolveHead);
      if (!commitSha) return null;
      return runWorkAdmissionLoop(projectId, commitSha, initial, decodedById, request);
    });
  }

  async function admitRepoAudit(projectId: string, request?: ReviewRequest) {
    return serializeLearningProject(projectId, async () => {
      if (!(await isProjectRuntimeReadyIn(database.client, projectId))) return null;
      if (
        (await hasRunningReview(database.db, projectId)) ||
        !(await learningEnabledIn(database.client, projectId, false))
      )
        return null;
      const commitSha = await resolveProjectHeadSha(database, projectId, resolveHead);
      if (!commitSha) return null;
      return database.client.begin((sql) =>
        admitRepoAuditInTransaction(
          database,
          sql,
          projectId,
          commitSha,
          request?.actorId,
          models,
          connections,
        ),
      );
    });
  }

  async function execute(admitted: {
    kind: LearningKind;
    projectId: string;
    commitSha: string;
    id: string;
    token: string;
    actorId: string;
    modelId: string;
    reference: Awaited<ReturnType<typeof connections.reference>> | null;
    cases: LearningCase[];
  }) {
    if (!input.runLearning) {
      await database.db
        .update(learningReview)
        .set({
          state: "failed",
          reason: "OpenCode learning runner is not configured.",
          completedAt: typedSQL`now()`,
        })
        .where(eq(learningReview.id, admitted.id));
      return;
    }

    const controller = new AbortController();
    running.add(controller);
    const ownedWhere = and(
      eq(learningReview.id, admitted.id),
      eq(learningReview.ownerToken, admitted.token),
      eq(learningReview.state, "running"),
      gt(learningReview.ownerExpiresAt, typedSQL`now()`),
    );
    const verifyReviewAuthorityIn = async (sql: DatabaseTransaction) => {
      await learningAuthorityIn(sql, admitted.actorId, admitted.projectId, true);
      if (!(await learningEnabledIn(sql, admitted.projectId)))
        throw new CommandError("forbidden", "Learning is paused");
    };
    const authorize = async () => {
      controller.signal.throwIfAborted();
      await database.client.begin(async (sql) => {
        await verifyReviewAuthorityIn(sql);
        const [owned] = await drizzleTransaction(sql)
          .update(learningReview)
          .set({ ownerExpiresAt: typedSQL`now()+interval '2 minutes'` })
          .where(ownedWhere)
          .returning({ id: learningReview.id });
        if (!owned) throw new CommandError("conflict", "Learning review ownership expired");
      });
    };
    const stopRenewal = startLeaseRenewal({
      intervalMS: 15_000,
      unref: true,
      renew: authorize,
      onError: () => controller.abort(),
    });

    try {
      await authorize();
      const db = drizzleTransaction(database.client);
      let priorProposals: PriorProposalSummary[];
      let auditContext: RepoAuditContext | undefined;
      if (admitted.kind === "repo-audit") {
        auditContext = await collectRepoAuditContext(db, admitted.projectId);
        priorProposals = auditContext.priorProposals;
      } else {
        priorProposals = await listPriorProposals(db, admitted.projectId, 30);
      }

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
      await stopRenewal();
      await database.client.begin(async (sql) => {
        await verifyReviewAuthorityIn(sql);
        const tx = drizzleTransaction(sql);
        const [owned] = await tx
          .update(learningReview)
          .set({ state: "completed", result, completedAt: typedSQL`now()` })
          .where(ownedWhere)
          .returning({ id: learningReview.id });
        if (!owned)
          throw new CommandError("conflict", "Learning review lost ownership before settlement");
        if (result.proposals.length) {
          await tx.insert(learningProposal).values(
            result.proposals.map((content, ordinal) => ({
              id: crypto.randomUUID(),
              reviewId: admitted.id,
              ordinal,
              content,
            })),
          );
        }
      });
    } catch (cause) {
      const capacityDeferred =
        cause instanceof ComputeCapacityError ||
        (cause instanceof SubstrateRPCError && cause.code === "ResourceExhausted");
      if (capacityDeferred) {
        await database.client.begin(async (sql) => {
          const tx = drizzleTransaction(sql);
          await tx
            .update(caseTable)
            .set({ batchId: null })
            .where(eq(caseTable.batchId, admitted.id));
          await tx
            .delete(learningReview)
            .where(
              and(
                eq(learningReview.id, admitted.id),
                eq(learningReview.state, "running"),
                eq(learningReview.ownerToken, admitted.token),
              ),
            );
        });
        await createUsageJournal(database).abandon(`learning:${admitted.id}`);
        return;
      }
      const rejected = cause instanceof LearningResultRejected;
      await database.db
        .update(learningReview)
        .set({
          state: "failed",
          reason: rejected
            ? learningRejectionReason(
                cause,
                "The learning review did not match the evidence it was given, so it was discarded. It will not be repeated automatically.",
              )
            : knownModelRejection(cause)
              ? "The model rejected this review."
              : "The review did not complete. It will not be repeated automatically.",
          completedAt: typedSQL`now()`,
        })
        .where(
          and(
            eq(learningReview.id, admitted.id),
            eq(learningReview.state, "running"),
            eq(learningReview.ownerToken, admitted.token),
          ),
        );
      await createUsageJournal(database).abandon(`learning:${admitted.id}`);
    } finally {
      await stopRenewal();
      running.delete(controller);
    }
  }

  async function tryRunProject(
    projectId: string,
    kind: LearningKind,
    request?: ReviewRequest,
  ): Promise<boolean> {
    try {
      const admitted =
        kind === "repo-audit"
          ? await admitRepoAudit(projectId, request)
          : await admitWork(projectId, request);
      if (!admitted) return false;
      await execute(admitted);
      return true;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
      return false;
    }
  }

  const MAX_SWEEP_RUNS = 4;
  const SWEEP_CONCURRENCY = 2;

  async function runPendingWorkBatches(maxRuns: number): Promise<number> {
    if (maxRuns <= 0 || closed) return 0;
    const projectKey = typedSQL<string>`${caseTable.projectId}::text`;
    const load = (cursor: string) =>
      database.db
        .select({ projectId: caseTable.projectId, key: projectKey })
        .from(caseTable)
        .where(and(eq(caseTable.selected, true), isNull(caseTable.batchId), gt(projectKey, cursor)))
        .groupBy(caseTable.projectId)
        .orderBy(projectKey)
        .limit(32);
    let projects = await load(projectCursor);
    if (!projects.length && projectCursor) {
      projectCursor = "";
      projects = await load("");
    }
    let completed = 0;
    await runBounded(
      projects,
      Math.min(SWEEP_CONCURRENCY, maxRuns),
      async (entry) => {
        if (closed || completed >= maxRuns) return;
        projectCursor = entry.key;
        if (await tryRunProject(entry.projectId, "work")) completed++;
      },
      { shouldStop: () => closed || completed >= maxRuns },
    );
    return completed;
  }

  async function runDueRepoAudits(maxRuns: number): Promise<number> {
    if (maxRuns <= 0 || closed) return 0;
    const dueProjects = await queryDueRepoAuditProjects(drizzleTransaction(database.client));
    let completed = 0;
    await runBounded(
      dueProjects,
      Math.min(SWEEP_CONCURRENCY, maxRuns),
      async (projectId) => {
        if (closed || completed >= maxRuns) return;
        if (await tryRunProject(projectId, "repo-audit")) completed++;
      },
      { shouldStop: () => closed || completed >= maxRuns },
    );
    return completed;
  }

  async function sweep(): Promise<boolean> {
    if (closed || sweeping) return false;
    sweeping = true;
    try {
      const expired = await database.db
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
        .returning({ id: learningReview.id });
      for (const row of expired) await createUsageJournal(database).abandon(`learning:${row.id}`);
      let didWork = expired.length > 0;
      sourceCursor = await collectLearningCases(database, sourceCursor);
      if (sourceCursor !== null) didWork = true;
      let remaining = MAX_SWEEP_RUNS;
      const requests = await pendingReviewRequests(database.client);
      if (requests.length > 0 && !closed) {
        await runBounded(
          requests,
          Math.min(SWEEP_CONCURRENCY, remaining),
          async (req) => {
            if (closed || remaining <= 0) return;
            if (await tryRunProject(req.projectId, req.kind, req)) {
              didWork = true;
              remaining--;
            }
          },
          { shouldStop: () => closed || remaining <= 0 },
        );
      }
      if (!closed && remaining > 0) {
        const workRuns = await runPendingWorkBatches(remaining);
        if (workRuns > 0) {
          didWork = true;
          remaining -= workRuns;
        }
      }
      if (!closed && remaining > 0) {
        const auditRuns = await runDueRepoAudits(remaining);
        if (auditRuns > 0) didWork = true;
      }
      return didWork;
    } finally {
      sweeping = false;
    }
  }

  return {
    sweep,
    close() {
      closed = true;
      for (const controller of running) controller.abort();
    },
  };
}
