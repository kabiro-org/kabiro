import { createHash } from "node:crypto";
import {
  and,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql as typedSQL,
} from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  learningCase as caseTable,
  learningProposal,
  learningReview,
  projectMembership,
} from "#db/schema";
import {
  type LearningCase,
  LearningResultRejected,
  learningBatchDue,
  learningBatchSize,
  learningRubric,
  legacyWikiCallPattern,
  maxCalibrationGrades,
} from "#domain/conversation/learning";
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
import { learningAuthorityIn, learningEnabledIn } from "./authority";
import { createLearningAutomation } from "./automation";
import {
  calibrationReviewInputMarker,
  readLearningCaseSnapshot,
  storeLearningReviewInput,
} from "./blobs";
import { calibrationCases, calibrationPassed } from "./calibration";
import { reviewWork } from "./judge";
import { workReviewInstructions } from "./judge-contract";
import {
  type PriorProposal,
  priorProposalEvidence,
  validateWorkReviewResult,
} from "./prior-proposals";
import { learningRejectionReason } from "./rejection-reason";
import type { replayPlanning } from "./replay";
import { pendingReviewRequests, type ReviewRequest } from "./requests";
import { collectLearningCases, type LearningSourceCursor } from "./sources";

type Database = ReturnType<typeof createDatabase>;
type WorkerDrizzle = ReturnType<typeof drizzleTransaction>;
type Group = { projectId: string; ownerId: string | null; developerOnly: boolean };
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function loadPendingCasesForGroup(db: WorkerDrizzle, scope: Group, limit: number) {
  return db
    .select({ snapshot: caseTable.snapshot, reviewerId: caseTable.reviewerId })
    .from(caseTable)
    .where(
      and(
        eq(caseTable.projectId, scope.projectId),
        scope.ownerId === null ? isNull(caseTable.ownerId) : eq(caseTable.ownerId, scope.ownerId),
        eq(caseTable.developerOnly, scope.developerOnly),
        eq(caseTable.selected, true),
        isNull(caseTable.batchId),
        or(
          ne(caseTable.activity, "wiki"),
          typedSQL<boolean>`${caseTable.id} !~ ${legacyWikiCallPattern}`,
        ),
        or(
          ne(caseTable.activity, "setup"),
          exists(
            db
              .select({ userId: projectMembership.userId })
              .from(projectMembership)
              .where(
                and(
                  eq(projectMembership.projectId, caseTable.projectId),
                  eq(projectMembership.userId, caseTable.reviewerId),
                  eq(projectMembership.manageProject, true),
                ),
              ),
          ),
          exists(
            db
              .select({ userId: accountAccess.userId })
              .from(accountAccess)
              .where(
                and(
                  eq(accountAccess.userId, caseTable.reviewerId),
                  isNotNull(accountAccess.administratorSince),
                ),
              ),
          ),
        ),
      ),
    )
    .orderBy(caseTable.settledAt, caseTable.id)
    .limit(limit);
}

async function resolveAdmittedActor(
  sql: DatabaseTransaction,
  scope: Group,
  manager: boolean,
  candidates: readonly string[],
): Promise<string | undefined> {
  // Use an actual commissioner's current authority, never an installation
  // service identity to evade private or Developer-only evidence boundaries.
  for (const candidate of candidates) {
    try {
      await learningAuthorityIn(sql, candidate, {
        ...scope,
        managerOnly: manager,
      });
      return candidate;
    } catch (cause) {
      if (!(cause instanceof CommandError)) throw cause;
    }
  }
  return undefined;
}

async function resolveReviewKind(
  sql: DatabaseTransaction,
  db: WorkerDrizzle,
  judgeKey: string,
): Promise<"work" | "calibration" | null> {
  // Expired or unknown calibration never authorizes another paid call.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`learning-judge:${judgeKey}`}, 0))`;
  const calibrations = await db
    .select({ state: learningReview.state, calibrated: learningReview.calibrated })
    .from(learningReview)
    .where(and(eq(learningReview.judgeKey, judgeKey), eq(learningReview.kind, "calibration")))
    .orderBy(desc(learningReview.createdAt));
  const calibration = calibrations[0];
  // A model can grade the fixed cases wrongly once and rightly the next time. Repeat a
  // completed failing grade a bounded number of times so one unlucky answer does not
  // disable learning for this exact judge. Unknown or rejected calls never repeat.
  const wrongGrades = calibrations.filter(
    (item) => item.state === "completed" && !item.calibrated,
  ).length;
  if (
    calibration &&
    (calibration.state !== "completed" ||
      (!calibration.calibrated && wrongGrades >= maxCalibrationGrades))
  )
    return null;
  return calibration?.calibrated ? "work" : "calibration";
}

