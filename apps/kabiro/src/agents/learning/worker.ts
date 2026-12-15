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
  queryDueRepoAuditProjects,
} from "./runner";
import { collectLearningCases, type LearningSourceCursor } from "./sources";
import {
  eligiblePendingCasePredicate,
  hasRunningReview,
  isProjectRuntimeReadyIn,
  learningAuthorityIn,
  learningEnabledIn,
  learningRejectionReason,
  notifyLearningInvalidation,
  pendingReviewRequests,
  type ReviewRequest,
  readLearningCaseSnapshot,
  serializeLearningProject,
  storeLearningReviewInput,
} from "./support";

type Database = ReturnType<typeof createDatabase>;
type WorkerDrizzle = ReturnType<typeof drizzleTransaction>;
type ModelRef = Awaited<ReturnType<ReturnType<typeof createModelConnections>["reference"]>> | null;
type AdmittedReview = {
  id: string;
  token: string;
  kind: LearningKind;
  projectId: string;
  commitSha: string;
  actorId: string;
  modelId: string;
  reference: ModelRef;
  input: unknown;
  cases: LearningCase[];
};

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const decodeMissing = (
  rows: readonly { id: string; snapshot: unknown }[],
  decoded: Map<string, LearningCase>,
) =>
  Promise.all(rows.map(async (r) => decoded.set(r.id, await readLearningCaseSnapshot(r.snapshot))));

async function selectPendingBatch(
  db: WorkerDrizzle,
  projectId: string,
  decoded: Map<string, LearningCase>,
  request: ReviewRequest | undefined,
  lock: boolean,
) {
  const q = db
    .select({ id: caseTable.id, snapshot: caseTable.snapshot, reviewerId: caseTable.reviewerId })
    .from(caseTable)
    .where(eligiblePendingCasePredicate(projectId))
    .orderBy(caseTable.settledAt, caseTable.id)
    .limit(request?.cases ?? learningBatchSize);
  const rows = lock ? await q.for("update") : await q;
  if (!rows.length) return { status: "empty" as const };
  const missing = rows.filter((r) => !decoded.has(r.id));
  if (missing.length) {
    if (lock) return { status: "needs-decode" as const, missing };
    await decodeMissing(missing, decoded);
  }
  const cases = rows.flatMap((r) => {
    const item = decoded.get(r.id);
    return item ? [{ ...item, evidence: [...item.evidence] }] : [];
  });
  if (request ? !cases.length : !learningBatchDue(cases)) return { status: "empty" as const };
  while (cases.length > 1 && Buffer.byteLength(JSON.stringify(cases)) > 128 * 1024) cases.pop();
  return {
    status: "ready" as const,
    cases,
    candidates: request ? [request.actorId] : [...new Set(rows.map((r) => r.reviewerId))],
  };
}

