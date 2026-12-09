import { and, asc, eq } from "drizzle-orm";
import { projectAgent, projectAgentEval } from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  type ProjectAgentEvalCreate,
  projectAgentEvalCreateInput,
  type ProjectAgentEvalSummary,
  type ProjectAgentEvalView,
  type ProjectAgentRunView,
  type RepoAgentSummary,
} from "#domain/project-agents";
import { CommandError } from "../../shared/command-error";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import {
  type AgentRow,
  type EvalRow,
  executeAgentTurn,
  findWorkspaceRepoMatch,
  insertAgentEvalRow,
  type ProjectAgentsContext,
  prepareAgentExecution,
  recordAgentRun,
  requireProjectAgent,
  storeAgentRevisions,
  toEvalView,
  toRunView,
} from "./controller-views";
import {
  generateAgentEvalsWithModel,
  gradeAgentEvalResponse,
  type RuntimeToolBinding,
} from "./runtime";

type ScorerResult = { id: string; score: number; reason?: string | undefined };

function combineEvalVerdict(
  judgeVerdict: { pass: boolean; score: number; reason: string },
  repoScorerResults: ScorerResult[] | undefined,
) {
  const failedRepoScorer = repoScorerResults?.find((s) => s.score < 0.5);
  const avgRepoScore =
    repoScorerResults && repoScorerResults.length > 0
      ? repoScorerResults.reduce((acc, s) => acc + s.score, 0) / repoScorerResults.length
      : null;

  let reason = judgeVerdict.reason;
  if (failedRepoScorer) {
    reason = `${judgeVerdict.reason} [Scorer ${failedRepoScorer.id}: ${failedRepoScorer.reason || `score ${failedRepoScorer.score}`}]`;
  } else if (repoScorerResults && repoScorerResults.length > 0) {
    reason = `${judgeVerdict.reason} [${repoScorerResults.map((s) => `${s.id}: ${Math.round(s.score * 100)}%`).join(", ")}]`;
  }

  return {
    pass: judgeVerdict.pass && !failedRepoScorer,
    score:
      avgRepoScore !== null
        ? Number(((judgeVerdict.score + avgRepoScore) / 2).toFixed(2))
        : judgeVerdict.score,
    reason,
  };
}

async function runSingleEvalCase(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentRow: AgentRow,
  testCase: EvalRow,
  modelId: string,
  connection: ResolvedModelConnection,
  tools: RuntimeToolBinding[],
  evalRepoMatch: RepoAgentSummary | undefined,
  scorerIds: string[],
): Promise<{ evalView?: ProjectAgentEvalView; runView?: ProjectAgentRunView }> {
  const { database } = ctx;
  const startedAt = Date.now();

  const saveEvalOutcome = async (fields: {
    lastStatus: "pass" | "fail";
    lastScore: number;
    lastOutput: string;
    lastReason: string;
    lastDurationMs: number;
    now: Date;
  }) => {
    const { now, ...rest } = fields;
    const [updated] = await database.db
      .update(projectAgentEval)
      .set({ ...rest, lastRunAt: now, updatedAt: now })
      .where(eq(projectAgentEval.id, testCase.id))
      .returning();
    return updated;
  };

  try {
    const { execution, scorerResults: repoScorerResults } = await executeAgentTurn(ctx, {
      userID,
      projectID,
      agentRow,
      message: testCase.prompt,
      history: [],
      memoryEnabled: false,
      modelId,
      connection,
      tools,
      repoMatch: evalRepoMatch,
      scorerIds,
    });
    const judgeVerdict = await gradeAgentEvalResponse({
      prompt: testCase.prompt,
      expected: testCase.expected,
      actualOutput: execution.outputText,
      modelId,
      connection,
    });
    const verdict = combineEvalVerdict(judgeVerdict, repoScorerResults);
    const now = new Date();
    const updatedEval = await saveEvalOutcome({
      lastStatus: verdict.pass ? "pass" : "fail",
      lastScore: verdict.score,
      lastOutput: execution.outputText.slice(0, 8_000),
      lastReason: verdict.reason,
      lastDurationMs: execution.durationMs,
      now,
    });
    const savedRun = await recordAgentRun(database.db, {
      projectId: projectID,
      agentId: agentRow.id,
      threadId: null,
      kind: "eval",
      entityName: `${agentRow.name} · ${testCase.name}`,
      status: verdict.pass ? "ok" : "error",
      inputText: testCase.prompt,
      outputText: execution.outputText,
      errorMessage: verdict.pass ? null : verdict.reason,
      modelId: execution.modelId,
      durationMs: execution.durationMs,
      inputTokens: execution.inputTokens,
      outputTokens: execution.outputTokens,
      steps: execution.steps,
      createdBy: userID,
      createdAt: now,
    });
    return {
      ...(updatedEval ? { evalView: toEvalView(updatedEval) } : {}),
      ...(savedRun ? { runView: toRunView(savedRun) } : {}),
    };
  } catch (cause) {
    const errorMessage = cause instanceof Error ? cause.message : String(cause);
    const updatedEval = await saveEvalOutcome({
      lastStatus: "fail",
      lastScore: 0,
      lastOutput: "",
      lastReason: errorMessage.slice(0, 500),
      lastDurationMs: Math.max(1, Date.now() - startedAt),
      now: new Date(),
    });
    return updatedEval ? { evalView: toEvalView(updatedEval) } : {};
  }
}