async function appendPriorProposals(params: {
  db: WorkerDrizzle;
  scope: Group;
  managerOnly: boolean;
  judgeKey: string;
  firstCase: LearningCase;
}) {
  const { db, scope, managerOnly, judgeKey, firstCase } = params;
  if (firstCase.evidence.length >= 24) return;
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
        scope.ownerId === null
          ? isNull(learningReview.ownerId)
          : eq(learningReview.ownerId, scope.ownerId),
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

async function hasRunningReviewForGroup(db: WorkerDrizzle, scope: Group): Promise<boolean> {
  const [busy] = await db
    .select({ id: learningReview.id })
    .from(learningReview)
    .where(
      and(
        eq(learningReview.projectId, scope.projectId),
        scope.ownerId === null
          ? isNull(learningReview.ownerId)
          : eq(learningReview.ownerId, scope.ownerId),
        eq(learningReview.developerOnly, scope.developerOnly),
        eq(learningReview.state, "running"),
      ),
    );
  return Boolean(busy);
}

function fitCasesToPacketBudget(cases: LearningCase[]) {
  // Split an unusually escape-heavy packet instead of admitting a call
  // that the native input guard would reject before inference.
  while (cases.length > 1 && Buffer.byteLength(JSON.stringify(cases)) > 128 * 1024) cases.pop();
}

async function persistAdmittedReview(params: {
  db: WorkerDrizzle;
  scope: Group;
  actorId: string;
  kind: "work" | "calibration";
  modelId: string;
  reference: unknown;
  judgeKey: string;
  cases: LearningCase[];
  inputDigest: string;
  storedInput: unknown;
}) {
  const {
    db,
    scope,
    actorId,
    kind,
    modelId,
    reference,
    judgeKey,
    cases,
    inputDigest,
    storedInput,
  } = params;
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
    modelConnection: reference ?? null,
    judgeKey,
    state: "running",
    input: storedInput,
    inputDigest,
    ownerToken: token,
    ownerExpiresAt: typedSQL`now()+interval '2 minutes'`,
  });
  if (kind === "work") {
    await db
      .update(caseTable)
      .set({ batchId: id })
      .where(
        and(
          inArray(
            caseTable.id,
            cases.map((item) => item.id),
          ),
          isNull(caseTable.batchId),
        ),
      );
  }
  return { id, token };
}

type PreparedReviewInput = {
  digest: string;
  stored: unknown;
};

