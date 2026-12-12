import { createHash } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, lt, sql as typedSQL } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { learningCase as caseTable, learningProposal, learningReview } from "#db/schema";
import {
  type LearningCase,
  LearningResultRejected,
  learningBatchDue,
  learningBatchSize,
  learningRubric,
  maxCalibrationGrades,
} from "#domain/learning";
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
import { createLearningAutomation } from "./automation";
import { calibrationCases, calibrationPassed } from "./calibration";
import { reviewWork, workReviewInstructions } from "./judge";
import {
  type PriorProposal,
  priorProposalEvidence,
  validateWorkReviewResult,
} from "./prior-proposals";
import type { replayPlanning } from "./replay";
import { collectLearningCases, type LearningSourceCursor } from "./sources";
import {
  calibrationReviewInputMarker,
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

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function resolveJudgeModelIn(
  sql: DatabaseTransaction,
  models: ReturnType<typeof createModelSettingsController>,
  connections: ReturnType<typeof createModelConnections>,
  projectId: string,
  actorId: string,
) {
  const modelId = await models.resolve("planning", sql, {
    projectID: projectId,
    userID: actorId,
    personal: false,
  });
  const reference = await connections.reference("planning", sql);
  const fallback = reference ? null : installationPlanningConnection();
  return {
    modelId,
    reference: reference ?? null,
    fallback,
    judgeKey: hash({
      modelId,
      reference,
      endpoint: fallback?.baseURL ?? null,
      rubric: learningRubric,
      instructions: workReviewInstructions,
      calibration: calibrationCases,
    }),
  };
}

async function resolveReviewKind(
  db: WorkerDrizzle,
  judgeKey: string,
): Promise<"work" | "calibration" | null> {
  const calibrations = await db
    .select({ state: learningReview.state, calibrated: learningReview.calibrated })
    .from(learningReview)
    .where(and(eq(learningReview.judgeKey, judgeKey), eq(learningReview.kind, "calibration")))
    .orderBy(desc(learningReview.createdAt));
  const latest = calibrations[0];
  const wrongGrades = calibrations.filter((c) => c.state === "completed" && !c.calibrated).length;
  if (
    latest &&
    (latest.state !== "completed" || (!latest.calibrated && wrongGrades >= maxCalibrationGrades))
  )
    return null;
  return latest?.calibrated ? "work" : "calibration";
}

async function attachPriorProposals(
  db: WorkerDrizzle,
  scope: Group,
  managerOnly: boolean,
  judgeKey: string,
  firstCase: LearningCase | undefined,
) {
  if (!firstCase || firstCase.evidence.length >= 24) return;
  const previous: PriorProposal[] = await db
    .select({
      id: learningProposal.id,
      state: learningProposal.state,
      content: typedSQL<PriorProposal["content"]>`${learningProposal.content}`,
      applicationState: typedSQL<
        "applied" | "reverted" | null
      >`${learningProposal.application}->>'state'`,
    })
    .from(learningProposal)
    .innerJoin(learningReview, eq(learningReview.id, learningProposal.reviewId))
    .where(
      and(
        eq(learningReview.projectId, scope.projectId),
        ownerPredicate(learningReview.ownerId, scope.ownerId),
        eq(learningReview.developerOnly, scope.developerOnly),
        managerOnly
          ? undefined
          : typedSQL<boolean>`not(${learningReview.input} @> '[{"activity":"setup"}]'::jsonb)`,
      ),
    )
    .orderBy(desc(learningReview.createdAt), learningProposal.ordinal)
    .limit(12);
  if (previous.length) firstCase.evidence.push(priorProposalEvidence(previous, judgeKey));
}

async function selectPendingCaseBatch(
  db: WorkerDrizzle,
  scope: Group,
  decodedById: ReadonlyMap<string, LearningCase>,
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
  const missing = rows.filter((row) => !decodedById.has(row.id));
  if (missing.length) return { status: "needs-decode" as const, missing };
  const cases = rows.flatMap((row) => {
    const item = decodedById.get(row.id);
    return item ? [{ ...item, evidence: [...item.evidence] }] : [];
  });
  if (request ? !cases.length : !learningBatchDue(cases)) return { status: "empty" as const };
  while (cases.length > 1 && Buffer.byteLength(JSON.stringify(cases)) > 128 * 1024) cases.pop();
  const managerOnly = cases.some((item) => item.activity === "setup");
  const manager = managerOnly || Boolean(request && scope.ownerId === null);
  const candidates = request ? [request.actorId] : [...new Set(rows.map((row) => row.reviewerId))];
  return { status: "ready" as const, cases, managerOnly, manager, candidates };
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

async function admitInTransaction(
  sql: DatabaseTransaction,
  scope: Group,
  models: ReturnType<typeof createModelSettingsController>,
  connections: ReturnType<typeof createModelConnections>,
  decodedById: ReadonlyMap<string, LearningCase>,
  request?: ReviewRequest,
  preparedInput?: PreparedInput,
) {
  const db = drizzleTransaction(sql);
  // Preview eligible cases unlocked first so we can decode any missing object-storage
  // snapshots outside the transaction and acquire locks in strict global order:
  // account_access -> project_membership -> project -> learning_case.
  const preview = await selectPendingCaseBatch(db, scope, decodedById, request, false);
  if (preview.status === "needs-decode") return { needsDecode: preview.missing } as const;
  if (preview.status === "empty") return null;

  const actorId = await findAuthorizedActorIn(sql, scope, preview.candidates, preview.manager);
  if (!actorId) return null;

  const { modelId, reference, fallback, judgeKey } = await resolveJudgeModelIn(
    sql,
    models,
    connections,
    scope.projectId,
    actorId,
  );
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
  if (locked.status === "needs-decode") return { needsDecode: locked.missing } as const;
  if (locked.status === "empty") return null;
  if (locked.manager && !preview.manager) return { needsDecode: [] } as const;

  const { cases, managerOnly, manager } = locked;
  const kind = await resolveReviewKind(db, judgeKey);
  if (!kind) return null;

  const admittedCases: LearningCase[] = kind === "work" ? cases : calibrationCases;
  if (kind === "work")
    await attachPriorProposals(db, scope, managerOnly, judgeKey, admittedCases[0]);

  const inputDigest = hash(admittedCases);
  if (kind === "work" && preparedInput?.digest !== inputDigest)
    return { needsEncode: { digest: inputDigest, admittedCases } } as const;

  const id = crypto.randomUUID();
  const token = crypto.randomUUID();
  await db.insert(learningReview).values({
    id,
    projectId: scope.projectId,
    ownerId: scope.ownerId,
    developerOnly: scope.developerOnly,
    reviewerId: actorId,
    kind,
    rubric: learningRubric,
    modelId,
    modelConnection: reference,
    judgeKey,
    state: "running",
    input: kind === "calibration" ? calibrationReviewInputMarker() : preparedInput?.stored,
    inputDigest,
    ownerToken: token,
    ownerExpiresAt: typedSQL`now()+interval '2 minutes'`,
  });
  if (kind === "work")
    await db
      .update(caseTable)
      .set({ batchId: id })
      .where(
        and(
          inArray(
            caseTable.id,
            cases.map((i) => i.id),
          ),
          isNull(caseTable.batchId),
        ),
      );
  return {
    ...scope,
    managerOnly: manager,
    id,
    token,
    actorId,
    kind,
    modelId,
    reference,
    fallback,
    cases: admittedCases,
  };
}

async function expireRunningReviews(database: Database) {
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
}

export function createLearningWorker(
  database: Database,
  input: {
    signingKey: string;
    review?: typeof reviewWork;
    replay?: typeof replayPlanning;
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

  const automation = createLearningAutomation(database, {
    modelIn: (sql, scope, actorId) =>
      resolveJudgeModelIn(sql, models, connections, scope.projectId, actorId),
    connect: async (model) => {
      if (model.reference)
        return connections.resolve(model.reference.connectionID, model.reference.version);
      if (!model.fallback)
        throw new CommandError("unavailable", "The admitted review model is unavailable");
      return model.fallback;
    },
    ...(input.review ? { review: input.review } : {}),
    ...(input.replay ? { replay: input.replay } : {}),
  });

  async function admit(scope: Group, request?: ReviewRequest) {
    return serializeLearningGroup(scope, async () => {
      // Decode object-storage case snapshots outside any locked transaction.
      const candidateRows = await database.db
        .select({ id: caseTable.id, snapshot: caseTable.snapshot })
        .from(caseTable)
        .where(eligiblePendingCasePredicate(database.db, scope))
        .orderBy(caseTable.settledAt, caseTable.id)
        .limit(request?.cases ?? learningBatchSize);
      if (!candidateRows.length) return null;
      const decodedById = new Map<string, LearningCase>();
      await Promise.all(
        candidateRows.map(async (row) => {
          decodedById.set(row.id, await readLearningCaseSnapshot(row.snapshot));
        }),
      );

      let prepared: PreparedInput | undefined;
      for (let attempt = 0; attempt < 4; attempt++) {
        const outcome = await database.client.begin((sql) =>
          admitInTransaction(sql, scope, models, connections, decodedById, request, prepared),
        );
        if (!outcome) return null;
        if ("needsDecode" in outcome) {
          await Promise.all(
            outcome.needsDecode.map(async (row) => {
              decodedById.set(row.id, await readLearningCaseSnapshot(row.snapshot));
            }),
          );
          continue;
        }
        if ("needsEncode" in outcome) {
          prepared = {
            digest: outcome.needsEncode.digest,
            stored: await storeLearningReviewInput("work", outcome.needsEncode.admittedCases),
          };
          continue;
        }
        return outcome;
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
    const authorize = async () => {
      controller.signal.throwIfAborted();
      await database.client.begin(async (sql) => {
        await learningAuthorityIn(sql, admitted.actorId, admitted);
        if (!(await learningEnabledIn(sql, admitted.projectId, admitted.ownerId)))
          throw new CommandError("forbidden", "Learning is paused");
        const [owned] = await drizzleTransaction(sql)
          .update(learningReview)
          .set({ ownerExpiresAt: typedSQL`now()+interval '2 minutes'` })
          .where(ownedWhere)
          .returning({ id: learningReview.id });
        if (!owned) throw new CommandError("conflict", "Work review ownership expired");
      });
    };
    let renewal: Promise<unknown> | undefined;
    const renewalTimer = setInterval(() => {
      if (renewal) return;
      renewal = authorize()
        .catch(() => controller.abort())
        .finally(() => {
          renewal = undefined;
        });
    }, 15_000);
    renewalTimer.unref();

    try {
      await authorize();
      const connection = admitted.reference
        ? await connections.resolve(admitted.reference.connectionID, admitted.reference.version)
        : admitted.fallback;
      if (!connection)
        throw new CommandError("unavailable", "The admitted review model is unavailable");
      const result = validateWorkReviewResult(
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
      clearInterval(renewalTimer);
      await renewal;
      await database.client.begin(async (sql) => {
        await learningAuthorityIn(sql, admitted.actorId, admitted);
        if (!(await learningEnabledIn(sql, admitted.projectId, admitted.ownerId)))
          throw new CommandError("forbidden", "Learning is paused");
        const db = drizzleTransaction(sql);
        const [owned] = await db
          .update(learningReview)
          .set({
            state: "completed",
            result,
            calibrated: admitted.kind === "calibration" ? calibrationPassed(result) : null,
            completedAt: typedSQL`now()`,
          })
          .where(ownedWhere)
          .returning({ id: learningReview.id });
        if (!owned)
          throw new CommandError("conflict", "Work review lost ownership before settlement");
        if (admitted.kind === "work")
          for (const [ordinal, proposal] of result.proposals.entries())
            await db.insert(learningProposal).values({
              id: crypto.randomUUID(),
              reviewId: admitted.id,
              ordinal,
              content: proposal,
            });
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
      clearInterval(renewalTimer);
      await renewal;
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

  async function runPendingGroups() {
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
      if (await tryRunGroup(group)) break;
    }
  }

  async function sweep() {
    if (closed || sweeping) return;
    sweeping = true;
    try {
      await expireRunningReviews(database);
      sourceCursor = await collectLearningCases(database, sourceCursor);
      if (await automation.sweep()) return;
      for (const req of await pendingReviewRequests(database.client)) {
        if (closed) return;
        if (
          await tryRunGroup(
            { projectId: req.projectId, ownerId: req.ownerId, developerOnly: req.developerOnly },
            req,
          )
        )
          return;
      }
      await runPendingGroups();
    } finally {
      sweeping = false;
    }
  }

  return {
    sweep,
    close() {
      closed = true;
      automation.close();
      for (const controller of running) controller.abort();
    },
  };
}
