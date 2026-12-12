import { and, asc, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { projectAgent, projectAgentEval } from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  type ProjectAgentChatRequest,
  type ProjectAgentEvalCreate,
  type ProjectAgentEvalSummary,
  type ProjectAgentEvalView,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  projectAgentChatRequestInput,
  projectAgentEvalCreateInput,
  type RepoAgentSummary,
} from "#domain/project-agents";
import { CommandError } from "../../shared/command-error";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import {
  type AgentRow,
  type EvalRow,
  executeAgentTurn,
  executeProjectAgentChat,
  findRepoAgentMatch,
  findWorkspaceRepoMatch,
  gradeAgentEvalResponse,
  insertAgentEvalRow,
  type ProjectAgentsContext,
  prepareAgentExecution,
  type RuntimeToolBinding,
  readAgentKnowledgeDocs,
  readAgentSkills,
  recordAgentRun,
  requireProjectAgent,
  storeAgentRevisions,
  toEvalView,
  toRunView,
} from "./controller-views";

export async function requireDeveloperOrManagerAuthority(
  requireMember: ProjectAgentsContext["requireMember"],
  userID: string,
  projectID: string,
  message = "Developer or Project Manager permission is required for Agents Studio actions.",
) {
  const authority = await requireMember(userID, projectID);
  if (!authority.develop && !authority.manage) {
    throw new CommandError("forbidden", message);
  }
  return authority;
}

export async function requireContributorOrHigherAuthority(
  requireMember: ProjectAgentsContext["requireMember"],
  userID: string,
  projectID: string,
  message = "Project member permission is required for Agents Studio Playground and Evals.",
) {
  const authority = await requireMember(userID, projectID);
  if (!authority.contribute && !authority.develop && !authority.manage) {
    throw new CommandError("forbidden", message);
  }
  return authority;
}

function resolveSubAgentModelId(
  preferredModelId: string | null | undefined,
  provider: string,
  fallbackModelId: string,
): string {
  const strip = (id: string) => {
    const trimmed = id.trim();
    const prefix = `${provider}/`;
    return trimmed.toLowerCase().startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
  };
  const preferred = preferredModelId?.trim() ?? "";
  if (!preferred) return strip(fallbackModelId);
  const lower = preferred.toLowerCase();
  const compatible = lower.includes("/")
    ? lower.startsWith(`${provider}/`)
    : lower.startsWith("gemini-")
      ? provider === "google"
      : lower.startsWith("claude-")
        ? provider === "anthropic"
        : lower.startsWith("deepseek-")
          ? provider === "deepseek"
          : /^(gpt-|o1|o3|o4)/.test(lower)
            ? provider === "openai"
            : true;
  return compatible ? strip(preferred) : strip(fallbackModelId);
}

type ChatStreamOptions = {
  signal?: AbortSignal | undefined;
  onDelta?: ((text: string) => void) | undefined;
  onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
};

async function buildSubAgentToolBindings(
  database: ReturnType<typeof createDatabase>,
  projectID: string,
  agent: AgentRow,
  connection: ResolvedModelConnection,
  defaultModelId: string,
): Promise<RuntimeToolBinding[]> {
  const subRows = await database.db
    .select()
    .from(projectAgent)
    .where(eq(projectAgent.projectId, projectID));

  const bindings: RuntimeToolBinding[] = [];
  for (const subId of agent.subAgentIds) {
    if (subId === agent.id) continue;
    const sub = subRows.find((r) => r.id === subId);
    if (!sub) continue;
    bindings.push({
      id: `subagent_${sub.slug}`,
      description: `Delegate a task to sub-agent "${sub.name}": ${sub.description || "Project sub-agent"}. Pass { "prompt": "..." }.`,
      execute: async (args) => {
        const prompt =
          typeof args["prompt"] === "string"
            ? args["prompt"]
            : typeof args["message"] === "string"
              ? args["message"]
              : JSON.stringify(args);
        const [skills, knowledgeDocs] = await Promise.all([
          readAgentSkills(sub.skills),
          readAgentKnowledgeDocs(sub.knowledgeDocs),
        ]);
        const subResult = await executeProjectAgentChat({
          agentId: sub.id,
          name: sub.name,
          instructions: sub.instructions,
          skills,
          knowledgeDocs,
          modelId: resolveSubAgentModelId(
            sub.modelId,
            connection.provider ?? "openai",
            defaultModelId,
          ),
          reasoningEffort: sub.reasoningEffort,
          memoryEnabled: false,
          connection,
          message: prompt,
          history: [],
        });
        return subResult.outputText;
      },
    });
  }
  return bindings;
}

export function createToolBindingsLoader(deps: {
  database: ReturnType<typeof createDatabase>;
}): ProjectAgentsContext["buildAgentToolBindings"] {
  const { database } = deps;

  return async function buildAgentToolBindings(input) {
    if ((input.depth ?? 0) >= 1 || input.agent.subAgentIds.length === 0) return [];
    return buildSubAgentToolBindings(
      database,
      input.projectID,
      input.agent,
      input.connection,
      input.defaultModelId,
    );
  };
}

