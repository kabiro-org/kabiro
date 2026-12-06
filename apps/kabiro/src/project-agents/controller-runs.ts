import { and, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { projectAgent, projectAgentRun } from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  type ProjectAgentChatRequest,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type ProjectAgentWorkflowRunInput,
  type ProjectAgentWorkflowRunResult,
  projectAgentChatRequestInput,
  slugifyAgentName,
} from "#domain/project/agents";
import { CommandError } from "../command-error";
import type { createMCPConnections } from "../mcp/api";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { type AgentRow, type ProjectAgentsContext, toRunView } from "./controller-views";
import { executeProjectAgentChat, type RuntimeToolBinding } from "./runtime";
import { executeProjectWorkflowRun } from "./workflow-runner";

type ChatStreamOptions = {
  signal?: AbortSignal | undefined;
  onDelta?: ((text: string) => void) | undefined;
  onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
};

async function buildMcpToolBindings(input: {
  database: ReturnType<typeof createDatabase>;
  mcpConnections: ReturnType<typeof createMCPConnections>;
  requireMember: ProjectAgentsContext["requireMember"];
  projectID: string;
  userID: string;
  mcpConnectionIds: readonly string[];
}): Promise<RuntimeToolBinding[]> {
  const { database, mcpConnections, requireMember, projectID, userID, mcpConnectionIds } = input;
  const view = await mcpConnections.library.view(userID, projectID).catch(() => null);
  if (!view) return [];

  const bindings: RuntimeToolBinding[] = [];
  for (const connId of mcpConnectionIds) {
    const entry = view.entries.find((e) => e.id === connId);
    const conn = entry?.connection;
    const rev = entry?.revisions.find((r) => r.id === conn?.revisionId) ?? entry?.revisions[0];
    if (!entry || !conn || !rev || conn.state !== "ready") continue;
    const storedConn = await database.client
      .begin((sql) => mcpConnections.library.connectionIn(sql, entry.id))
      .catch(() => null);
    if (!storedConn) continue;
    const allowedTools = (conn.tools ?? []).filter((t) => conn.allowedTools.includes(t.name));
    for (const tool of allowedTools.slice(0, 12)) {
      const assignment = {
        connectionId: entry.id,
        revisionId: rev.id,
        credentialEpoch: storedConn.credentialEpoch,
        policyVersion: storedConn.version,
        required: false,
        tools: [tool],
      };
      bindings.push({
        id: `mcp_${rev.content.name.replace(/[^a-zA-Z0-9]+/g, "_").slice(0, 20)}_${tool.name}`,
        description: `${rev.content.name} / ${tool.name}: ${tool.description}`,
        execute: async (args) => {
          const res = await mcpConnections.call(
            assignment,
            projectID,
            userID,
            tool.name,
            args,
            async () => {
              await requireMember(userID, projectID);
            },
            AbortSignal.timeout(30_000),
          );
          return res.content;
        },
      });
    }
  }
  return bindings;
}

