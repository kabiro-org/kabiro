import { and, asc, eq } from "drizzle-orm";
import { projectAgent, projectAgentEval, projectAgentRun } from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  type ProjectAgentEvalCreate,
  type ProjectAgentEvalSummary,
  type ProjectAgentEvalView,
  type ProjectAgentRunView,
  projectAgentEvalCreateInput,
  type RepoAgentSummary,
  slugifyAgentName,
} from "#domain/project/agents";
import { CommandError } from "../command-error";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import {
  type AgentRow,
  type EvalRow,
  type ProjectAgentsContext,
  toEvalView,
  toRunView,
} from "./controller-views";
import {
  executeProjectAgentChat,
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

async function executeEvalAgentTurn(
  ctx: ProjectAgentsContext,
  params: {
    userID: string;
    projectID: string;
    agentRow: AgentRow;
    prompt: string;
    modelId: string;
    connection: ResolvedModelConnection;
    tools: RuntimeToolBinding[];
    evalRepoMatch: RepoAgentSummary | undefined;
    scorerIds: string[];
  },
): Promise<{
  execution: Awaited<ReturnType<typeof executeProjectAgentChat>>;
  repoScorerResults: ScorerResult[] | undefined;
}> {
  if (ctx.executeWorkspaceAgent && params.evalRepoMatch) {
    const wsRes = await ctx.executeWorkspaceAgent({
      userID: params.userID,
      projectID: params.projectID,
      mastraRoot: params.evalRepoMatch.mastraRoot,
      agentSlug: params.evalRepoMatch.id || params.agentRow.slug,
      message: params.prompt,
      history: [],
      scorerIds: params.scorerIds,
    });
    if (wsRes.executed) {
      return {
        execution: {
          outputText: wsRes.outputText,
          modelId: wsRes.modelId,
          durationMs: wsRes.durationMs,
          inputTokens: wsRes.inputTokens,
          outputTokens: wsRes.outputTokens,
          steps: wsRes.steps,
        },
        repoScorerResults: wsRes.scorerResults,
      };
    }
  }

  const execution = await executeProjectAgentChat({
    agentId: params.agentRow.id,
    name: params.agentRow.name,
    instructions: params.agentRow.instructions,
    skills: params.agentRow.skills ?? [],
    knowledgeDocs: params.agentRow.knowledgeDocs ?? [],
    modelId: params.modelId,
    temperature: params.agentRow.temperature,
    memoryEnabled: false,
    connection: params.connection,
    message: params.prompt,
    history: [],
    tools: params.tools,
  });
  return { execution, repoScorerResults: undefined };
}

async function runSingleEvalCase(
  ctx: ProjectAgentsContext,
  params: {
    userID: string;
    projectID: string;
    agentRow: AgentRow;
    testCase: EvalRow;
    modelId: string;
    connection: ResolvedModelConnection;
    tools: RuntimeToolBinding[];
    evalRepoMatch: RepoAgentSummary | undefined;
    scorerIds: string[];
  },
): Promise<{ evalView?: ProjectAgentEvalView; runView?: ProjectAgentRunView }> {
  const { database } = ctx;
  const { userID, projectID, agentRow, testCase, modelId, connection, tools, evalRepoMatch } =
    params;
  const startedAt = Date.now();

  try {
    const { execution, repoScorerResults } = await executeEvalAgentTurn(ctx, {
      userID,
      projectID,
      agentRow,
      prompt: testCase.prompt,
      modelId,
      connection,
      tools,
      evalRepoMatch,
      scorerIds: params.scorerIds,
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
    const [updatedEval] = await database.db
      .update(projectAgentEval)
      .set({
        lastStatus: verdict.pass ? "pass" : "fail",
        lastScore: verdict.score,
        lastOutput: execution.outputText.slice(0, 8_000),
        lastReason: verdict.reason,
        lastDurationMs: execution.durationMs,
        lastRunAt: now,
        updatedAt: now,
      })
      .where(eq(projectAgentEval.id, testCase.id))
      .returning();

    const [savedRun] = await database.db
      .insert(projectAgentRun)
      .values({
        id: crypto.randomUUID(),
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
      })
      .returning();

    return {
      ...(updatedEval ? { evalView: toEvalView(updatedEval) } : {}),
      ...(savedRun ? { runView: toRunView(savedRun) } : {}),
    };
  } catch (cause) {
    const errorMessage = cause instanceof Error ? cause.message : String(cause);
    const now = new Date();
    const [updatedEval] = await database.db
      .update(projectAgentEval)
      .set({
        lastStatus: "fail",
        lastScore: 0,
        lastOutput: "",
        lastReason: errorMessage.slice(0, 500),
        lastDurationMs: Math.max(1, Date.now() - startedAt),
        lastRunAt: now,
        updatedAt: now,
      })
      .where(eq(projectAgentEval.id, testCase.id))
      .returning();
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
  await database.db
    .update(projectAgent)
    .set({ revisions: stampedRevisions })
    .where(eq(projectAgent.id, agentRow.id));
}

async function createEvalImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentID: string,
  raw: ProjectAgentEvalCreate,
): Promise<ProjectAgentEvalView> {
  await ctx.requireMember(userID, projectID);
  const input = projectAgentEvalCreateInput.parse(raw);
  const [agentRow] = await ctx.database.db
    .select({ id: projectAgent.id })
    .from(projectAgent)
    .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
  if (!agentRow) throw new CommandError("not-found", "Agent not found.");

  const now = new Date();
  const [created] = await ctx.database.db
    .insert(projectAgentEval)
    .values({
      id: crypto.randomUUID(),
      projectId: projectID,
      agentId: agentRow.id,
      name: input.name,
      prompt: input.prompt,
      expected: input.expected,
      lastStatus: "pending",
      createdBy: userID,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!created) throw new CommandError("conflict", "Failed to create test case.");
  return toEvalView(created);
}

async function deleteEvalImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  evalID: string,
) {
  await ctx.requireMember(userID, projectID);
  await ctx.database.db
    .delete(projectAgentEval)
    .where(and(eq(projectAgentEval.id, evalID), eq(projectAgentEval.projectId, projectID)));
  return { ok: true as const };
}

async function runEvalsImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentID: string,
  evalID?: string,
): Promise<{ evals: ProjectAgentEvalView[]; runs: ProjectAgentRunView[] }> {
  await ctx.requireMember(userID, projectID);
  const [agentRow] = await ctx.database.db
    .select()
    .from(projectAgent)
    .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
  if (!agentRow) throw new CommandError("not-found", "Agent not found.");

  const targets = await ctx.database.db
    .select()
    .from(projectAgentEval)
    .where(
      evalID
        ? and(
            eq(projectAgentEval.id, evalID),
            eq(projectAgentEval.agentId, agentID),
            eq(projectAgentEval.projectId, projectID),
          )
        : and(eq(projectAgentEval.agentId, agentID), eq(projectAgentEval.projectId, projectID)),
    )
    .orderBy(asc(projectAgentEval.createdAt));

  if (targets.length === 0) return { evals: [], runs: [] };

  const { modelId, connection } = await ctx.resolveProjectModel(
    projectID,
    userID,
    agentRow.modelId,
  );
  const tools = await ctx.buildAgentToolBindings({
    projectID,
    userID,
    agent: agentRow,
    connection,
    defaultModelId: modelId,
  });

  const evalCapabilities = normalizeProjectAgentCapabilities(agentRow.capabilities);
  const evalRepoMatch = ctx.executeWorkspaceAgent
    ? (await ctx.inspectProjectRepository(projectID, userID).catch(() => null))?.repoAgents.find(
        (ra) => slugifyAgentName(ra.id || ra.name) === agentRow.slug,
      )
    : undefined;

  const updatedEvals: ProjectAgentEvalView[] = [];
  const createdRuns: ProjectAgentRunView[] = [];
  for (const testCase of targets) {
    const result = await runSingleEvalCase(ctx, {
      userID,
      projectID,
      agentRow,
      testCase,
      modelId,
      connection,
      tools,
      evalRepoMatch,
      scorerIds: evalCapabilities.scorers,
    });
    if (result.evalView) updatedEvals.push(result.evalView);
    if (result.runView) createdRuns.push(result.runView);
  }

  await stampLatestRevisionEvalSummary(ctx.database, agentRow);
  return { evals: updatedEvals, runs: createdRuns };
}

async function generateEvalsImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentID: string,
): Promise<ProjectAgentEvalView[]> {
  await ctx.requireMember(userID, projectID);
  const [agentRow] = await ctx.database.db
    .select()
    .from(projectAgent)
    .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
  if (!agentRow) throw new CommandError("not-found", "Agent not found.");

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
    const [created] = await ctx.database.db
      .insert(projectAgentEval)
      .values({
        id: crypto.randomUUID(),
        projectId: projectID,
        agentId: agentRow.id,
        name: item.name,
        prompt: item.prompt,
        expected: item.expected,
        lastStatus: "pending",
        createdBy: userID,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (created) insertedViews.push(toEvalView(created));
  }
  return insertedViews;
}

async function evalSummaryImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
): Promise<ProjectAgentEvalSummary> {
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
}

export function createEvalOperations(ctx: ProjectAgentsContext) {
  return {
    createEval: (userID: string, projectID: string, agentID: string, raw: ProjectAgentEvalCreate) =>
      createEvalImpl(ctx, userID, projectID, agentID, raw),
    deleteEval: (userID: string, projectID: string, evalID: string) =>
      deleteEvalImpl(ctx, userID, projectID, evalID),
    runEvals: (userID: string, projectID: string, agentID: string, evalID?: string) =>
      runEvalsImpl(ctx, userID, projectID, agentID, evalID),
    generateEvals: (userID: string, projectID: string, agentID: string) =>
      generateEvalsImpl(ctx, userID, projectID, agentID),
    evalSummary: (userID: string, projectID: string) => evalSummaryImpl(ctx, userID, projectID),
  };
}
