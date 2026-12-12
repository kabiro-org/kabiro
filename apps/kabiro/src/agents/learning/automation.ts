import { and, eq, sql as typedSQL } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { type LearningTrialStepRecord, learningProposal as proposalTable } from "#db/schema";
import {
  comparisonCases,
  comparisonPassed,
  type LearningResult,
  LearningResultRejected,
  type ReplayAnswers,
  validateLearningResult,
  validateReplayAnswers,
} from "#domain/learning";
import { createUsageJournal } from "../../platform/usage/api";
import { recordedMastraUsage } from "../../platform/usage/record-mastra";
import { CommandError } from "../../shared/command-error";
import { knownModelRejection } from "../models/execution-policy";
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
  type LearningTrialRecord,
  loadedIn,
  queryCandidateRows,
  readProposalTrials,
} from "./automation-candidates";
import { reviewWork, workReviewInstructions } from "./judge";
import { replayInstructions, replayPlanning } from "./replay";
import { learningRejectionReason, makeApplicationRecord } from "./support";
import { createLearningTargets, learningEditDigest } from "./targets";

async function updateOwnedTrialIn<T>(
  sql: DatabaseTransaction,
  admitted: AdmittedTrial,
  mutate: (
    current: LearningTrialRecord,
    meta: { nowIso: string; leaseExpiresAtIso: string; leaseValid: boolean },
  ) => { next: LearningTrialRecord; result: T } | null,
): Promise<T | null> {
  const db = drizzleTransaction(sql);
  const [row] = await db
    .select({
      trial: proposalTable.trial,
      now: typedSQL<Date>`now()`,
      leaseExpiresAt: typedSQL<Date>`now() + interval '2 minutes'`,
      leaseValid: typedSQL<boolean>`coalesce((${proposalTable.trial}->${admitted.phase}->>'leaseExpiresAt')::timestamptz > now(), false)`,
    })
    .from(proposalTable)
    .where(eq(proposalTable.id, admitted.proposalId))
    .for("no key update");
  const trials = readProposalTrials(row?.trial);
  const current = trials[admitted.phase];
  if (
    !row ||
    !current ||
    current.id !== admitted.id ||
    current.leaseOwner !== admitted.token ||
    current.state !== "running"
  )
    return null;
  const outcome = mutate(current, {
    nowIso: new Date(row.now).toISOString(),
    leaseExpiresAtIso: new Date(row.leaseExpiresAt).toISOString(),
    leaseValid: row.leaseValid,
  });
  if (!outcome) return null;
  await db
    .update(proposalTable)
    .set({ trial: { ...trials, [admitted.phase]: outcome.next } })
    .where(eq(proposalTable.id, admitted.proposalId));
  return outcome.result;
}