async function buildSubAgentToolBindings(input: {
  database: ReturnType<typeof createDatabase>;
  projectID: string;
  agent: AgentRow;
  connection: ResolvedModelConnection;
  defaultModelId: string;
}): Promise<RuntimeToolBinding[]> {
  const { database, projectID, agent, connection, defaultModelId } = input;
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
        const subResult = await executeProjectAgentChat({
          agentId: sub.id,
          name: sub.name,
          instructions: sub.instructions,
          skills: sub.skills ?? [],
          knowledgeDocs: sub.knowledgeDocs ?? [],
          modelId: sub.modelId || defaultModelId,
          temperature: sub.temperature,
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
  mcpConnections: ReturnType<typeof createMCPConnections> | undefined;
  requireMember: ProjectAgentsContext["requireMember"];
}): ProjectAgentsContext["buildAgentToolBindings"] {
  const { database, mcpConnections, requireMember } = deps;

  return async function buildAgentToolBindings(input) {
    const bindings: RuntimeToolBinding[] = [];

    if (mcpConnections && input.agent.mcpConnectionIds.length > 0) {
      bindings.push(
        ...(await buildMcpToolBindings({
          database,
          mcpConnections,
          requireMember,
          projectID: input.projectID,
          userID: input.userID,
          mcpConnectionIds: input.agent.mcpConnectionIds,
        })),
      );
    }

    if ((input.depth ?? 0) < 1 && input.agent.subAgentIds.length > 0) {
      bindings.push(
        ...(await buildSubAgentToolBindings({
          database,
          projectID: input.projectID,
          agent: input.agent,
          connection: input.connection,
          defaultModelId: input.defaultModelId,
        })),
      );
    }

    return bindings;
  };
}

async function tryExecuteWorkspaceChat(
  ctx: ProjectAgentsContext,
  params: {
    userID: string;
    projectID: string;
    agentRow: AgentRow;
    input: ReturnType<typeof projectAgentChatRequestInput.parse>;
    stream?: ChatStreamOptions | undefined;
  },
): Promise<Awaited<ReturnType<typeof executeProjectAgentChat>> | null> {
  if (!ctx.executeWorkspaceAgent) return null;
  const repoScan = await ctx
    .inspectProjectRepository(params.projectID, params.userID)
    .catch(() => null);
  const repoMatch = repoScan?.repoAgents.find(
    (ra) => slugifyAgentName(ra.id || ra.name) === params.agentRow.slug,
  );
  if (!repoMatch) return null;

  const capabilities = normalizeProjectAgentCapabilities(params.agentRow.capabilities);
  const wsRes = await ctx.executeWorkspaceAgent({
    userID: params.userID,
    projectID: params.projectID,
    mastraRoot: repoMatch.mastraRoot,
    agentSlug: repoMatch.id || params.agentRow.slug,
    message: params.input.message,
    history: params.agentRow.memoryEnabled ? params.input.history : [],
    scorerIds: capabilities.scorers,
  });
  if (!wsRes.executed) return null;

  for (const step of wsRes.steps) params.stream?.onStep?.(step);
  if (wsRes.outputText) params.stream?.onDelta?.(wsRes.outputText);
  return {
    outputText: wsRes.outputText,
    modelId: wsRes.modelId,
    durationMs: wsRes.durationMs,
    inputTokens: wsRes.inputTokens,
    outputTokens: wsRes.outputTokens,
    steps: wsRes.steps,
  };
}

async function chatImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentID: string,
  raw: ProjectAgentChatRequest,
  stream?: ChatStreamOptions,
): Promise<{ run: ProjectAgentRunView }> {
  await ctx.requireMember(userID, projectID);
  const input = projectAgentChatRequestInput.parse(raw);

  const [agentRow] = await ctx.database.db
    .select()
    .from(projectAgent)
    .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
  if (!agentRow) throw new CommandError("not-found", "Agent not found.");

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

  const startedAt = Date.now();
  try {
    const wsExecution = await tryExecuteWorkspaceChat(ctx, {
      userID,
      projectID,
      agentRow,
      input,
      stream,
    });
    const execution =
      wsExecution ??
      (await executeProjectAgentChat({
        agentId: agentRow.id,
        name: agentRow.name,
        instructions: agentRow.instructions,
        skills: agentRow.skills ?? [],
        knowledgeDocs: agentRow.knowledgeDocs ?? [],
        modelId,
        temperature: agentRow.temperature,
        memoryEnabled: agentRow.memoryEnabled,
        connection,
        message: input.message,
        history: input.history,
        tools,
        ...(stream?.signal ? { signal: stream.signal } : {}),
        ...(stream?.onDelta ? { onDelta: stream.onDelta } : {}),
        ...(stream?.onStep ? { onStep: stream.onStep } : {}),
      }));

    const [savedRun] = await ctx.database.db
      .insert(projectAgentRun)
      .values({
        id: crypto.randomUUID(),
        projectId: projectID,
        agentId: agentRow.id,
        threadId: input.threadId ?? null,
        kind: "chat",
        entityName: agentRow.name,
        status: "ok",
        inputText: input.message,
        outputText: execution.outputText,
        errorMessage: null,
        modelId: execution.modelId,
        durationMs: execution.durationMs,
        inputTokens: execution.inputTokens,
        outputTokens: execution.outputTokens,
        steps: execution.steps,
        createdBy: userID,
        createdAt: new Date(),
      })
      .returning();
    if (!savedRun) throw new CommandError("conflict", "Failed to record run.");
    return { run: toRunView(savedRun) };
  } catch (cause) {
    const errorMessage = cause instanceof Error ? cause.message : String(cause);
    const [savedRun] = await ctx.database.db
      .insert(projectAgentRun)
      .values({
        id: crypto.randomUUID(),
        projectId: projectID,
        agentId: agentRow.id,
        threadId: input.threadId ?? null,
        kind: "chat",
        entityName: agentRow.name,
        status: "error",
        inputText: input.message,
        outputText: "",
        errorMessage: errorMessage.slice(0, 1000),
        modelId,
        durationMs: Math.max(1, Date.now() - startedAt),
        inputTokens: null,
        outputTokens: null,
        steps: [],
        createdBy: userID,
        createdAt: new Date(),
      })
      .returning();
    if (savedRun) return { run: toRunView(savedRun) };
    throw cause;
  }
}

