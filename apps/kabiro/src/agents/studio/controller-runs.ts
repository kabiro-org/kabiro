import {
  type AgentEvalCase,
  type AgentEvalResultView,
  type ProjectAgentChatMessage,
  type ProjectAgentChatRequest,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  projectAgentChatRequestInput,
  type StudioAgentSummary,
  slugifyAgentName,
} from "#domain/project-agents";
import { evaluateDeterministicChecks } from "#domain/project-agents-evals";
import type { SystemContract } from "#domain/system-contract";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import {
  executeAgentTurn,
  executeProjectAgentChat,
  gradeAgentEvalResponse,
  type ProjectAgentsContext,
  recordAgentRun,
  toEvalResultView,
  toRunView,
  upsertEvalResultRow,
} from "./controller-views";

export async function requireDeveloperOrManagerAuthority(
  requireMember: ProjectAgentsContext["requireMember"],
  userID: string,
  projectID: string,
  message = "Developer or Project Manager permission is required for this Agents Studio action.",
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

async function loadRepoAgent(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentSlug: string,
  includeOverlay = true,
) {
  const repo = await ctx.repoSync.inspectProjectRepository(
    projectID,
    includeOverlay ? userID : undefined,
    { includeOverlay },
  );
  const agent = ctx.repoSync.findAgentBySlug(repo.repoAgents, agentSlug);
  if (!agent) throw new CommandError("not-found", `Repository agent "${agentSlug}" not found.`);
  return { agent, systemContract: repo.systemContract };
}

export function createRunOperations(ctx: ProjectAgentsContext) {
  return {
    async chat(
      userID: string,
      projectID: string,
      agentSlug: string,
      raw: ProjectAgentChatRequest,
      stream?: ChatStreamOptions,
    ): Promise<{ run: ProjectAgentRunView }> {
      const authority = await requireContributorOrHigherAuthority(
        ctx.requireMember,
        userID,
        projectID,
      );
      const canDevelop = Boolean(authority.develop || authority.manage);
      const input = projectAgentChatRequestInput.parse(raw);
      const { agent, systemContract } = await loadRepoAgent(
        ctx,
        userID,
        projectID,
        agentSlug,
        canDevelop,
      );

      const startedAt = Date.now();
      const baseRun = {
        projectId: projectID,
        agentSlug: agent.slug,
        threadId: input.threadId ?? null,
        kind: "chat" as const,
        entityName: agent.name,
        inputText: input.message,
        createdBy: userID,
      };
      try {
        const { execution } = await executeAgentTurn(ctx, {
          userID,
          projectID,
          agent,
          systemContract,
          sessionId: input.threadId,
          message: input.message,
          history: input.history,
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
          modelId: agent.model ?? "workspace-adapter",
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
      agentSlug: string,
      message: string,
    ): Promise<{
      published: { outputText: string; durationMs: number; tokens: number | null; modelId: string };
      draft: { outputText: string; durationMs: number; tokens: number | null; modelId: string };
    }> {
      const authority = await requireContributorOrHigherAuthority(
        ctx.requireMember,
        userID,
        projectID,
      );
      const canDevelop = Boolean(authority.develop || authority.manage);
      const trimmed = message.trim();
      if (!trimmed) throw new CommandError("invalid", "Message is required.");

      const [mainRepo, workspaceRepo] = await Promise.all([
        ctx.repoSync.inspectProjectRepository(projectID, undefined, { includeOverlay: false }),
        ctx.repoSync.inspectProjectRepository(projectID, canDevelop ? userID : undefined, {
          includeOverlay: canDevelop,
        }),
      ]);
      const publishedAgent = ctx.repoSync.findAgentBySlug(mainRepo.repoAgents, agentSlug);
      const draftAgent = ctx.repoSync.findAgentBySlug(workspaceRepo.repoAgents, agentSlug);
      if (!publishedAgent || !draftAgent) {
        throw new CommandError("not-found", "No published version of this agent exists on main.");
      }

      const runVariant = async (
        variant: StudioAgentSummary,
        systemContract: SystemContract | null,
        preferTarget: "staging" | "personal",
      ) => {
        if (variant.runtime) {
          const { execution } = await executeAgentTurn(ctx, {
            userID,
            projectID,
            agent: variant,
            systemContract,
            preferTarget,
            message: trimmed,
            history: [],
          });
          return {
            outputText: execution.outputText,
            durationMs: execution.durationMs,
            tokens:
              execution.inputTokens !== null || execution.outputTokens !== null
                ? (execution.inputTokens ?? 0) + (execution.outputTokens ?? 0)
                : null,
            modelId: execution.modelId,
          };
        }
        const resolved = await ctx.resolveProjectModel(projectID, userID, variant.model);
        const res = await executeProjectAgentChat({
          agentSlug: variant.slug,
          name: variant.name,
          instructions: variant.instructions,
          knowledgeDocs: variant.knowledgeDocs,
          modelId: resolved.modelId,
          reasoningEffort: variant.reasoningEffort,
          memoryEnabled: false,
          connection: resolved.connection,
          message: trimmed,
          history: [],
        });
        return {
          outputText: res.outputText,
          durationMs: res.durationMs,
          tokens:
            res.inputTokens !== null || res.outputTokens !== null
              ? (res.inputTokens ?? 0) + (res.outputTokens ?? 0)
              : null,
          modelId: res.modelId,
        };
      };

      const [published, draft] = await Promise.all([
        runVariant(publishedAgent, mainRepo.systemContract, "staging"),
        runVariant(draftAgent, workspaceRepo.systemContract, "personal"),
      ]);
      return { published, draft };
    },
  };
}

function hasConfiguredChecks(checks: Record<string, unknown> | undefined): boolean {
  if (!checks) return false;
  return Object.values(checks).some((value) =>
    Array.isArray(value) ? value.length > 0 : value !== undefined && value !== null,
  );
}

function combineEvalVerdict(
  judgeVerdict: { pass: boolean; score: number; reason: string },
  deterministicFailures: readonly string[],
) {
  const parts: string[] = [judgeVerdict.reason];
  if (deterministicFailures.length > 0) {
    parts.push(`[Checks: ${deterministicFailures.join(", ")}]`);
  }
  const pass = judgeVerdict.pass && deterministicFailures.length === 0;
  const score =
    deterministicFailures.length > 0 ? Math.min(judgeVerdict.score, 0.4) : judgeVerdict.score;
  return { pass, score, reason: parts.join(" ").slice(0, 600) };
}

async function executeMultiTurnEval(
  ctx: ProjectAgentsContext,
  input: {
    userID: string;
    projectID: string;
    agent: StudioAgentSummary;
    systemContract: SystemContract | null;
    sessionId: string;
    messages: readonly string[];
    modelId?: string | undefined;
    connection?: ResolvedModelConnection | undefined;
  },
) {
  const history: ProjectAgentChatMessage[] = [];
  const allSteps: ProjectAgentRunStep[] = [];
  const assistantOutputs: string[] = [];
  let totalDurationMs = 0;
  let totalInputTokens: number | null = null;
  let totalOutputTokens: number | null = null;
  let lastOutput = "";
  let lastModelId = input.modelId ?? input.agent.model ?? "workspace-adapter";
  let totalSourcesCount: number | undefined;
  let anyBlocked: boolean | undefined;

  for (const prompt of input.messages) {
    const turn = await executeAgentTurn(ctx, {
      userID: input.userID,
      projectID: input.projectID,
      agent: input.agent,
      systemContract: input.systemContract,
      sessionId: input.sessionId,
      message: prompt,
      history,
      modelId: input.modelId,
      connection: input.connection,
    });
    lastOutput = turn.execution.outputText;
    assistantOutputs.push(lastOutput);
    lastModelId = turn.execution.modelId;
    totalDurationMs += turn.execution.durationMs;
    if (turn.execution.inputTokens !== null) {
      totalInputTokens = (totalInputTokens ?? 0) + turn.execution.inputTokens;
    }
    if (turn.execution.outputTokens !== null) {
      totalOutputTokens = (totalOutputTokens ?? 0) + turn.execution.outputTokens;
    }
    allSteps.push(...turn.execution.steps);
    if (typeof turn.sourcesCount === "number") {
      totalSourcesCount = (totalSourcesCount ?? 0) + turn.sourcesCount;
    }
    if (typeof turn.blocked === "boolean") {
      anyBlocked = Boolean(anyBlocked) || turn.blocked;
    }
    history.push({ role: "user", content: prompt }, { role: "assistant", content: lastOutput });
  }

  const fullTranscript =
    input.messages.length > 1
      ? history
          .map((m, idx) => `Turn ${Math.floor(idx / 2) + 1} (${m.role}): ${m.content}`)
          .join("\n\n")
      : lastOutput;
  const allAssistantOutput =
    assistantOutputs.length > 1 ? assistantOutputs.join("\n\n") : lastOutput;

  return {
    allSteps,
    totalDurationMs,
    totalInputTokens,
    totalOutputTokens,
    lastModelId,
    totalSourcesCount,
    anyBlocked,
    fullTranscript,
    allAssistantOutput,
  };
}

async function runSingleEvalCase(
  ctx: ProjectAgentsContext,
  input: {
    userID: string;
    projectID: string;
    agent: StudioAgentSummary;
    systemContract: SystemContract | null;
    testCase: AgentEvalCase;
    judgeModelId?: string | undefined;
    judgeConnection?: ResolvedModelConnection | undefined;
  },
): Promise<{ resultView?: AgentEvalResultView; runView?: ProjectAgentRunView }> {
  const { database } = ctx;
  const { userID, projectID, agent, systemContract, testCase, judgeModelId, judgeConnection } =
    input;
  const startedAt = Date.now();
  const messages = [testCase.prompt, ...(testCase.followUps ?? [])];
  const sessionId = `eval-${agent.slug}-${testCase.id}-${crypto.randomUUID().slice(0, 8)}`;

  try {
    const trace = await executeMultiTurnEval(ctx, {
      userID,
      projectID,
      agent,
      systemContract,
      sessionId,
      messages,
      modelId: judgeModelId,
      connection: judgeConnection,
    });
    const invokedTools = trace.allSteps.filter((s) => s.kind === "tool").map((s) => s.name);
    const deterministicFailures = evaluateDeterministicChecks(
      {
        outputText: trace.allAssistantOutput,
        tools: invokedTools,
        sourcesCount: trace.totalSourcesCount,
        durationMs: trace.totalDurationMs,
        blocked: trace.anyBlocked,
      },
      testCase.checks,
    );
    const needsLlmJudge =
      Boolean(testCase.expected.trim()) ||
      !hasConfiguredChecks(testCase.checks as Record<string, unknown> | undefined);
    const judgeVerdict =
      needsLlmJudge && judgeModelId && judgeConnection
        ? await gradeAgentEvalResponse({
            prompt: messages.join("\n→ "),
            expected: testCase.expected,
            actualOutput: trace.fullTranscript,
            modelId: judgeModelId,
            connection: judgeConnection,
          })
        : {
            pass: deterministicFailures.length === 0,
            score: deterministicFailures.length === 0 ? 1 : 0,
            reason:
              deterministicFailures.length === 0
                ? "All deterministic checks passed."
                : "Deterministic checks failed.",
          };
    const verdict = combineEvalVerdict(judgeVerdict, deterministicFailures);
    const now = new Date();
    const savedResult = await upsertEvalResultRow(database.db, {
      projectId: projectID,
      agentSlug: agent.slug,
      evalKey: testCase.id,
      lastStatus: verdict.pass ? "pass" : "fail",
      lastScore: verdict.score,
      lastOutput: trace.fullTranscript.slice(0, 8_000),
      lastReason: verdict.reason,
      lastDurationMs: trace.totalDurationMs,
      lastTools: invokedTools,
      now,
    });
    const savedRun = await recordAgentRun(database.db, {
      projectId: projectID,
      agentSlug: agent.slug,
      threadId: null,
      kind: "eval",
      entityName: `${agent.name} · ${testCase.name}`,
      status: verdict.pass ? "ok" : "error",
      inputText: messages.join("\n→ "),
      outputText: trace.fullTranscript,
      errorMessage: verdict.pass ? null : verdict.reason,
      modelId: trace.lastModelId,
      durationMs: trace.totalDurationMs,
      inputTokens: trace.totalInputTokens,
      outputTokens: trace.totalOutputTokens,
      steps: trace.allSteps,
      createdBy: userID,
      createdAt: now,
    });
    return {
      ...(savedResult ? { resultView: toEvalResultView(savedResult) } : {}),
      ...(savedRun ? { runView: toRunView(savedRun) } : {}),
    };
  } catch (cause) {
    const errorMessage = cause instanceof Error ? cause.message : String(cause);
    const savedResult = await upsertEvalResultRow(database.db, {
      projectId: projectID,
      agentSlug: agent.slug,
      evalKey: testCase.id,
      lastStatus: "fail",
      lastScore: 0,
      lastOutput: "",
      lastReason: errorMessage.slice(0, 500),
      lastDurationMs: Math.max(1, Date.now() - startedAt),
      lastTools: [],
    });
    return savedResult ? { resultView: toEvalResultView(savedResult) } : {};
  }
}

export function createEvalOperations(ctx: ProjectAgentsContext) {
  return {
    async runEvals(
      userID: string,
      projectID: string,
      agentSlug: string,
      evalKey?: string,
    ): Promise<{ results: AgentEvalResultView[]; runs: ProjectAgentRunView[] }> {
      const authority = await requireContributorOrHigherAuthority(
        ctx.requireMember,
        userID,
        projectID,
      );
      const canDevelop = Boolean(authority.develop || authority.manage);
      const { agent, systemContract } = await loadRepoAgent(
        ctx,
        userID,
        projectID,
        agentSlug,
        canDevelop,
      );
      const targets = evalKey
        ? agent.evals.filter((e) => e.id === evalKey || e.name === evalKey)
        : agent.evals;
      if (targets.length === 0) return { results: [], runs: [] };

      // Project runtime agents use their own provider & env vars; only resolve
      // Kabiro's planning model when needed for LLM-as-Judge or prompt-only agents.
      const needsKabiroModel =
        !agent.runtime ||
        targets.some(
          (tc) =>
            Boolean(tc.expected.trim()) ||
            !hasConfiguredChecks(tc.checks as Record<string, unknown> | undefined),
        );
      const judge = needsKabiroModel
        ? await ctx.resolveProjectModel(projectID, userID, agent.runtime ? undefined : agent.model)
        : undefined;

      const outcomes: Array<{ resultView?: AgentEvalResultView; runView?: ProjectAgentRunView }> =
        [];
      await runBounded(targets, 4, async (testCase, index) => {
        outcomes[index] = await runSingleEvalCase(ctx, {
          userID,
          projectID,
          agent,
          systemContract,
          testCase,
          judgeModelId: judge?.modelId,
          judgeConnection: judge?.connection,
        });
      });
      return {
        results: outcomes.flatMap((r) => (r?.resultView ? [r.resultView] : [])),
        runs: outcomes.flatMap((r) => (r?.runView ? [r.runView] : [])),
      };
    },

    async runRepoEvalSuite(
      userID: string,
      projectID: string,
      agentSlug: string,
    ): Promise<{ results: AgentEvalResultView[] }> {
      const authority = await requireContributorOrHigherAuthority(
        ctx.requireMember,
        userID,
        projectID,
      );
      const canDevelop = Boolean(authority.develop || authority.manage);
      const { agent } = await loadRepoAgent(ctx, userID, projectID, agentSlug, canDevelop);
      if (!agent.evalCommand?.length) {
        throw new CommandError(
          "conflict",
          "This agent does not declare an evalCommand in .kabiro/agents.json.",
        );
      }
      if (!ctx.executeWorkspaceAgent) {
        throw new CommandError("conflict", "Workspace command execution is unavailable.");
      }
      let outcomes: Awaited<ReturnType<typeof ctx.executeWorkspaceAgent.runEvalCommand>>;
      try {
        outcomes = await ctx.executeWorkspaceAgent.runEvalCommand({
          userID,
          projectID,
          command: agent.evalCommand,
        });
      } catch (cause) {
        throw new CommandError(
          "conflict",
          cause instanceof Error ? cause.message : "Repository eval suite failed.",
        );
      }
      const evalById = new Map(agent.evals.map((e) => [e.id, e.id]));
      const evalByName = new Map(agent.evals.map((e) => [e.name.trim().toLowerCase(), e.id]));
      const evalBySlug = new Map(agent.evals.map((e) => [slugifyAgentName(e.name), e.id]));
      const resolveEvalKey = (item: { evalKey: string; name?: string | undefined }) =>
        evalById.get(item.evalKey) ??
        (item.name ? evalByName.get(item.name.trim().toLowerCase()) : undefined) ??
        evalBySlug.get(slugifyAgentName(item.evalKey)) ??
        item.evalKey;
      const now = new Date();
      const saved: AgentEvalResultView[] = [];
      for (const item of outcomes) {
        const row = await upsertEvalResultRow(ctx.database.db, {
          projectId: projectID,
          agentSlug: agent.slug,
          evalKey: resolveEvalKey(item),
          lastStatus: item.passed ? "pass" : "fail",
          lastScore: item.score,
          lastOutput: item.output,
          lastReason: item.reason,
          lastDurationMs: item.durationMs,
          lastTools: item.tools,
          now,
        });
        if (row) saved.push(toEvalResultView(row));
      }
      return { results: saved };
    },
  };
}
