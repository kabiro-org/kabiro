import { and, eq, gt, sql as typedSQL } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  type LearningTrialStepRecord,
  operation,
  learningProposal as proposalTable,
} from "#db/schema";
import {
  type LearningResult,
  LearningResultRejected,
  validateLearningResult,
} from "#domain/conversation/learning";
import {
  comparisonCases,
  comparisonPassed,
  type ReplayAnswers,
  validateReplayAnswers,
} from "#domain/conversation/learning-comparison";
import { CommandError } from "../../shared/command-error";
import { knownModelRejection } from "../models/execution-policy";
import { createUsageJournal } from "../../platform/usage/api";
import { recordedMastraUsage } from "../../platform/usage/record-mastra";
import {
  type AdmittedTrial,
  type AutomationDependencies,
  abandonRunningSteps,
  admitTrial,
  digest,
  expireStaleTrials,
  grantIn,
  type LearningDatabase,
  type LearningTargets,
  loadedIn,
  parseCandidateRow,
  queryCandidateRows,
} from "./automation-candidates";
import { reviewWork } from "./judge";
import { workReviewInstructions } from "./judge-contract";
import { learningRejectionReason } from "./rejection-reason";
import { replayPlanning } from "./replay";
import { replayInstructions } from "./replay-contract";
import { createLearningTargets, learningEditDigest } from "./targets";

async function settleTrialOutcome(
  sql: DatabaseTransaction,
  targets: LearningTargets,
  admitted: AdmittedTrial,
  passed: boolean,
  grade: LearningResult,
  authorizeIn: (sql: DatabaseTransaction) => Promise<void>,
) {
  const db = drizzleTransaction(sql);
  const [locked] = await db
    .select({ id: proposalTable.id, application: proposalTable.application })
    .from(proposalTable)
    .where(eq(proposalTable.id, admitted.proposalId))
    .for("update");
  await authorizeIn(sql);
  let decision: "applied" | "reverted" | "kept" = "kept";
  if (passed) {
    if (admitted.phase === "adopt") {
      const saved = await targets.apply(sql, {
        edit: admitted.plan.edit,
        userId: admitted.actorId,
        projectId: admitted.projectId,
        revisionId: crypto.randomUUID(),
      });
      await db
        .update(proposalTable)
        .set({
          state: "applied",
          decisionId: admitted.id,
          decidedBy: admitted.actorId,
          decidedAt: typedSQL`now()`,
          application: {
            id: crypto.randomUUID(),
            proposalId: admitted.proposalId,
            target: admitted.plan.edit.target,
            editDigest: learningEditDigest(admitted.plan.edit),
            activation: saved.activation,
            appliedRevisionId: saved.revisionId,
            appliedVersion: saved.version,
            appliedBy: admitted.actorId,
            comparisonId: admitted.id,
            createdAt: new Date().toISOString(),
            state: "applied",
            revertedRevisionId: null,
            revertedVersion: null,
            revertedBy: null,
            revertedComparisonId: null,
            revertedAt: null,
          },
        })
        .where(and(eq(proposalTable.id, admitted.proposalId), eq(proposalTable.state, "proposed")));
      decision = "applied";
    } else {
      const saved = await targets.revert(sql, {
        target: admitted.plan.edit.target,
        appliedRevisionId: admitted.appliedRevisionId,
        appliedVersion: admitted.appliedVersion,
        activation: admitted.activation,
        userId: admitted.actorId,
        projectId: admitted.projectId,
        revisionId: crypto.randomUUID(),
      });
      const currentApplication = locked?.application;
      if (
        currentApplication &&
        currentApplication.id === admitted.applicationId &&
        currentApplication.state === "applied"
      ) {
        await db
          .update(proposalTable)
          .set({
            application: {
              ...currentApplication,
              state: "reverted",
              revertedRevisionId: saved.revisionId,
              revertedVersion: saved.version,
              revertedBy: admitted.actorId,
              revertedAt: new Date().toISOString(),
              revertedComparisonId: admitted.id,
            },
          })
          .where(
            and(
              eq(proposalTable.id, admitted.proposalId),
              eq(
                typedSQL<string>`${proposalTable.application}->>'id'`,
                typedSQL`${admitted.applicationId}::text`,
              ),
              eq(typedSQL<string>`${proposalTable.application}->>'state'`, "applied"),
            ),
          );
      }
      decision = "reverted";
    }
  }
  const trialResult = { passed, decision, cases: grade.cases };
  await db
    .update(operation)
    .set({
      state: "completed",
      result: trialResult,
      payload: typedSQL`jsonb_set(${operation.payload}, '{result}', ${JSON.stringify(trialResult)}::jsonb, true)`,
      completedAt: typedSQL`now()`,
      updatedAt: typedSQL`now()`,
    })
    .where(
      and(
        eq(operation.id, admitted.id),
        eq(operation.kind, "learning.trial"),
        eq(operation.leaseOwner, admitted.token),
        eq(operation.state, "running"),
      ),
    );
}

