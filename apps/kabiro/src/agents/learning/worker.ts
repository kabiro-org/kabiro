import { createHash } from "node:crypto";
import { and, eq, gt, inArray, isNull, lt, sql as typedSQL } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { learningCase as caseTable, learningProposal, learningReview, project } from "#db/schema";
import {
  type LearningCase,
  LearningResultRejected,
  learningBatchDue,
  learningBatchSize,
  learningRubric,
  validateLearningResult,
} from "#domain/learning";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { createUsageJournal } from "../../platform/usage/api";
import { recordedMastraUsage } from "../../platform/usage/record-mastra";
import { CommandError } from "../../shared/command-error";
import {
  createModelConnections,
  createModelSettingsController,
  createOpenBaoModelSecrets,
} from "../models/api";
import { knownModelRejection } from "../models/execution-policy";
import { installationPlanningConnection } from "../models/resolver";
import { startLeaseRenewal } from "../turn-authority/api";
import { reviewWork } from "./judge";
import { collectLearningCases, type LearningSourceCursor } from "./sources";
import {
  eligiblePendingCasePredicate,
  learningAuthorityIn,
  learningEnabledIn,
  learningRejectionReason,
  ownerPredicate,
  pendingReviewRequests,
  type ReviewRequest,
  readLearningCaseSnapshot,
  serializeLearningGroup,
  storeLearningReviewInput,
} from "./support";

type Database = ReturnType<typeof createDatabase>;
type WorkerDrizzle = ReturnType<typeof drizzleTransaction>;
type Group = { projectId: string; ownerId: string | null; developerOnly: boolean };
type PreparedInput = { digest: string; stored: unknown };
type ReadyBatch = { cases: LearningCase[]; manager: boolean; candidates: string[] };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function selectPendingCaseBatch(
  db: WorkerDrizzle,
  scope: Group,
  decodedById: Map<string, LearningCase>,
  request: ReviewRequest | undefined,
  lock: boolean,
) {
  const query = db
    .select({ id: caseTable.id, snapshot: caseTable.snapshot, reviewerId: caseTable.reviewerId })
    .from(caseTable)
    .where(eligiblePendingCasePredicate(db, scope))
    .orderBy(caseTable.settledAt, caseTable.id)
    .limit(request?.cases ?? learningBatchSize);
  const rows = lock ? await query.for("update") : await query;
  if (!rows.length) return { status: "empty" as const };
  const missing = rows.filter((row) => !decodedById.has(row.id));
  if (missing.length) {
    if (lock) return { status: "needs-decode" as const, missing };
    await Promise.all(
      missing.map(async (row) => {
        decodedById.set(row.id, await readLearningCaseSnapshot(row.snapshot));
      }),
    );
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
    manager:
      cases.some((item) => item.activity === "setup") || Boolean(request && scope.ownerId === null),
    candidates: request ? [request.actorId] : [...new Set(rows.map((row) => row.reviewerId))],
  };
}

async function findAuthorizedActorIn(
  sql: DatabaseTransaction,
  scope: Group,
  candidates: readonly string[],
  managerOnly: boolean,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      await learningAuthorityIn(sql, candidate, { ...scope, managerOnly });
      return candidate;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
    }
  }
  return undefined;
}

async function isLearningPreAdmitReady(
  database: Database,
  scope: Group,
  preview: ReadyBatch,
): Promise<boolean> {
  const [[policyRow], [busy]] = await Promise.all([
    database.db
      .select({ learningPolicy: project.learningPolicy })
      .from(project)
      .where(eq(project.id, scope.projectId))
      .limit(1),
    database.db
      .select({ id: learningReview.id })
      .from(learningReview)
      .where(
        and(
          eq(learningReview.projectId, scope.projectId),
          ownerPredicate(learningReview.ownerId, scope.ownerId),
          eq(learningReview.developerOnly, scope.developerOnly),
          eq(learningReview.state, "running"),
        ),
      )
      .limit(1),
  ]);
  if (busy) return false;
  const policies = policyRow?.learningPolicy;
  if (
    policies &&
    (policies["project"]?.enabled === false ||
      (scope.ownerId !== null && policies[scope.ownerId]?.enabled === false))
  ) {
    return false;
  }
  for (const candidate of preview.candidates) {
    if (scope.ownerId && scope.ownerId !== candidate) continue;
    try {
      await projectAuthorityIn(database.client, candidate, scope.projectId, preview.manager, false);
      if (scope.developerOnly) {
        await projectDevelopmentAuthorityIn(database.client, candidate, scope.projectId, false);
      }
      return true;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
    }
  }
  return false;
}

