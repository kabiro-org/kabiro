import { createHash } from "node:crypto";
import { and, eq, gt, inArray, isNull, lt, sql as typedSQL } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { learningCase as caseTable, learningProposal, learningReview } from "#db/schema";
import {
  type LearningCase,
  LearningResultRejected,
  learningBatchDue,
  learningBatchSize,
  learningRubric,
  validateLearningResult,
} from "#domain/learning";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { assertSpendingBudgetIn, createUsageJournal } from "../../platform/usage/api";
import { recordedMastraUsage } from "../../platform/usage/record-mastra";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import {
  createDefaultModelConnections,
  type createModelConnections,
  createModelSettingsController,
} from "../models/api";
import { knownModelRejection } from "../models/execution-policy";
import { installationPlanningConnection } from "../models/resolver";
import { startLeaseRenewal } from "../turn-authority/api";
import { reviewWork } from "./judge";
import { collectLearningCases, type LearningSourceCursor } from "./sources";
import {
  eligiblePendingCasePredicate,
  hasRunningReview,
  type LearningScope,
  learningAuthorityIn,
  learningEnabledIn,
  learningRejectionReason,
  pendingReviewRequests,
  type ReviewRequest,
  readLearningCaseSnapshot,
  serializeLearningGroup,
  storeLearningReviewInput,
} from "./support";

type Database = ReturnType<typeof createDatabase>;
type WorkerDrizzle = ReturnType<typeof drizzleTransaction>;
type PreparedInput = { digest: string; stored: unknown };
type ReadyBatch = { cases: LearningCase[]; manager: boolean; candidates: string[] };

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
  scope: LearningScope,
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
    manager:
      cases.some((item) => item.activity === "setup") || Boolean(request && scope.ownerId === null),
    candidates: request ? [request.actorId] : [...new Set(rows.map((row) => row.reviewerId))],
  };
}

async function findAuthorizedActor(
  sql: Database["client"] | DatabaseTransaction,
  scope: LearningScope,
  candidates: readonly string[],
  managerOnly: boolean,
  lock: boolean,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (scope.ownerId && scope.ownerId !== candidate) continue;
    try {
      if (lock) {
        await learningAuthorityIn(sql as DatabaseTransaction, candidate, { ...scope, managerOnly });
      } else {
        await projectAuthorityIn(sql, candidate, scope.projectId, managerOnly, false);
        if (scope.developerOnly)
          await projectDevelopmentAuthorityIn(sql, candidate, scope.projectId, false);
      }
      return candidate;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
    }
  }
  return undefined;
}

async function admitInTransaction(
  database: Database,
  sql: DatabaseTransaction,
  scope: LearningScope,
  preview: ReadyBatch,
  models: ReturnType<typeof createModelSettingsController>,
  connections: ReturnType<typeof createModelConnections>,
  decodedById: Map<string, LearningCase>,
  preparedInput: PreparedInput,
  request?: ReviewRequest,
) {
  const db = drizzleTransaction(sql);
  // Strict global lock order: account_access -> project_membership -> project -> learning_case.
  const actorId = await findAuthorizedActor(sql, scope, preview.candidates, preview.manager, true);
  if (!actorId) return null;

  const modelId = await models.resolve("planning", sql, {
    projectID: scope.projectId,
    userID: actorId,
    personal: false,
  });
  const reference = (await connections.reference("planning", sql)) ?? null;
  const fallback = reference ? null : installationPlanningConnection();
  if (!(await learningEnabledIn(sql, scope.projectId, scope.ownerId))) return null;
  if (await hasRunningReview(db, scope)) return null;
  try {
    await assertSpendingBudgetIn(database, sql, {
      projectID: scope.projectId,
      userID: null,
      purpose: "learning",
      modelID: modelId,
      modelConnection: reference ?? undefined,
    });
  } catch (cause) {
    if (cause instanceof CommandError && cause.code === "conflict") return null;
    throw cause;
  }

  const locked = await selectPendingCaseBatch(db, scope, decodedById, request, true);
  if (locked.status === "empty") return null;
  if (locked.status === "needs-decode") return { retry: { decode: locked.missing } } as const;

  const digest = hash(locked.cases);
  if ((locked.manager && !preview.manager) || preparedInput.digest !== digest)
    return { retry: { preview: locked, digest } } as const;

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

export function createLearningWorker(
  database: Database,
  input: { signingKey: string; review?: typeof reviewWork },
) {
  const models = createModelSettingsController(database);
  const connections = createDefaultModelConnections(database, { signingKey: input.signingKey });
  const running = new Set<AbortController>();
  let sweeping = false;
  let closed = false;
  let groupCursor = "";
  let sourceCursor: LearningSourceCursor | null = null;

  async function admit(scope: LearningScope, request?: ReviewRequest) {
    return serializeLearningGroup(scope, async () => {
      const decodedById = new Map<string, LearningCase>();
      const initial = await selectPendingCaseBatch(database.db, scope, decodedById, request, false);
      if (initial.status !== "ready") return null;
      if (
        (await hasRunningReview(database.db, scope)) ||
        !(await learningEnabledIn(database.client, scope.projectId, scope.ownerId, false)) ||
        !(await findAuthorizedActor(
          database.client,
          scope,
          initial.candidates,
          initial.manager,
          false,
        ))
      )
        return null;

      let preview: ReadyBatch = initial;
      let prepared: PreparedInput = {
        digest: hash(initial.cases),
        stored: await storeLearningReviewInput(initial.cases),
      };
      for (let attempt = 0; attempt < 4; attempt++) {
        const outcome = await database.client.begin((sql) =>
          admitInTransaction(
            database,
            sql,
            scope,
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
          .set({ state: "completed", result, completedAt: typedSQL`now()` })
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
      await database.db
        .update(learningReview)
        .set({
          state: "failed",
          reason: rejected
            ? learningRejectionReason(
                cause,
                "The model's review did not match the evidence it was given, so it was discarded. It will not be repeated automatically.",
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

  async function tryRunGroup(scope: LearningScope, request?: ReviewRequest): Promise<boolean> {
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

  const MAX_SWEEP_GROUPS = 8;
  const SWEEP_CONCURRENCY = 4;

  async function runPendingGroups(maxGroups: number): Promise<number> {
    if (maxGroups <= 0 || closed) return 0;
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
    let completed = 0;
    await runBounded(
      groups,
      Math.min(SWEEP_CONCURRENCY, maxGroups),
      async (group) => {
        if (closed || completed >= maxGroups) return;
        groupCursor = group.key;
        if (await tryRunGroup(group)) completed++;
      },
      { shouldStop: () => closed || completed >= maxGroups },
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
      let remaining = MAX_SWEEP_GROUPS;
      const requests = await pendingReviewRequests(database.client);
      if (requests.length > 0 && !closed) {
        await runBounded(
          requests,
          Math.min(SWEEP_CONCURRENCY, remaining),
          async (req) => {
            if (closed || remaining <= 0) return;
            if (await tryRunGroup(req, req)) {
              didWork = true;
              remaining--;
            }
          },
          { shouldStop: () => closed || remaining <= 0 },
        );
      }
      if (!closed && remaining > 0 && (await runPendingGroups(remaining)) > 0) didWork = true;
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