async function mutateTrialSteps(
  sql: DatabaseTransaction,
  trialId: string,
  authorizeIn: (sql: DatabaseTransaction) => Promise<void>,
  transform: (steps: LearningTrialStepRecord[]) => LearningTrialStepRecord[],
) {
  await authorizeIn(sql);
  const db = drizzleTransaction(sql);
  const [trial] = await db
    .select({ payload: operation.payload })
    .from(operation)
    .where(and(eq(operation.id, trialId), eq(operation.kind, "learning.trial")))
    .for("update");
  if (!trial) throw new CommandError("conflict", "Comparison ownership expired");
  const steps = (trial.payload["steps"] ?? []) as LearningTrialStepRecord[];
  const nextSteps = transform(steps);
  await db
    .update(operation)
    .set({
      payload: typedSQL`jsonb_set(${operation.payload}, '{steps}', ${JSON.stringify(nextSteps)}::jsonb, true)`,
      updatedAt: typedSQL`now()`,
    })
    .where(
      and(
        eq(operation.id, trialId),
        eq(operation.kind, "learning.trial"),
        eq(operation.state, "running"),
      ),
    );
}

async function executeTrial(
  database: LearningDatabase,
  targets: LearningTargets,
  dependencies: AutomationDependencies,
  running: Set<AbortController>,
  admitted: AdmittedTrial,
) {
  const controller = new AbortController();
  running.add(controller);
  const authorizeIn = async (sql: DatabaseTransaction) => {
    controller.signal.throwIfAborted();
    await grantIn(sql, admitted);
    await loadedIn(sql, targets, admitted, admitted.plan.edit, admitted.plan.activationVersion);
    const [lease] = await drizzleTransaction(sql)
      .update(operation)
      .set({ leaseExpiresAt: typedSQL`now()+interval '2 minutes'`, updatedAt: typedSQL`now()` })
      .where(
        and(
          eq(operation.id, admitted.id),
          eq(operation.kind, "learning.trial"),
          eq(operation.leaseOwner, admitted.token),
          eq(operation.state, "running"),
          gt(operation.leaseExpiresAt, typedSQL`now()`),
        ),
      )
      .returning({ id: operation.id });
    if (!lease) throw new CommandError("conflict", "Comparison ownership expired");
  };
  const authorize = () => database.client.begin(authorizeIn).then(() => {});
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
    const connection = await dependencies.connect(admitted.model);
    const common = {
      modelId: admitted.model.modelId,
      connection,
      signal: controller.signal,
      authorize,
    };

    async function step<T>(
      stage: number,
      input: unknown,
      run: (usage: ReturnType<typeof recordedMastraUsage>) => Promise<T>,
    ) {
      // Save this exact request before each independent paid boundary, including
      // the judge's actual response artifacts. No inferred retry after a crash.
      await database.client.begin((sql) =>
        mutateTrialSteps(sql, admitted.id, authorizeIn, (steps) => {
          if (steps.some((existing) => existing.stage === stage))
            throw new CommandError("conflict", "Comparison step already recorded");
          return [
            ...steps,
            {
              stage,
              input,
              inputDigest: digest(input),
              state: "running",
              result: null,
              createdAt: new Date().toISOString(),
              completedAt: null,
            },
          ];
        }),
      );
      const result = await run(
        recordedMastraUsage(database, {
          id: `learning-trial:${admitted.id}:${stage}`,
          projectID: admitted.projectId,
          userID: admitted.actorId,
          purpose: "learning",
          provider: connection.provider ?? "openai",
          model: common.modelId,
        }),
      );
      await database.client.begin((sql) =>
        mutateTrialSteps(sql, admitted.id, authorizeIn, (steps) => {
          const completedAt = new Date().toISOString();
          return steps.map((existing) =>
            existing.stage === stage && existing.state === "running"
              ? { ...existing, state: "completed", result, completedAt }
              : existing,
          );
        }),
      );
      return result;
    }

    const arms: ReplayAnswers[] = [];
    for (let arm = 0; arm < 2; arm++) {
      const candidate = (arm === 0) === admitted.plan.candidateFirst;
      const instructions = candidate ? admitted.plan.after : admitted.plan.before;
      arms.push(
        validateReplayAnswers(
          await step(
            arm,
            { instructions: replayInstructions, skill: instructions, cases: admitted.plan.cases },
            (usage) =>
              (dependencies.replay ?? replayPlanning)({
                ...common,
                usage,
                instructions,
                cases: admitted.plan.cases,
              }),
          ),
          admitted.plan.cases,
        ),
      );
    }
    const cases = comparisonCases(admitted.plan, arms);
    const grade = validateLearningResult(
      await step(2, { instructions: workReviewInstructions, cases }, (usage) =>
        (dependencies.review ?? reviewWork)({ ...common, usage, cases, comparison: true }),
      ),
      cases,
    );
    const passed = comparisonPassed(admitted.plan, grade);
    await database.client.begin((sql) =>
      settleTrialOutcome(sql, targets, admitted, passed, grade, authorizeIn),
    );
  } catch (cause) {
    const rejected = cause instanceof LearningResultRejected;
    const state =
      knownModelRejection(cause) || cause instanceof CommandError || rejected
        ? "failed"
        : "uncertain";
    const abandonedStages = await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [current] = await db
        .select({ payload: operation.payload })
        .from(operation)
        .where(
          and(
            eq(operation.id, admitted.id),
            eq(operation.kind, "learning.trial"),
            eq(operation.state, "running"),
            eq(operation.leaseOwner, admitted.token),
          ),
        )
        .for("update");
      if (!current) return [];
      const { runningStages, nextSteps } = abandonRunningSteps(current.payload);
      const reason =
        cause instanceof CommandError
          ? cause.message
          : rejected
            ? learningRejectionReason(
                cause,
                "The comparison grade did not match the replayed responses, so it was discarded. It will not be repeated automatically.",
              )
            : "The comparison did not finish. It will not be repeated automatically.";
      await db
        .update(operation)
        .set({
          state,
          error: reason,
          payload: typedSQL`${operation.payload} || jsonb_build_object('steps', ${JSON.stringify(nextSteps)}::jsonb, 'reason', ${reason}::text)`,
          completedAt: typedSQL`now()`,
          updatedAt: typedSQL`now()`,
        })
        .where(
          and(
            eq(operation.id, admitted.id),
            eq(operation.kind, "learning.trial"),
            eq(operation.state, "running"),
            eq(operation.leaseOwner, admitted.token),
          ),
        );
      return runningStages;
    });
    for (const stage of abandonedStages)
      await createUsageJournal(database).abandon(`learning-trial:${admitted.id}:${stage}`);
  } finally {
    clearInterval(renewalTimer);
    await renewal;
    running.delete(controller);
  }
}

export function createLearningAutomation(
  database: LearningDatabase,
  dependencies: AutomationDependencies,
) {
  const targets = createLearningTargets(database);
  let closed = false;
  const running = new Set<AbortController>();
  let cursor = "";

  return {
    async sweep() {
      if (closed) return false;
      await expireStaleTrials(database);
      const rows = await queryCandidateRows(database, cursor);
      if (!rows.length) {
        cursor = "";
        return false;
      }
      for (const rawRow of rows) {
        cursor = rawRow.proposalId;
        if (closed) break;
        const row = parseCandidateRow(rawRow);
        if (!row) continue;
        try {
          const admitted = await admitTrial(database, targets, dependencies, row);
          if (admitted) {
            await executeTrial(database, targets, dependencies, running, admitted);
            return true;
          }
        } catch (cause) {
          if (!(cause instanceof CommandError)) throw cause;
        }
      }
      return false;
    },
    close() {
      closed = true;
      for (const item of running) item.abort();
    },
  };
}