async function settleTrialOutcome(
  sql: DatabaseTransaction,
  targets: LearningTargets,
  admitted: AdmittedTrial,
  passed: boolean,
  grade: LearningResult,
  authorizeIn: (sql: DatabaseTransaction) => Promise<void>,
) {
  const db = drizzleTransaction(sql);
  // Global lock order: account_access -> project_membership -> project -> learning_proposal.
  // authorizeIn acquires authority/project locks first and then FOR NO KEY UPDATE on learning_proposal.
  await authorizeIn(sql);
  const [locked] = await db
    .select({ id: proposalTable.id, application: proposalTable.application })
    .from(proposalTable)
    .where(eq(proposalTable.id, admitted.proposalId))
    .for("no key update");
  let decision: "applied" | "reverted" | "kept" = "kept";
  if (passed && admitted.phase === "adopt") {
    const saved = await targets.apply(sql, {
      edit: admitted.plan.edit,
      userId: admitted.actorId,
      projectId: admitted.projectId,
      revisionId: crypto.randomUUID(),
    });
    const [applied] = await db
      .update(proposalTable)
      .set({
        state: "applied",
        decisionId: admitted.id,
        decidedBy: admitted.actorId,
        decidedAt: typedSQL`now()`,
        application: makeApplicationRecord({
          id: crypto.randomUUID(),
          proposalId: admitted.proposalId,
          target: admitted.plan.edit.target,
          editDigest: learningEditDigest(admitted.plan.edit),
          activation: saved.activation,
          appliedRevisionId: saved.revisionId,
          appliedVersion: saved.version,
          appliedBy: admitted.actorId,
          comparisonId: admitted.id,
        }),
      })
      .where(and(eq(proposalTable.id, admitted.proposalId), eq(proposalTable.state, "proposed")))
      .returning({ id: proposalTable.id });
    if (!applied) throw new CommandError("conflict", "The proposal already has a decision");
    decision = "applied";
  } else if (passed && admitted.phase === "recover") {
    const saved = await targets.revert(sql, {
      target: admitted.plan.edit.target,
      appliedRevisionId: admitted.appliedRevisionId,
      appliedVersion: admitted.appliedVersion,
      activation: admitted.activation,
      userId: admitted.actorId,
      projectId: admitted.projectId,
      revisionId: crypto.randomUUID(),
    });
    const app = locked?.application;
    if (!app || app.id !== admitted.applicationId || app.state !== "applied")
      throw new CommandError("conflict", "Applied guidance changed");
    const [reverted] = await db
      .update(proposalTable)
      .set({
        application: {
          ...app,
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
      )
      .returning({ id: proposalTable.id });
    if (!reverted) throw new CommandError("conflict", "Applied guidance changed");
    decision = "reverted";
  }
  const trialResult = { passed, decision, cases: grade.cases };
  await updateOwnedTrialIn(sql, admitted, (current, { nowIso }) => ({
    result: true,
    next: {
      ...current,
      state: "completed",
      result: trialResult,
      completedAt: nowIso,
      updatedAt: nowIso,
      payload: { ...current.payload, result: trialResult },
    },
  }));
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
    const ok = await updateOwnedTrialIn(sql, admitted, (current, meta) =>
      meta.leaseValid
        ? {
            result: true,
            next: { ...current, leaseExpiresAt: meta.leaseExpiresAtIso, updatedAt: meta.nowIso },
          }
        : null,
    );
    if (!ok) throw new CommandError("conflict", "Comparison ownership expired");
  };
  const authorize = () => database.client.begin(authorizeIn).then(() => {});
  const mutateSteps = (fn: (steps: LearningTrialStepRecord[]) => LearningTrialStepRecord[]) =>
    database.client.begin(async (sql) => {
      await authorizeIn(sql);
      const ok = await updateOwnedTrialIn(sql, admitted, (current, { nowIso }) => ({
        result: true,
        next: {
          ...current,
          updatedAt: nowIso,
          payload: { ...current.payload, steps: fn(current.payload.steps ?? []) },
        },
      }));
      if (!ok) throw new CommandError("conflict", "Comparison ownership expired");
    });

  let renewal: Promise<unknown> | undefined;
  const renewalTimer = setInterval(() => {
    if (!renewal)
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
      await mutateSteps((steps) => {
        if (steps.some((s) => s.stage === stage))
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
      });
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
      await mutateSteps((steps) => {
        const completedAt = new Date().toISOString();
        return steps.map((s) =>
          s.stage === stage && s.state === "running"
            ? { ...s, state: "completed", result, completedAt }
            : s,
        );
      });
      return result;
    }

    const arms: ReplayAnswers[] = [];
    for (let arm = 0; arm < 2; arm++) {
      const instructions =
        (arm === 0) === admitted.plan.candidateFirst ? admitted.plan.after : admitted.plan.before;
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
    clearInterval(renewalTimer);
    await renewal;
    await database.client.begin((sql) =>
      settleTrialOutcome(
        sql,
        targets,
        admitted,
        comparisonPassed(admitted.plan, grade),
        grade,
        authorizeIn,
      ),
    );
  } catch (cause) {
    const rejected = cause instanceof LearningResultRejected;
    const state =
      knownModelRejection(cause) || cause instanceof CommandError || rejected
        ? "failed"
        : "uncertain";
    const reason =
      cause instanceof CommandError
        ? cause.message
        : rejected
          ? learningRejectionReason(
              cause,
              "The comparison grade did not match the replayed responses, so it was discarded. It will not be repeated automatically.",
            )
          : "The comparison did not finish. It will not be repeated automatically.";
    const abandonedStages =
      (await database.client.begin((sql) =>
        updateOwnedTrialIn(sql, admitted, (current, { nowIso }) => {
          const { runningStages, nextSteps } = abandonRunningSteps(current.payload);
          return {
            result: runningStages,
            next: {
              ...current,
              state,
              error: reason,
              completedAt: nowIso,
              updatedAt: nowIso,
              payload: { ...current.payload, steps: nextSteps, reason },
            },
          };
        }),
      )) ?? [];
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
  const running = new Set<AbortController>();
  let closed = false;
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
      for (const row of rows) {
        cursor = row.proposalId;
        if (closed) break;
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