async function stampLatestRevisionEvalSummary(
  database: ProjectAgentsContext["database"],
  agentRow: AgentRow,
) {
  const allAgentEvals = await database.db
    .select({ lastStatus: projectAgentEval.lastStatus })
    .from(projectAgentEval)
    .where(eq(projectAgentEval.agentId, agentRow.id));
  const evaluated = allAgentEvals.filter((e) => e.lastStatus !== "pending");
  if (evaluated.length === 0) return;

  const passed = evaluated.filter((e) => e.lastStatus === "pass").length;
  const currentRevisions = agentRow.revisions ?? [];
  const latestRev = currentRevisions.at(-1);
  const stampedRevisions = latestRev
    ? [
        ...currentRevisions.slice(0, -1),
        { ...latestRev, evalPassed: passed, evalTotal: evaluated.length },
      ]
    : [
        {
          version: 1,
          savedAt: agentRow.updatedAt.toISOString(),
          instructions: agentRow.instructions,
          modelId: agentRow.modelId,
          evalPassed: passed,
          evalTotal: evaluated.length,
        },
      ];
  const storedRevisions = await storeAgentRevisions(stampedRevisions);
  await database.db
    .update(projectAgent)
    .set({ revisions: storedRevisions })
    .where(eq(projectAgent.id, agentRow.id));
}

export function createEvalOperations(ctx: ProjectAgentsContext) {
  return {
    async createEval(
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentEvalCreate,
    ): Promise<ProjectAgentEvalView> {
      await ctx.requireMember(userID, projectID);
      const input = projectAgentEvalCreateInput.parse(raw);
      const agentRow = await requireProjectAgent(ctx.database.db, projectID, agentID);
      const created = await insertAgentEvalRow(ctx.database.db, {
        projectId: projectID,
        agentId: agentRow.id,
        name: input.name,
        prompt: input.prompt,
        expected: input.expected,
        createdBy: userID,
      });
      if (!created) throw new CommandError("conflict", "Failed to create test case.");
      return toEvalView(created);
    },

    async deleteEval(userID: string, projectID: string, evalID: string) {
      await ctx.requireMember(userID, projectID);
      await ctx.database.db
        .delete(projectAgentEval)
        .where(and(eq(projectAgentEval.id, evalID), eq(projectAgentEval.projectId, projectID)));
      return { ok: true as const };
    },

    async runEvals(
      userID: string,
      projectID: string,
      agentID: string,
      evalID?: string,
    ): Promise<{ evals: ProjectAgentEvalView[]; runs: ProjectAgentRunView[] }> {
      await ctx.requireMember(userID, projectID);
      const agentRow = await requireProjectAgent(ctx.database.db, projectID, agentID);
      const targets = await ctx.database.db
        .select()
        .from(projectAgentEval)
        .where(
          and(
            eq(projectAgentEval.agentId, agentID),
            eq(projectAgentEval.projectId, projectID),
            ...(evalID ? [eq(projectAgentEval.id, evalID)] : []),
          ),
        )
        .orderBy(asc(projectAgentEval.createdAt));

      if (targets.length === 0) return { evals: [], runs: [] };

      const { modelId, connection, tools } = await prepareAgentExecution(
        ctx,
        userID,
        projectID,
        agentRow,
      );

      const scorerIds = normalizeProjectAgentCapabilities(agentRow.capabilities).scorers;
      const evalRepoMatch = await findWorkspaceRepoMatch(ctx, projectID, userID, agentRow.slug);

      const updatedEvals: ProjectAgentEvalView[] = [];
      const createdRuns: ProjectAgentRunView[] = [];
      for (const testCase of targets) {
        const result = await runSingleEvalCase(
          ctx,
          userID,
          projectID,
          agentRow,
          testCase,
          modelId,
          connection,
          tools,
          evalRepoMatch,
          scorerIds,
        );
        if (result.evalView) updatedEvals.push(result.evalView);
        if (result.runView) createdRuns.push(result.runView);
      }

      await stampLatestRevisionEvalSummary(ctx.database, agentRow);
      return { evals: updatedEvals, runs: createdRuns };
    },

    async generateEvals(
      userID: string,
      projectID: string,
      agentID: string,
    ): Promise<ProjectAgentEvalView[]> {
      await ctx.requireMember(userID, projectID);
      const agentRow = await requireProjectAgent(ctx.database.db, projectID, agentID);
      const existingEvals = await ctx.database.db
        .select({ name: projectAgentEval.name })
        .from(projectAgentEval)
        .where(eq(projectAgentEval.agentId, agentRow.id));
      const { modelId, connection } = await ctx.resolveProjectModel(
        projectID,
        userID,
        agentRow.modelId,
      );
      const generated = await generateAgentEvalsWithModel({
        name: agentRow.name,
        description: agentRow.description,
        instructions: agentRow.instructions,
        skills: agentRow.skills ?? [],
        knowledgeDocs: agentRow.knowledgeDocs ?? [],
        existingEvalNames: existingEvals.map((e) => e.name),
        modelId,
        connection,
      });

      const now = new Date();
      const insertedViews: ProjectAgentEvalView[] = [];
      for (const item of generated) {
        const created = await insertAgentEvalRow(ctx.database.db, {
          projectId: projectID,
          agentId: agentRow.id,
          ...item,
          createdBy: userID,
          now,
        });
        if (created) insertedViews.push(toEvalView(created));
      }
      return insertedViews;
    },

    async evalSummary(userID: string, projectID: string): Promise<ProjectAgentEvalSummary> {
      await ctx.requireMember(userID, projectID);
      const rows = await ctx.database.db
        .select({ lastStatus: projectAgentEval.lastStatus })
        .from(projectAgentEval)
        .where(eq(projectAgentEval.projectId, projectID));
      let passed = 0;
      let failed = 0;
      let pending = 0;
      for (const row of rows) {
        if (row.lastStatus === "pass") passed += 1;
        else if (row.lastStatus === "fail") failed += 1;
        else pending += 1;
      }
      return { total: rows.length, passed, failed, pending };
    },
  };
}
