import { and, asc, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { projectAgent, projectAgentEval } from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  type ProjectAgentChatRequest,
  type ProjectAgentEvalCreate,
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
  readJsonColumn,
  recordAgentRun,
  requireProjectAgent,
  resolveCompatibleModelId,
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
  if (!authority.develop && !authority.manage) throw new CommandError("forbidden", message);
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
  const byId = new Map(subRows.map((row) => [row.id, row]));
  const bindings: RuntimeToolBinding[] = [];
  for (const subId of agent.subAgentIds) {
    const sub = subId !== agent.id ? byId.get(subId) : undefined;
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
          readJsonColumn(sub.skills, []),
          readJsonColumn(sub.knowledgeDocs, []),
        ]);
        const subResult = await executeProjectAgentChat({
          agentId: sub.id,
          name: sub.name,
          instructions: sub.instructions,
          skills,
          knowledgeDocs,
          modelId:
            resolveCompatibleModelId(
              sub.modelId,
              connection.provider ?? "openai",
              defaultModelId,
            ) ?? defaultModelId,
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
  return async (input) =>
    (input.depth ?? 0) >= 1 || input.agent.subAgentIds.length === 0
      ? []
      : buildSubAgentToolBindings(
          deps.database,
          input.projectID,
          input.agent,
          input.connection,
          input.defaultModelId,
        );
}

async function prepareContributorRun(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentID: string,
  notFoundMessage?: string,
) {
  await requireContributorOrHigherAuthority(ctx.requireMember, userID, projectID);
  const agentRow = await requireProjectAgent(
    ctx.database.db,
    projectID,
    agentID,
    notFoundMessage ? { notFoundMessage } : undefined,
  );
  const execution = await prepareAgentExecution(ctx, userID, projectID, agentRow);
  return { agentRow, ...execution };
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
      const [{ modelId, connection, tools }, repoMatch] = await Promise.all([
        prepareAgentExecution(ctx, userID, projectID, agentRow),
        findWorkspaceRepoMatch(ctx, projectID, userID, agentRow.slug),
      ]);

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
      const trimmed = message.trim();
      if (!trimmed) {
        await requireContributorOrHigherAuthority(ctx.requireMember, userID, projectID);
        throw new CommandError("invalid", "Message is required.");
      }
      const { agentRow, modelId, connection, tools } = await prepareContributorRun(
        ctx,
        userID,
        projectID,
        agentID,
        "Project agent not found.",
      );
      const repoMatch = findRepoAgentMatch(
        (await ctx.inspectProjectRepository(projectID)).repoAgents,
        agentRow.slug,
      );
      if (!repoMatch) {
        throw new CommandError(
          "not-found",
          "No published version of this agent exists on main yet.",
        );
      }
      const runVariant = (variant: {
        name: string;
        instructions: string;
        skills: AgentRow["skills"];
        knowledgeDocs: AgentRow["knowledgeDocs"];
      }) =>
        executeProjectAgentChat({
          agentId: agentRow.id,
          modelId,
          reasoningEffort: agentRow.reasoningEffort ?? null,
          memoryEnabled: false,
          connection,
          message: trimmed,
          history: [],
          tools,
          ...variant,
        }).then((res) => ({
          outputText: res.outputText,
          durationMs: res.durationMs,
          tokens:
            res.inputTokens !== null || res.outputTokens !== null
              ? (res.inputTokens ?? 0) + (res.outputTokens ?? 0)
              : null,
          modelId: res.modelId,
        }));

      const [published, draft] = await Promise.all([
        runVariant({
          name: repoMatch.name || agentRow.name,
          instructions: repoMatch.instructions || repoMatch.instructionsPreview,
          skills: repoMatch.skills,
          knowledgeDocs: repoMatch.knowledgeDocs,
        }),
        runVariant({
          name: agentRow.name,
          instructions: agentRow.instructions,
          skills: agentRow.skills ?? [],
          knowledgeDocs: agentRow.knowledgeDocs ?? [],
        }),
      ]);
      return { published, draft };
    },
  };
}

type ScorerResult = { id: string; score: number; reason?: string | undefined };