async function admitInTransaction(params: {
  sql: DatabaseTransaction;
  scope: Group;
  request?: ReviewRequest | undefined;
  models: ReturnType<typeof createModelSettingsController>;
  connections: ReturnType<typeof createModelConnections>;
  preparedInput?: PreparedReviewInput | undefined;
}) {
  const { sql, scope, request, models, connections, preparedInput } = params;
  const key = `${scope.projectId}:${scope.ownerId ?? "project"}:${scope.developerOnly}`;
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`learning:${key}`}, 0))`;
  const db = drizzleTransaction(sql);
  if (!(await learningEnabledIn(sql, scope.projectId, scope.ownerId))) return null;
  if (await hasRunningReviewForGroup(db, scope)) return null;
  const rows = await loadPendingCasesForGroup(db, scope, request?.cases ?? learningBatchSize);
  const cases = await Promise.all(rows.map((row) => readLearningCaseSnapshot(row.snapshot)));
  if (request ? !cases.length : !learningBatchDue(cases)) return null;
  fitCasesToPacketBudget(cases);
  const managerOnly = cases.some((item) => item.activity === "setup");
  // Spending on shared work needs the same current Project manager as pausing it.
  const manager = managerOnly || Boolean(request && scope.ownerId === null);
  const candidates = request ? [request.actorId] : [...new Set(rows.map((row) => row.reviewerId))];
  const actorId = await resolveAdmittedActor(sql, scope, manager, candidates);
  if (!actorId) return null;
  const modelId = await models.resolve("planning", sql, {
    projectID: scope.projectId,
    userID: actorId,
    personal: false,
  });
  const reference = await connections.reference("planning", sql);
  // Missing configuration is not an uncertain paid attempt. Keep the
  // source pending until an actual model connection is available.
  const fallback = reference ? null : installationPlanningConnection();
  const judgeKey = hash({
    modelId,
    reference,
    endpoint: fallback?.baseURL ?? null,
    rubric: learningRubric,
    instructions: workReviewInstructions,
    calibration: calibrationCases,
  });
  const kind = await resolveReviewKind(sql, db, judgeKey);
  if (!kind) return null;
  const admittedCases = kind === "work" ? cases : calibrationCases;
  if (kind === "work" && admittedCases[0]) {
    await appendPriorProposals({
      db,
      scope,
      managerOnly,
      judgeKey,
      firstCase: admittedCases[0],
    });
  }
  const inputDigest = hash(admittedCases);
  if (kind === "work" && preparedInput?.digest !== inputDigest) {
    return { needsEncode: { digest: inputDigest, admittedCases } } as const;
  }
  const storedInput =
    kind === "calibration" ? calibrationReviewInputMarker() : preparedInput?.stored;
  const { id, token } = await persistAdmittedReview({
    db,
    scope,
    actorId,
    kind,
    modelId,
    reference,
    judgeKey,
    cases,
    inputDigest,
    storedInput,
  });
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

async function abandonExpiredReviews(database: Database) {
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

async function loadPendingGroups(database: Database, cursor: string) {
  const groupKey = typedSQL<string>`${caseTable.projectId}::text||':'||coalesce(${caseTable.ownerId}::text,'project')||':'||${caseTable.developerOnly}::text`;
  return database.db
    .select({
      projectId: caseTable.projectId,
      ownerId: caseTable.ownerId,
      developerOnly: caseTable.developerOnly,
      key: groupKey,
    })
    .from(caseTable)
    .where(
      and(
        eq(caseTable.selected, true),
        isNull(caseTable.batchId),
        or(
          ne(caseTable.activity, "wiki"),
          typedSQL<boolean>`${caseTable.id} !~ ${legacyWikiCallPattern}`,
        ),
        gt(groupKey, cursor),
      ),
    )
    .groupBy(caseTable.projectId, caseTable.ownerId, caseTable.developerOnly)
    .orderBy(groupKey)
    .limit(32);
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
    async modelIn(sql, scope, actorId) {
      const modelId = await models.resolve("planning", sql, {
        projectID: scope.projectId,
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
    },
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

  // An explicit request keeps every rule of the automatic batch: current authority, pause,
  // calibration, input bound and one running review per group. It only waives the batch trigger,
  // and it can never admit more cases than the requester was shown.
  async function admit(scope: Group, request?: ReviewRequest) {
    let preparedInput: PreparedReviewInput | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const outcome = await database.client.begin((sql) =>
        admitInTransaction({ sql, scope, request, models, connections, preparedInput }),
      );
      if (!outcome) return null;
      if ("needsEncode" in outcome) {
        const stored = await storeLearningReviewInput("work", outcome.needsEncode.admittedCases);
        preparedInput = { digest: outcome.needsEncode.digest, stored };
        continue;
      }
      return outcome;
    }
    return null;
  }

  async function execute(admitted: NonNullable<Awaited<ReturnType<typeof admit>>>) {
    const controller = new AbortController();
    running.add(controller);
    const authorize = async () => {
      controller.signal.throwIfAborted();
      await database.client.begin(async (sql) => {
        await learningAuthorityIn(sql, admitted.actorId, admitted);
        if (!(await learningEnabledIn(sql, admitted.projectId, admitted.ownerId)))
          throw new CommandError("forbidden", "Learning is paused");
        const [owned] = await drizzleTransaction(sql)
          .update(learningReview)
          .set({ ownerExpiresAt: typedSQL`now()+interval '2 minutes'` })
          .where(
            and(
              eq(learningReview.id, admitted.id),
              eq(learningReview.ownerToken, admitted.token),
              eq(learningReview.state, "running"),
              gt(learningReview.ownerExpiresAt, typedSQL`now()`),
            ),
          )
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
          .where(
            and(
              eq(learningReview.id, admitted.id),
              eq(learningReview.ownerToken, admitted.token),
              eq(learningReview.state, "running"),
              gt(learningReview.ownerExpiresAt, typedSQL`now()`),
            ),
          )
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
      // The lease is not proof no inference happened. Uncertain calls are
      // retained, never silently returned to the pending work queue.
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

  async function runPendingReviewRequests(): Promise<boolean> {
    for (const request of await pendingReviewRequests(database.client)) {
      if (closed) return true;
      const scope = {
        projectId: request.projectId,
        ownerId: request.ownerId,
        developerOnly: request.developerOnly,
      };
      if (await tryRunGroup(scope, request)) return true;
    }
    return false;
  }

  async function runPendingCaseGroups() {
    let groups = await loadPendingGroups(database, groupCursor);
    if (!groups.length && groupCursor) {
      groupCursor = "";
      groups = await loadPendingGroups(database, groupCursor);
    }
    for (const group of groups) {
      if (closed) break;
      groupCursor = group.key;
      // One active model call, not a fan-out after every Turn.
      if (await tryRunGroup(group)) break;
    }
  }

  async function sweep() {
    if (closed || sweeping) return;
    sweeping = true;
    try {
      await abandonExpiredReviews(database);
      // Deferred source settlement cannot hide later completed work forever.
      // The scan position is ephemeral; case identity/deduplication is durable.
      sourceCursor = await collectLearningCases(database, sourceCursor);
      // One bounded comparison or one review per sweep, never parallel fan-out.
      if (await automation.sweep()) return;
      if (await runPendingReviewRequests()) return;
      await runPendingCaseGroups();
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