async function comparePromptImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  agentID: string,
  message: string,
): Promise<{
  published: { outputText: string; durationMs: number; tokens: number | null; modelId: string };
  draft: { outputText: string; durationMs: number; tokens: number | null; modelId: string };
}> {
  await ctx.requireMember(userID, projectID);
  const trimmed = message.trim();
  if (!trimmed) throw new CommandError("invalid", "Message is required.");

  const [agentRow] = await ctx.database.db
    .select()
    .from(projectAgent)
    .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)))
    .limit(1);
  if (!agentRow) throw new CommandError("not-found", "Project agent not found.");

  const repoScan = await ctx.inspectProjectRepository(projectID);
  const repoMatch = repoScan.repoAgents.find(
    (ra) => slugifyAgentName(ra.id || ra.name) === agentRow.slug,
  );
  if (!repoMatch) {
    throw new CommandError("not-found", "No published version of this agent exists on main yet.");
  }

  const resolved = await ctx.resolveProjectModel(projectID, userID, agentRow.modelId);
  const tools = await ctx.buildAgentToolBindings({
    projectID,
    userID,
    agent: agentRow,
    connection: resolved.connection,
    defaultModelId: resolved.modelId,
  });

  const [publishedRes, draftRes] = await Promise.all([
    executeProjectAgentChat({
      agentId: agentRow.id,
      name: repoMatch.name || agentRow.name,
      instructions: repoMatch.instructions || repoMatch.instructionsPreview,
      skills: repoMatch.skills,
      knowledgeDocs: repoMatch.knowledgeDocs,
      modelId: resolved.modelId,
      temperature: agentRow.temperature ?? null,
      memoryEnabled: false,
      connection: resolved.connection,
      message: trimmed,
      history: [],
      tools,
    }),
    executeProjectAgentChat({
      agentId: agentRow.id,
      name: agentRow.name,
      instructions: agentRow.instructions,
      skills: agentRow.skills ?? [],
      knowledgeDocs: agentRow.knowledgeDocs ?? [],
      modelId: resolved.modelId,
      temperature: agentRow.temperature ?? null,
      memoryEnabled: false,
      connection: resolved.connection,
      message: trimmed,
      history: [],
      tools,
    }),
  ]);

  const totalTok = (inTok: number | null, outTok: number | null) =>
    inTok !== null || outTok !== null ? (inTok ?? 0) + (outTok ?? 0) : null;

  return {
    published: {
      outputText: publishedRes.outputText,
      durationMs: publishedRes.durationMs,
      tokens: totalTok(publishedRes.inputTokens, publishedRes.outputTokens),
      modelId: publishedRes.modelId,
    },
    draft: {
      outputText: draftRes.outputText,
      durationMs: draftRes.durationMs,
      tokens: totalTok(draftRes.inputTokens, draftRes.outputTokens),
      modelId: draftRes.modelId,
    },
  };
}

async function runWorkflowImpl(
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  rawInput: ProjectAgentWorkflowRunInput,
): Promise<ProjectAgentWorkflowRunResult> {
  await ctx.requireMember(userID, projectID);
  const repoScan = await ctx.inspectProjectRepository(projectID);
  const workflow = repoScan.repoWorkflows.find((w) => w.id === rawInput.workflowId);
  if (!workflow) {
    throw new CommandError(
      "not-found",
      `Workflow "${rawInput.workflowId}" not found in repository.`,
    );
  }
  return executeProjectWorkflowRun({
    database: ctx.database,
    userID,
    projectID,
    workflow,
    rawInput,
    resolveModel: ctx.resolveProjectModel,
    executeWorkspaceStep: ctx.executeWorkspaceStep,
  });
}

export function createRunOperations(ctx: ProjectAgentsContext) {
  return {
    chat: (
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentChatRequest,
      stream?: ChatStreamOptions,
    ) => chatImpl(ctx, userID, projectID, agentID, raw, stream),
    comparePrompt: (userID: string, projectID: string, agentID: string, message: string) =>
      comparePromptImpl(ctx, userID, projectID, agentID, message),
    runWorkflow: (userID: string, projectID: string, rawInput: ProjectAgentWorkflowRunInput) =>
      runWorkflowImpl(ctx, userID, projectID, rawInput),
  };
}