export function createRunOperations(ctx: ProjectAgentsContext) {
  return {
    async chat(
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentChatRequest,
      stream?: ChatStreamOptions,
    ): Promise<{ run: ProjectAgentRunView }> {
      await requireContributorOrHigherAuthority(ctx.requireMember, userID, projectID);
      const input = projectAgentChatRequestInput.parse(raw);
      const agentRow = await requireProjectAgent(ctx.database.db, projectID, agentID);
      const { modelId, connection, tools } = await prepareAgentExecution(
        ctx,
        userID,
        projectID,
        agentRow,
      );

      const startedAt = Date.now();
      const baseRun = {
        projectId: projectID,
        agentId: agentRow.id,
        threadId: input.threadId ?? null,
        kind: "chat" as const,
        entityName: agentRow.name,
        inputText: input.message,
        createdBy: userID,
      };
      try {
        const repoMatch = await findWorkspaceRepoMatch(ctx, projectID, userID, agentRow.slug);
        const { execution } = await executeAgentTurn(ctx, {
          userID,
          projectID,
          agentRow,
          message: input.message,
          history: input.history,
          memoryEnabled: agentRow.memoryEnabled,
          modelId,
          connection,
          tools,
          repoMatch,
          scorerIds: normalizeProjectAgentCapabilities(agentRow.capabilities).scorers,
          stream,
        });

        const savedRun = await recordAgentRun(ctx.database.db, {
          ...baseRun,
          status: "ok",
          outputText: execution.outputText,
          errorMessage: null,
          modelId: execution.modelId,
          durationMs: execution.durationMs,
          inputTokens: execution.inputTokens,
          outputTokens: execution.outputTokens,
          steps: execution.steps,
        });
        if (!savedRun) throw new CommandError("conflict", "Failed to record run.");
        return { run: toRunView(savedRun) };
      } catch (cause) {
        const errorMessage = cause instanceof Error ? cause.message : String(cause);
        const savedRun = await recordAgentRun(ctx.database.db, {
          ...baseRun,
          status: "error",
          outputText: "",
          errorMessage: errorMessage.slice(0, 1000),
          modelId,
          durationMs: Math.max(1, Date.now() - startedAt),
          inputTokens: null,
          outputTokens: null,
          steps: [],
        });
        if (cause instanceof CommandError) throw cause;
        if (savedRun) return { run: toRunView(savedRun) };
        throw cause;
      }
    },

    async comparePrompt(
      userID: string,
      projectID: string,
      agentID: string,
      message: string,
    ): Promise<{
      published: { outputText: string; durationMs: number; tokens: number | null; modelId: string };
      draft: { outputText: string; durationMs: number; tokens: number | null; modelId: string };
    }> {
      await requireContributorOrHigherAuthority(ctx.requireMember, userID, projectID);
      const trimmed = message.trim();
      if (!trimmed) throw new CommandError("invalid", "Message is required.");

      const agentRow = await requireProjectAgent(ctx.database.db, projectID, agentID, {
        notFoundMessage: "Project agent not found.",
      });
      const repoScan = await ctx.inspectProjectRepository(projectID);
      const repoMatch = findRepoAgentMatch(repoScan.repoAgents, agentRow.slug);
      if (!repoMatch) {
        throw new CommandError(
          "not-found",
          "No published version of this agent exists on main yet.",
        );
      }

      const { modelId, connection, tools } = await prepareAgentExecution(
        ctx,
        userID,
        projectID,
        agentRow,
      );

      const shared = {
        agentId: agentRow.id,
        modelId,
        reasoningEffort: agentRow.reasoningEffort ?? null,
        memoryEnabled: false,
        connection,
        message: trimmed,
        history: [] as const,
        tools,
      };
      const [publishedRes, draftRes] = await Promise.all([
        executeProjectAgentChat({
          ...shared,
          name: repoMatch.name || agentRow.name,
          instructions: repoMatch.instructions || repoMatch.instructionsPreview,
          skills: repoMatch.skills,
          knowledgeDocs: repoMatch.knowledgeDocs,
        }),
        executeProjectAgentChat({
          ...shared,
          name: agentRow.name,
          instructions: agentRow.instructions,
          skills: agentRow.skills ?? [],
          knowledgeDocs: agentRow.knowledgeDocs ?? [],
        }),
      ]);

      const format = (res: typeof publishedRes) => ({
        outputText: res.outputText,
        durationMs: res.durationMs,
        tokens:
          res.inputTokens !== null || res.outputTokens !== null
            ? (res.inputTokens ?? 0) + (res.outputTokens ?? 0)
            : null,
        modelId: res.modelId,
      });
      return { published: format(publishedRes), draft: format(draftRes) };
    },
  };
}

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
    if (updated) {
      await notifyInvalidation(database.db, { projectId: projectID, scope: "agents" });
    }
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
  await notifyInvalidation(database.db, [
    { projectId: agentRow.projectId, scope: "agents" },
    { projectId: agentRow.projectId, scope: "system" },
  ]);
}

export function createEvalOperations(ctx: ProjectAgentsContext) {
  return {
    async createEval(
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentEvalCreate,
    ): Promise<ProjectAgentEvalView> {
      await requireContributorOrHigherAuthority(ctx.requireMember, userID, projectID);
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
      await requireDeveloperOrManagerAuthority(ctx.requireMember, userID, projectID);
      const deleted = await ctx.database.db
        .delete(projectAgentEval)
        .where(and(eq(projectAgentEval.id, evalID), eq(projectAgentEval.projectId, projectID)))
        .returning({ id: projectAgentEval.id });
      if (deleted.length > 0) {
        await notifyInvalidation(ctx.database.db, { projectId: projectID, scope: "agents" });
      }
      return { ok: true as const };
    },

    async runEvals(
      userID: string,
      projectID: string,
      agentID: string,
      evalID?: string,
    ): Promise<{ evals: ProjectAgentEvalView[]; runs: ProjectAgentRunView[] }> {
      await requireContributorOrHigherAuthority(ctx.requireMember, userID, projectID);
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