async function admitInTransaction(
  sql: DatabaseTransaction,
  scope: Group,
  preview: ReadyBatch,
  models: ReturnType<typeof createModelSettingsController>,
  connections: ReturnType<typeof createModelConnections>,
  decodedById: Map<string, LearningCase>,
  request?: ReviewRequest,
  preparedInput?: PreparedInput,
) {
  const db = drizzleTransaction(sql);
  // Strict global lock order: account_access -> project_membership -> project -> learning_case.
  const actorId = await findAuthorizedActorIn(sql, scope, preview.candidates, preview.manager);
  if (!actorId) return null;

  const modelId = await models.resolve("planning", sql, {
    projectID: scope.projectId,
    userID: actorId,
    personal: false,
  });
  const reference = (await connections.reference("planning", sql)) ?? null;
  const fallback = reference ? null : installationPlanningConnection();
  if (!(await learningEnabledIn(sql, scope.projectId, scope.ownerId))) return null;
  const [busy] = await db
    .select({ id: learningReview.id })
    .from(learningReview)
    .where(
      and(
        eq(learningReview.projectId, scope.projectId),
        ownerPredicate(learningReview.ownerId, scope.ownerId),
        eq(learningReview.developerOnly, scope.developerOnly),
        eq(learningReview.state, "running"),
      ),
    );
  if (busy) return null;

  const locked = await selectPendingCaseBatch(db, scope, decodedById, request, true);
  if (locked.status === "empty") return null;
  if (locked.status === "needs-decode") return { retry: { decode: locked.missing } } as const;

  const digest = hash(locked.cases);
  if (locked.manager && !preview.manager) {
    return {
      retry: {
        preview: locked,
        ...(preparedInput?.digest !== digest ? { encodeDigest: digest } : {}),
      },
    } as const;
  }
  if (preparedInput?.digest !== digest)
    return { retry: { preview: locked, encodeDigest: digest } } as const;

  const id = crypto.randomUUID();
  const token = crypto.randomUUID();
  await db.insert(learningReview).values({
    id,
    projectId: scope.projectId,
    ownerId: scope.ownerId,
    developerOnly: scope.developerOnly,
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
    ...scope,
    managerOnly: locked.manager,
    id,
    token,
    actorId,
    modelId,
    reference,
    fallback,
    cases: locked.cases,
  };
}

async function expireRunningReviews(database: Database): Promise<boolean> {
  const expired = await database.db
    .update(learningReview)
    .set({
      state: "uncertain",
      completedAt: typedSQL`now()`,
      reason: "Review ownership expired. The paid call will not be repeated automatically.",
    })
    .where(
      and(eq(learningReview.state, "running"), lt(learningReview.ownerExpiresAt, typedSQL`now()`)),
    )
    .returning({ id: learningReview.id });
  for (const row of expired) await createUsageJournal(database).abandon(`learning:${row.id}`);
  return expired.length > 0;
}

export function createLearningWorker(
  database: Database,
  input: {
    signingKey: string;
    review?: typeof reviewWork;
  },
) {
  const models = createModelSettingsController(database);
  const connections = createModelConnections(
    database,
    createOpenBaoModelSecrets(),
    input.signingKey,
    process.env["KABIRO_MODEL_ALLOWED_ORIGINS"]
      ?.split(",")
      .map((item) => item.trim())
      .filter(Boolean) ?? [],
  );
  const running = new Set<AbortController>();
  let sweeping = false;
  let closed = false;
  let groupCursor = "";
  let sourceCursor: LearningSourceCursor | null = null;

  async function runAdmitAttempts(
    scope: Group,
    initial: ReadyBatch,
    decodedById: Map<string, LearningCase>,
    request?: ReviewRequest,
  ) {
    let preview: ReadyBatch = initial;
    // Pre-store initial.cases outside the lock so attempt 0 commits in one
    // transaction on the happy path instead of always aborting to encode.
    let prepared: PreparedInput = {
      digest: hash(initial.cases),
      stored: await storeLearningReviewInput(initial.cases),
    };
    for (let attempt = 0; attempt < 4; attempt++) {
      const outcome = await database.client.begin((sql) =>
        admitInTransaction(
          sql,
          scope,
          preview,
          models,
          connections,
          decodedById,
          request,
          prepared,
        ),
      );
      if (!outcome || !("retry" in outcome)) return outcome;
      if ("decode" in outcome.retry) {
        await Promise.all(
          outcome.retry.decode.map(async (row) => {
            decodedById.set(row.id, await readLearningCaseSnapshot(row.snapshot));
          }),
        );
      }
      if ("preview" in outcome.retry) preview = outcome.retry.preview;
      if ("encodeDigest" in outcome.retry && outcome.retry.encodeDigest) {
        prepared = {
          digest: outcome.retry.encodeDigest,
          stored: await storeLearningReviewInput(preview.cases),
        };
      }
    }
    return null;
  }

  async function admit(scope: Group, request?: ReviewRequest) {
    return serializeLearningGroup(scope, async () => {
      // Decode object-storage case snapshots and filter due batches outside any PG lock.
      const decodedById = new Map<string, LearningCase>();
      const initial = await selectPendingCaseBatch(database.db, scope, decodedById, request, false);
      if (initial.status !== "ready") return null;
      if (!(await isLearningPreAdmitReady(database, scope, initial))) return null;
      return runAdmitAttempts(scope, initial, decodedById, request);
    });
  }

  async function execute(admitted: NonNullable<Awaited<ReturnType<typeof admit>>>) {
    const controller = new AbortController();
    running.add(controller);
    const ownedWhere = and(
      eq(learningReview.id, admitted.id),
      eq(learningReview.ownerToken, admitted.token),
      eq(learningReview.state, "running"),
      gt(learningReview.ownerExpiresAt, typedSQL`now()`),
    );
    const verifyReviewAuthorityIn = async (sql: DatabaseTransaction) => {
      await learningAuthorityIn(sql, admitted.actorId, admitted);
      if (!(await learningEnabledIn(sql, admitted.projectId, admitted.ownerId)))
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
        if (!owned) throw new CommandError("conflict", "Work review ownership expired");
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
      const connection = admitted.reference
        ? await connections.resolve(admitted.reference.connectionID, admitted.reference.version)
        : admitted.fallback;
      if (!connection)
        throw new CommandError("unavailable", "The admitted review model is unavailable");
      const result = validateLearningResult(
        await (input.review ?? reviewWork)({
          cases: admitted.cases,
          modelId: admitted.modelId,
          connection,
          signal: controller.signal,
          authorize,
          usage: recordedMastraUsage(database, {
            id: `learning:${admitted.id}`,
            projectID: admitted.projectId,
            userID: admitted.actorId,
            purpose: "learning",
            provider: connection.provider ?? "openai",
            model: admitted.modelId,
          }),
        }),
        admitted.cases,
      );
      await stopRenewal();
      await database.client.begin(async (sql) => {
        await verifyReviewAuthorityIn(sql);
        const db = drizzleTransaction(sql);
        const [owned] = await db
          .update(learningReview)
          .set({
            state: "completed",
            result,
            completedAt: typedSQL`now()`,
          })
          .where(ownedWhere)
          .returning({ id: learningReview.id });
        if (!owned)
          throw new CommandError("conflict", "Work review lost ownership before settlement");
        if (result.proposals.length) {
          await db.insert(learningProposal).values(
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
      const rejected = cause instanceof LearningResultRejected;
      const state = knownModelRejection(cause) || rejected ? "failed" : "uncertain";
      await database.db
        .update(learningReview)
        .set({
          state,
          reason: rejected
            ? learningRejectionReason(
                cause,
                "The model's review did not match the evidence it was given, so it was discarded. It will not be repeated automatically.",
              )
            : state === "failed"
              ? "The model rejected this review."
              : "Review outcome is unconfirmed. It will not be repeated automatically.",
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

  async function tryRunGroup(scope: Group, request?: ReviewRequest): Promise<boolean> {
    try {
      const admitted = await admit(scope, request);
      if (!admitted) return false;
      await execute(admitted);
      return true;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
      return false;
    }
  }

  async function runPendingGroups(): Promise<boolean> {
    const groupKey = typedSQL<string>`${caseTable.projectId}::text||':'||coalesce(${caseTable.ownerId}::text,'project')||':'||${caseTable.developerOnly}::text`;
    const load = (cursor: string) =>
      database.db
        .select({
          projectId: caseTable.projectId,
          ownerId: caseTable.ownerId,
          developerOnly: caseTable.developerOnly,
          key: groupKey,
        })
        .from(caseTable)
        .where(and(eq(caseTable.selected, true), isNull(caseTable.batchId), gt(groupKey, cursor)))
        .groupBy(caseTable.projectId, caseTable.ownerId, caseTable.developerOnly)
        .orderBy(groupKey)
        .limit(32);
    let groups = await load(groupCursor);
    if (!groups.length && groupCursor) {
      groupCursor = "";
      groups = await load("");
    }
    for (const group of groups) {
      if (closed) break;
      groupCursor = group.key;
      if (await tryRunGroup(group)) return true;
    }
    return false;
  }

  async function sweep(): Promise<boolean> {
    if (closed || sweeping) return false;
    sweeping = true;
    try {
      let didWork = await expireRunningReviews(database);
      sourceCursor = await collectLearningCases(database, sourceCursor);
      if (sourceCursor !== null) didWork = true;
      for (const req of await pendingReviewRequests(database.client)) {
        if (closed) return didWork;
        if (
          await tryRunGroup(
            { projectId: req.projectId, ownerId: req.ownerId, developerOnly: req.developerOnly },
            req,
          )
        )
          return true;
      }
      if (await runPendingGroups()) didWork = true;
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
