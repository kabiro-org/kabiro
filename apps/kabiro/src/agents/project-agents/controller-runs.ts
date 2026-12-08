import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { projectAgent } from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  type ProjectAgentChatRequest,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type ProjectAgentWorkflowRunInput,
  type ProjectAgentWorkflowRunResult,
  projectAgentChatRequestInput,
} from "#domain/project/agents";
import { CommandError } from "../../shared/command-error";
import type { createMCPConnections } from "../../integrations/mcp/api";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import {
  type AgentRow,
  executeAgentTurn,
  findRepoAgentMatch,
  findWorkspaceRepoMatch,
  type ProjectAgentsContext,
  prepareAgentExecution,
  readAgentKnowledgeDocs,
  recordAgentRun,
  requireProjectAgent,
  toRunView,
} from "./controller-views";
import { executeProjectAgentChat, type RuntimeToolBinding } from "./runtime";
import { executeProjectWorkflowRun } from "./workflow-runner";

type ChatStreamOptions = {
  signal?: AbortSignal | undefined;
  onDelta?: ((text: string) => void) | undefined;
  onStep?: ((step: ProjectAgentRunStep) => void) | undefined;
};

async function buildMcpToolBindings(
  database: ReturnType<typeof createDatabase>,
  mcpConnections: ReturnType<typeof createMCPConnections>,
  requireMember: ProjectAgentsContext["requireMember"],
  projectID: string,
  userID: string,
  mcpConnectionIds: readonly string[],
): Promise<RuntimeToolBinding[]> {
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
        execute: async (args) =>
          (
            await mcpConnections.call(
              assignment,
              projectID,
              userID,
              tool.name,
              args,
              async () => {
                await requireMember(userID, projectID);
              },
              AbortSignal.timeout(30_000),
            )
          ).content,
      });
    }
  }
  return bindings;
}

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
        const knowledgeDocs = await readAgentKnowledgeDocs(sub.knowledgeDocs);
        const subResult = await executeProjectAgentChat({
          agentId: sub.id,
          name: sub.name,
          instructions: sub.instructions,
          skills: sub.skills ?? [],
          knowledgeDocs,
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
        ...(await buildMcpToolBindings(
          database,
          mcpConnections,
          requireMember,
          input.projectID,
          input.userID,
          input.agent.mcpConnectionIds,
        )),
      );
    }
    if ((input.depth ?? 0) < 1 && input.agent.subAgentIds.length > 0) {
      bindings.push(
        ...(await buildSubAgentToolBindings(
          database,
          input.projectID,
          input.agent,
          input.connection,
          input.defaultModelId,
        )),
      );
    }
    return bindings;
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
      await ctx.requireMember(userID, projectID);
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
      await ctx.requireMember(userID, projectID);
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
        temperature: agentRow.temperature ?? null,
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

    async runWorkflow(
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
    },
  };
}