async function admitAuthorityIn(
  database: Database,
  sql: DatabaseTransaction,
  db: WorkerDrizzle,
  projectId: string,
  preferred: readonly string[],
  models: ReturnType<typeof createModelSettingsController>,
  connections: ReturnType<typeof createModelConnections>,
) {
  const [members, [proj]] = await Promise.all([
    db
      .select({ userId: projectMembership.userId })
      .from(projectMembership)
      .where(
        and(eq(projectMembership.projectId, projectId), eq(projectMembership.role, "developer")),
      )
      .limit(4),
    db.select({ createdBy: project.createdBy }).from(project).where(eq(project.id, projectId)),
  ]);
  let actorId: string | undefined;
  for (const c of new Set([
    ...preferred,
    ...members.map((m) => m.userId),
    ...(proj ? [proj.createdBy] : []),
  ])) {
    try {
      await learningAuthorityIn(sql, c, projectId, true);
      actorId = c;
      break;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
    }
  }
  if (
    !actorId ||
    !(await isProjectRuntimeReadyIn(sql, projectId)) ||
    !(await learningEnabledIn(sql, projectId)) ||
    (await hasRunningReview(db, projectId))
  )
    return null;
  const [modelId, reference] = [
    await models.resolve("build", sql, { projectID: projectId, userID: actorId, personal: false }),
    (await connections.reference("build", sql)) ?? null,
  ];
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

async function insertReviewIn(
  db: WorkerDrizzle,
  params: Omit<AdmittedReview, "id" | "token">,
): Promise<AdmittedReview> {
  const [id, token] = [crypto.randomUUID(), crypto.randomUUID()];
  await db.insert(learningReview).values({
    id,
    projectId: params.projectId,
    kind: params.kind,
    commitSha: params.commitSha,
    reviewerId: params.actorId,
    rubric: params.kind === "repo-audit" ? learningRepoAuditRubric : learningRubric,
    modelId: params.modelId,
    modelConnection: params.reference,
    state: "running",
    input: params.input,
    ownerToken: token,
    ownerExpiresAt: typedSQL`now()+interval '2 minutes'`,
  });
  if (params.cases.length > 0)
    await db
      .update(caseTable)
      .set({ batchId: id })
      .where(
        and(
          inArray(
            caseTable.id,
            params.cases.map((i) => i.id),
          ),
          isNull(caseTable.batchId),
        ),
      );
  await notifyLearningInvalidation(db, params.projectId);
  return { ...params, id, token };
}

const failureReason = (cause: unknown) =>
  cause instanceof LearningResultRejected
    ? learningRejectionReason(
        cause,
        "The learning review did not match the evidence it was given, so it was discarded. It will not be repeated automatically.",
      )
    : knownModelRejection(cause)
      ? "The model rejected this review."
      : "The review did not complete. It will not be repeated automatically.";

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

  async function resolveCommit(projectId: string): Promise<string | null> {
    if (
      !(await isProjectRuntimeReadyIn(database.client, projectId)) ||
      (await hasRunningReview(database.db, projectId)) ||
      !(await learningEnabledIn(database.client, projectId, false)) ||
      !resolveHead
    )
      return null;
    const [proj] = await database.db
      .select({ repositoryUrl: project.repositoryUrl, defaultBranch: project.defaultBranch })
      .from(project)
      .where(eq(project.id, projectId));
    return proj ? resolveHead(proj.repositoryUrl, proj.defaultBranch).catch(() => null) : null;
  }

  const admitAuth = (
    sql: DatabaseTransaction,
    db: WorkerDrizzle,
    projectId: string,
    preferred: readonly string[],
  ) => admitAuthorityIn(database, sql, db, projectId, preferred, models, connections);

  async function admitWorkBatch(projectId: string, commitSha: string, request?: ReviewRequest) {
    const decoded = new Map<string, LearningCase>();
    const initial = await selectPendingBatch(database.db, projectId, decoded, request, false);
    if (initial.status !== "ready") return null;
    let preview = initial;
    let prepared = {
      digest: hash(initial.cases),
      stored: await storeLearningReviewInput(initial.cases),
    };
    for (let attempt = 0; attempt < 4; attempt++) {
      const outcome = await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const auth = await admitAuth(sql, db, projectId, preview.candidates);
        if (!auth) return null;
        const locked = await selectPendingBatch(db, projectId, decoded, request, true);
        if (locked.status === "empty") return null;
        if (locked.status === "needs-decode") return { retry: { decode: locked.missing } } as const;
        const digest = hash(locked.cases);
        if (prepared.digest !== digest) return { retry: { preview: locked, digest } } as const;
        return insertReviewIn(db, {
          kind: "work",
          projectId,
          commitSha,
          ...auth,
          input: prepared.stored,
          cases: locked.cases,
        });
      });
      if (!outcome || !("retry" in outcome)) return outcome;
      if ("decode" in outcome.retry) {
        await decodeMissing(outcome.retry.decode, decoded);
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

  const admit = (projectId: string, kind: LearningKind, request?: ReviewRequest) =>
    serializeLearningProject(projectId, async () => {
      const commitSha = await resolveCommit(projectId);
      if (!commitSha) return null;
      if (kind === "work") return admitWorkBatch(projectId, commitSha, request);
      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const auth = await admitAuth(sql, db, projectId, request?.actorId ? [request.actorId] : []);
        return auth
          ? insertReviewIn(db, { kind, projectId, commitSha, ...auth, input: [], cases: [] })
          : null;
      });
    });

  async function execute(admitted: AdmittedReview) {
    if (!input.runLearning) {
      await database.db
        .update(learningReview)
        .set({
          state: "failed",
          reason: "OpenCode learning runner is not configured.",
          completedAt: typedSQL`now()`,
        })
        .where(eq(learningReview.id, admitted.id));
      return notifyLearningInvalidation(database.db, admitted.projectId);
    }
    const controller = new AbortController();
    running.add(controller);
    const ownedWhere = and(
      eq(learningReview.id, admitted.id),
      eq(learningReview.ownerToken, admitted.token),
      eq(learningReview.state, "running"),
      gt(learningReview.ownerExpiresAt, typedSQL`now()`),
    );
    const verifyAuthorityIn = async (sql: DatabaseTransaction) => {
      await learningAuthorityIn(sql, admitted.actorId, admitted.projectId, true);
      if (!(await learningEnabledIn(sql, admitted.projectId)))
        throw new CommandError("forbidden", "Learning is paused");
    };
    const authorize = async () => {
      controller.signal.throwIfAborted();
      await database.client.begin(async (sql) => {
        await verifyAuthorityIn(sql);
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
      await stopRenewal();
      await database.client.begin(async (sql) => {
        await verifyAuthorityIn(sql);
        const tx = drizzleTransaction(sql);
        const [owned] = await tx
          .update(learningReview)
          .set({ state: "completed", result, completedAt: typedSQL`now()` })
          .where(ownedWhere)
          .returning({ id: learningReview.id });
        if (!owned)
          throw new CommandError("conflict", "Learning review lost ownership before settlement");
        if (result.proposals.length)
          await tx.insert(learningProposal).values(
            result.proposals.map((content, ordinal) => ({
              id: crypto.randomUUID(),
              reviewId: admitted.id,
              ordinal,
              content,
            })),
          );
        await notifyLearningInvalidation(tx, admitted.projectId, { includeSystemUsage: true });
      });
    } catch (cause) {
      const reviewOwned = and(
        eq(learningReview.id, admitted.id),
        eq(learningReview.state, "running"),
        eq(learningReview.ownerToken, admitted.token),
      );
      if (
        cause instanceof ComputeCapacityError ||
        (cause instanceof SubstrateRPCError && cause.code === "ResourceExhausted")
      ) {
        await database.client.begin(async (sql) => {
          const tx = drizzleTransaction(sql);
          await tx
            .update(caseTable)
            .set({ batchId: null })
            .where(eq(caseTable.batchId, admitted.id));
          await tx.delete(learningReview).where(reviewOwned);
          await notifyLearningInvalidation(tx, admitted.projectId);
        });
      } else {
        await database.db
          .update(learningReview)
          .set({ state: "failed", reason: failureReason(cause), completedAt: typedSQL`now()` })
          .where(reviewOwned);
        await notifyLearningInvalidation(database.db, admitted.projectId);
      }
      await createUsageJournal(database).abandon(`learning:${admitted.id}`);
    } finally {
      await stopRenewal();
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

  async function runQueue<T>(
    items: readonly T[],
    maxRuns: number,
    runItem: (item: T) => Promise<boolean>,
  ) {
    if (maxRuns <= 0 || closed || !items.length) return 0;
    let completed = 0;
    await runBounded(
      items,
      Math.min(2, maxRuns),
      async (item) => {
        if (!closed && completed < maxRuns && (await runItem(item))) completed++;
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
        .returning({ id: learningReview.id, projectId: learningReview.projectId });
      for (const row of expired) await createUsageJournal(database).abandon(`learning:${row.id}`);
      for (const pid of new Set(expired.map((r) => r.projectId)))
        await notifyLearningInvalidation(database.db, pid);

      sourceCursor = await collectLearningCases(database, sourceCursor);
      let didWork = expired.length > 0 || sourceCursor !== null;
      let remaining = 4;
      const reqRuns = await runQueue(await pendingReviewRequests(database.client), remaining, (r) =>
        tryRun(r.projectId, r.kind, r),
      );
      remaining -= reqRuns;
      didWork ||= reqRuns > 0;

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
        const workRuns = await runQueue(projects, remaining, (e) => {
          projectCursor = e.key;
          return tryRun(e.projectId, "work");
        });
        remaining -= workRuns;
        didWork ||= workRuns > 0;
      }
      if (!closed && remaining > 0) {
        const auditRuns = await runQueue(
          await queryDueRepoAuditProjects(drizzleTransaction(database.client)),
          remaining,
          (pid) => tryRun(pid, "repo-audit"),
        );
        didWork ||= auditRuns > 0;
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
      for (const c of running) c.abort();
    },
  };
}