function combineEvalVerdict(
  judgeVerdict: { pass: boolean; score: number; reason: string },
  repoScorerResults: ScorerResult[] | undefined,
) {
  const scorers = repoScorerResults ?? [];
  const failed = scorers.find((s) => s.score < 0.5);
  const avg =
    scorers.length > 0 ? scorers.reduce((sum, s) => sum + s.score, 0) / scorers.length : null;
  const suffix = failed
    ? ` [Scorer ${failed.id}: ${failed.reason || `score ${failed.score}`}]`
    : scorers.length > 0
      ? ` [${scorers.map((s) => `${s.id}: ${Math.round(s.score * 100)}%`).join(", ")}]`
      : "";
  return {
    pass: judgeVerdict.pass && !failed,
    score: avg !== null ? Number(((judgeVerdict.score + avg) / 2).toFixed(2)) : judgeVerdict.score,
    reason: `${judgeVerdict.reason}${suffix}`,
  };
}

async function runSingleEvalCase(
  ctx: ProjectAgentsContext,
  input: {
    userID: string;
    projectID: string;
    agentRow: AgentRow;
    testCase: EvalRow;
    modelId: string;
    connection: ResolvedModelConnection;
    tools: RuntimeToolBinding[];
    repoMatch: RepoAgentSummary | undefined;
    scorerIds: string[];
  },
): Promise<{ evalView?: ProjectAgentEvalView; runView?: ProjectAgentRunView }> {
  const { database } = ctx;
  const { userID, projectID, agentRow, testCase, modelId, connection } = input;
  const startedAt = Date.now();

  const saveEvalOutcome = async (
    fields: {
      lastStatus: "pass" | "fail";
      lastScore: number;
      lastOutput: string;
      lastReason: string;
      lastDurationMs: number;
    },
    now = new Date(),
  ) => {
    const [updated] = await database.db
      .update(projectAgentEval)
      .set({ ...fields, lastRunAt: now, updatedAt: now })
      .where(eq(projectAgentEval.id, testCase.id))
      .returning();
    if (updated) await notifyInvalidation(database.db, { projectId: projectID, scope: "agents" });
    return updated;
  };

  try {
    const { execution, scorerResults } = await executeAgentTurn(ctx, {
      ...input,
      message: testCase.prompt,
      history: [],
      memoryEnabled: false,
    });
    const judgeVerdict = await gradeAgentEvalResponse({
      prompt: testCase.prompt,
      expected: testCase.expected,
      actualOutput: execution.outputText,
      modelId,
      connection,
    });
    const verdict = combineEvalVerdict(judgeVerdict, scorerResults);
    const now = new Date();
    const updatedEval = await saveEvalOutcome(
      {
        lastStatus: verdict.pass ? "pass" : "fail",
        lastScore: verdict.score,
        lastOutput: execution.outputText.slice(0, 8_000),
        lastReason: verdict.reason,
        lastDurationMs: execution.durationMs,
      },
      now,
    );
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
    });
    return updatedEval ? { evalView: toEvalView(updatedEval) } : {};
  }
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

      const [{ modelId, connection, tools }, repoMatch] = await Promise.all([
        prepareAgentExecution(ctx, userID, projectID, agentRow),
        findWorkspaceRepoMatch(ctx, projectID, userID, agentRow.slug),
      ]);
      const scorerIds = normalizeProjectAgentCapabilities(agentRow.capabilities).scorers;

      const results: Array<{ evalView?: ProjectAgentEvalView; runView?: ProjectAgentRunView }> = [];
      let nextIndex = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, targets.length) }, async () => {
          while (nextIndex < targets.length) {
            const index = nextIndex++;
            const testCase = targets[index];
            if (testCase) {
              results[index] = await runSingleEvalCase(ctx, {
                userID,
                projectID,
                agentRow,
                testCase,
                modelId,
                connection,
                tools,
                repoMatch,
                scorerIds,
              });
            }
          }
        }),
      );
      return {
        evals: results.flatMap((r) => (r?.evalView ? [r.evalView] : [])),
        runs: results.flatMap((r) => (r?.runView ? [r.runView] : [])),
      };
    },
  };
}
