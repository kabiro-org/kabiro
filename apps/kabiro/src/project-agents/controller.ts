import { and, asc, desc, eq } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  monitoringHook,
  operation,
  projectAgent,
  projectAgentEval,
  projectAgentRun,
} from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES,
  PROJECT_AGENT_MAX_KNOWLEDGE_DOCS,
  type ProjectAgentChatRequest,
  type ProjectAgentCreate,
  type ProjectAgentEvalCreate,
  type ProjectAgentEvalSummary,
  type ProjectAgentEvalView,
  type ProjectAgentKnowledgeUpload,
  type ProjectAgentRunView,
  type ProjectAgentsStudioSnapshot,
  type ProjectAgentUpdate,
  type ProjectAgentView,
  type ProjectAgentWorkflowRunInput,
  type ProjectAgentWorkflowRunResult,
  type ProjectMcpOption,
  projectAgentChatRequestInput,
  projectAgentCreateInput,
  projectAgentEvalCreateInput,
  projectAgentKnowledgeUploadInput,
  projectAgentUpdateInput,
  slugifyAgentName,
} from "#domain/project/agents";
import type { createForgejoClient } from "#forge/forge";
import { projectAccessIn } from "../access/authority";
import { CommandError } from "../command-error";
import type { createMCPConnections } from "../mcp/api";
import type { createModelConnections, createModelSettingsController } from "../models/api";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import type { RuntimeHub } from "../runtime/transport-api";
import type { createWorkspaceCommands } from "../workspace/api";
import { createWorkspaceAgentExecutor, findAwakeWorkspaceID } from "./agent-workspace-exec";
import { createProjectAgentRepoSync } from "./repo-sync";
import {
  executeProjectAgentChat,
  generateAgentEvalsWithModel,
  gradeAgentEvalResponse,
  type RuntimeToolBinding,
} from "./runtime";
import { executeProjectWorkflowRun } from "./workflow-runner";
import { createWorkspaceStepExecutor } from "./workflow-workspace-exec";

type AgentRow = typeof projectAgent.$inferSelect;
type EvalRow = typeof projectAgentEval.$inferSelect;
type RunRow = typeof projectAgentRun.$inferSelect;

function toAgentView(row: AgentRow): ProjectAgentView {
  return {
    id: row.id,
    projectId: row.projectId,
    slug: row.slug,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    modelId: row.modelId,
    temperature: row.temperature,
    memoryEnabled: row.memoryEnabled,
    mcpConnectionIds: row.mcpConnectionIds ?? [],
    subAgentIds: row.subAgentIds ?? [],
    skills: row.skills ?? [],
    knowledgeDocs: row.knowledgeDocs ?? [],
    capabilities: normalizeProjectAgentCapabilities(row.capabilities),
    revisions: row.revisions ?? [],
    publishedBranch: row.publishedBranch,
    publishedPrUrl: row.publishedPrUrl,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toEvalView(row: EvalRow): ProjectAgentEvalView {
  return {
    id: row.id,
    projectId: row.projectId,
    agentId: row.agentId,
    name: row.name,
    prompt: row.prompt,
    expected: row.expected,
    lastStatus: row.lastStatus,
    lastScore: row.lastScore,
    lastOutput: row.lastOutput,
    lastReason: row.lastReason,
    lastDurationMs: row.lastDurationMs,
    lastRunAt: row.lastRunAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRunView(row: RunRow): ProjectAgentRunView {
  return {
    id: row.id,
    projectId: row.projectId,
    agentId: row.agentId,
    threadId: row.threadId,
    source: row.source ?? "studio",
    environment: row.environment ?? null,
    promptVersion: row.promptVersion ?? null,
    feedbackScore: row.feedbackScore ?? null,
    traceId: row.traceId ?? null,
    kind: row.kind,
    entityName: row.entityName,
    status: row.status,
    inputText: row.inputText,
    outputText: row.outputText,
    errorMessage: row.errorMessage,
    modelId: row.modelId,
    durationMs: row.durationMs,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    steps: row.steps ?? [],
    createdAt: row.createdAt.toISOString(),
  };
}

const SUPPORTED_KNOWLEDGE_MEDIA_TYPES = new Set([
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
]);

function normalizeKnowledgeMediaType(fileName: string, mediaType: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".docx"))
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const cleaned = mediaType.split(";")[0]?.trim().toLowerCase() ?? "text/plain";
  return cleaned;
}

export type ProjectAgentsControllerDependencies = {
  database: ReturnType<typeof createDatabase>;
  forge?: ReturnType<typeof createForgejoClient> | undefined;
  forgeOwner?: string | undefined;
  modelSettings?: ReturnType<typeof createModelSettingsController> | undefined;
  modelConnections?: ReturnType<typeof createModelConnections> | undefined;
  mcpConnections?: ReturnType<typeof createMCPConnections> | undefined;
  fallbackModelConnection?: (() => ResolvedModelConnection | undefined) | undefined;
  convertDocument?:
    | ((data: Uint8Array, mediaType: string) => Promise<{ text: string }>)
    | undefined;
  workspaceCommands?: ReturnType<typeof createWorkspaceCommands> | undefined;
  runtimeHub?: Pick<RuntimeHub, "connected" | "parentOperation" | "childRequest"> | undefined;
};

export function createProjectAgentsController(dependencies: ProjectAgentsControllerDependencies) {
  const {
    database,
    forge,
    forgeOwner,
    modelSettings,
    modelConnections,
    mcpConnections,
    fallbackModelConnection,
    convertDocument,
    workspaceCommands,
    runtimeHub,
  } = dependencies;

  const executeWorkspaceStep =
    workspaceCommands && runtimeHub
      ? createWorkspaceStepExecutor({ database, workspaceCommands, runtimeHub })
      : undefined;

  const executeWorkspaceAgent =
    workspaceCommands && runtimeHub
      ? createWorkspaceAgentExecutor({ database, workspaceCommands, runtimeHub })
      : undefined;

  async function listConfiguredEnvKeys(projectID: string): Promise<string[]> {
    const rows = await database.db
      .select({ payload: operation.payload })
      .from(operation)
      .where(
        and(
          eq(operation.kind, "environments.environment"),
          eq(operation.scopeType, "project"),
          eq(operation.scopeId, projectID),
        ),
      )
      .limit(8);
    const keys = new Set<string>();
    for (const row of rows) {
      const manifest = (row.payload as { manifest?: { variables?: Array<{ name?: unknown }> } })
        ?.manifest;
      for (const variable of manifest?.variables ?? []) {
        if (typeof variable?.name === "string" && variable.name.trim()) {
          keys.add(variable.name.trim());
        }
      }
    }
    return [...keys].sort();
  }

  async function requireMember(userID: string, projectID: string) {
    return database.client.begin(async (sql) => projectAccessIn(sql, userID, projectID));
  }

  async function resolveProjectModel(
    projectID: string,
    userID: string,
    preferredModelId?: string | null,
  ): Promise<{ modelId: string; connection: ResolvedModelConnection }> {
    const resolved = await database.client.begin(async (sql) => {
      const defaultModel = modelSettings
        ? await modelSettings.resolve("planning", sql, { projectID, userID }).catch(() => null)
        : null;
      const reference = modelConnections
        ? await modelConnections.reference("planning", sql).catch(() => null)
        : null;
      return {
        modelId: preferredModelId?.trim() || defaultModel,
        connectionID: reference?.connectionID ?? null,
        connectionVersion: reference?.version ?? null,
      };
    });

    const connection =
      modelConnections && resolved.connectionID && resolved.connectionVersion
        ? await modelConnections.resolve(resolved.connectionID, resolved.connectionVersion)
        : fallbackModelConnection?.();

    if (!connection || !resolved.modelId) {
      throw new CommandError(
        "conflict",
        "No AI model is configured yet. Configure a model in Settings → Models first.",
      );
    }

    return { modelId: resolved.modelId, connection };
  }

  async function listAvailableModels(projectID: string, userID: string) {
    return database.client.begin(async (sql) => {
      const defaultModelId = modelSettings
        ? await modelSettings.resolve("planning", sql, { projectID, userID }).catch(() => null)
        : null;
      const available: string[] = [];
      if (defaultModelId) available.push(defaultModelId);
      if (modelSettings) {
        try {
          const settings = await modelSettings.get(sql);
          for (const candidate of [
            settings.planningModelId,
            settings.buildModelId,
            ...settings.models,
          ]) {
            if (candidate && !available.includes(candidate)) available.push(candidate);
          }
        } catch {
          /* Ignore optional model catalogue expansion. */
        }
      }
      return { defaultModelId, availableModels: available.slice(0, 24) };
    });
  }

  const repoSync = createProjectAgentRepoSync({
    database,
    forge,
    forgeOwner,
    runtimeHub,
    toAgentView,
    listAvailableModels,
  });
  const inspectProjectRepository = repoSync.inspectProjectRepository;

  async function loadProjectMcpOptions(
    userID: string,
    projectID: string,
  ): Promise<ProjectMcpOption[]> {
    if (!mcpConnections) return [];
    try {
      const view = await mcpConnections.library.view(userID, projectID);
      return view.entries.flatMap((entry) => {
        const conn = entry.connection;
        if (!conn) return [];
        const rev = entry.revisions[0];
        return [
          {
            id: entry.id,
            name: rev?.content.name ?? entry.id,
            description: rev?.content.description ?? "",
            connected: conn.state === "ready",
            toolNames: conn.allowedTools ?? [],
          },
        ];
      });
    } catch {
      return [];
    }
  }

  async function buildAgentToolBindings(input: {
    projectID: string;
    userID: string;
    agent: AgentRow;
    connection: ResolvedModelConnection;
    defaultModelId: string;
    depth?: number;
  }): Promise<RuntimeToolBinding[]> {
    const bindings: RuntimeToolBinding[] = [];

    // 1. Project MCP tools selected on this agent
    if (mcpConnections && input.agent.mcpConnectionIds.length > 0) {
      const view = await mcpConnections.library
        .view(input.userID, input.projectID)
        .catch(() => null);
      if (view) {
        for (const connId of input.agent.mcpConnectionIds) {
          const entry = view.entries.find((e) => e.id === connId);
          const conn = entry?.connection;
          const rev =
            entry?.revisions.find((r) => r.id === conn?.revisionId) ?? entry?.revisions[0];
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
                  input.projectID,
                  input.userID,
                  tool.name,
                  args,
                  async () => {
                    await requireMember(input.userID, input.projectID);
                  },
                  AbortSignal.timeout(30_000),
                );
                return res.content;
              },
            });
          }
        }
      }
    }

    // 2. Sub-Agents (prevent recursion beyond depth 1)
    if ((input.depth ?? 0) < 1 && input.agent.subAgentIds.length > 0) {
      const subRows = await database.db
        .select()
        .from(projectAgent)
        .where(eq(projectAgent.projectId, input.projectID));
      for (const subId of input.agent.subAgentIds) {
        if (subId === input.agent.id) continue;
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
              modelId: sub.modelId || input.defaultModelId,
              temperature: sub.temperature,
              memoryEnabled: false,
              connection: input.connection,
              message: prompt,
              history: [],
            });
            return subResult.outputText;
          },
        });
      }
    }

    return bindings;
  }

  return {
    async snapshot(userID: string, projectID: string): Promise<ProjectAgentsStudioSnapshot> {
      const authority = await requireMember(userID, projectID);
      const [
        agentsRows,
        evalRows,
        runRows,
        hookRows,
        modelInfo,
        mcpOptions,
        repoInfo,
        configuredEnvKeys,
        awakeWorkspaceID,
      ] = await Promise.all([
        database.db
          .select()
          .from(projectAgent)
          .where(eq(projectAgent.projectId, projectID))
          .orderBy(desc(projectAgent.updatedAt)),
        database.db
          .select()
          .from(projectAgentEval)
          .where(eq(projectAgentEval.projectId, projectID))
          .orderBy(asc(projectAgentEval.createdAt)),
        database.db
          .select()
          .from(projectAgentRun)
          .where(eq(projectAgentRun.projectId, projectID))
          .orderBy(desc(projectAgentRun.createdAt))
          .limit(120),
        database.db
          .select({ id: monitoringHook.id })
          .from(monitoringHook)
          .where(and(eq(monitoringHook.projectId, projectID), eq(monitoringHook.enabled, true)))
          .limit(1),
        listAvailableModels(projectID, userID),
        loadProjectMcpOptions(userID, projectID),
        inspectProjectRepository(projectID, authority.develop ? userID : undefined),
        listConfiguredEnvKeys(projectID),
        findAwakeWorkspaceID(database, runtimeHub, projectID, userID),
      ]);

      return {
        projectId: projectID,
        defaultModelId: modelInfo.defaultModelId,
        availableModels: modelInfo.availableModels,
        canPublishToRepo: Boolean(forge && forgeOwner && (authority.develop || authority.manage)),
        hasMonitoringHook: hookRows.length > 0,
        workspaceAwake: Boolean(awakeWorkspaceID),
        agents: agentsRows.map(toAgentView),
        evals: evalRows.map(toEvalView),
        runs: runRows.map(toRunView),
        mcpConnections: mcpOptions,
        mastraRoots: repoInfo.mastraRoots,
        repoTargetFolders: repoInfo.repoTargetFolders,
        installedMastraPackages: repoInfo.installedMastraPackages,
        configuredEnvKeys,
        repoAgents: repoInfo.repoAgents,
        repoWorkflows: repoInfo.repoWorkflows,
        repoTools: repoInfo.repoTools,
        repoProcessors: repoInfo.repoProcessors,
        repoScorers: repoInfo.repoScorers,
      };
    },

    async createAgent(
      userID: string,
      projectID: string,
      raw: ProjectAgentCreate,
    ): Promise<ProjectAgentView> {
      await requireMember(userID, projectID);
      const input = projectAgentCreateInput.parse(raw);

      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const existingRows = await db
          .select({ slug: projectAgent.slug })
          .from(projectAgent)
          .where(eq(projectAgent.projectId, projectID));
        const existingSlugs = new Set(existingRows.map((r) => r.slug));
        const baseSlug = slugifyAgentName(input.slug || input.name);
        let slug = baseSlug;
        let suffix = 2;
        while (existingSlugs.has(slug)) {
          slug = `${baseSlug.slice(0, 52)}-${suffix}`;
          suffix += 1;
        }

        const now = new Date();
        const [created] = await db
          .insert(projectAgent)
          .values({
            id: crypto.randomUUID(),
            projectId: projectID,
            slug,
            name: input.name,
            description: input.description,
            instructions: input.instructions,
            modelId: input.modelId ?? null,
            temperature: input.temperature ?? null,
            memoryEnabled: input.memoryEnabled,
            mcpConnectionIds: input.mcpConnectionIds,
            subAgentIds: input.subAgentIds,
            skills: input.skills,
            knowledgeDocs: [],
            capabilities: normalizeProjectAgentCapabilities(input.capabilities),
            revisions: [
              {
                version: 1,
                savedAt: now.toISOString(),
                instructions: input.instructions,
                modelId: input.modelId ?? null,
              },
            ],
            createdBy: userID,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        if (!created) throw new CommandError("conflict", "Failed to create agent.");
        return toAgentView(created);
      });
    },

    async updateAgent(
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentUpdate,
    ): Promise<ProjectAgentView> {
      await requireMember(userID, projectID);
      const input = projectAgentUpdateInput.parse(raw);

      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [existing] = await db
          .select()
          .from(projectAgent)
          .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
        if (!existing) throw new CommandError("not-found", "Agent not found.");

        const existingRevisions = existing.revisions ?? [];
        const nextInstructions =
          input.instructions !== undefined ? input.instructions : existing.instructions;
        const nextModelId = input.modelId !== undefined ? input.modelId : existing.modelId;
        const promptChanged =
          nextInstructions !== existing.instructions || nextModelId !== existing.modelId;
        const shouldRecordRevision =
          input.recordRevision === true || (input.recordRevision !== false && promptChanged);
        const latestRev = existingRevisions.at(-1);
        const differsFromLatest =
          !latestRev ||
          latestRev.instructions !== nextInstructions ||
          latestRev.modelId !== nextModelId;
        const nextVersion =
          existingRevisions.reduce((max, rev) => Math.max(max, rev.version), 0) + 1;
        const nextRevisions =
          shouldRecordRevision && differsFromLatest
            ? [
                ...existingRevisions,
                {
                  version: nextVersion,
                  savedAt: new Date().toISOString(),
                  instructions: nextInstructions,
                  modelId: nextModelId,
                },
              ].slice(-20)
            : existingRevisions;

        const [updated] = await db
          .update(projectAgent)
          .set({
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(input.description !== undefined ? { description: input.description } : {}),
            ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
            ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
            ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
            ...(input.memoryEnabled !== undefined ? { memoryEnabled: input.memoryEnabled } : {}),
            ...(input.mcpConnectionIds !== undefined
              ? { mcpConnectionIds: input.mcpConnectionIds }
              : {}),
            ...(input.subAgentIds !== undefined ? { subAgentIds: input.subAgentIds } : {}),
            ...(input.skills !== undefined ? { skills: input.skills } : {}),
            ...(input.capabilities !== undefined
              ? { capabilities: normalizeProjectAgentCapabilities(input.capabilities) }
              : {}),
            revisions: nextRevisions,
            updatedAt: new Date(),
          })
          .where(eq(projectAgent.id, existing.id))
          .returning();
        if (!updated) throw new CommandError("conflict", "Failed to update agent.");
        return toAgentView(updated);
      });
    },

    async deleteAgent(userID: string, projectID: string, agentID: string) {
      await requireMember(userID, projectID);
      await database.db
        .delete(projectAgent)
        .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
      return { ok: true as const };
    },

    async uploadKnowledge(
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentKnowledgeUpload,
    ): Promise<ProjectAgentView> {
      await requireMember(userID, projectID);
      const input = projectAgentKnowledgeUploadInput.parse(raw);
      const mediaType = normalizeKnowledgeMediaType(input.fileName, input.mediaType);
      if (!SUPPORTED_KNOWLEDGE_MEDIA_TYPES.has(mediaType)) {
        throw new CommandError(
          "conflict",
          "Supported knowledge files: Markdown (.md), Text (.txt), PDF (.pdf), Word (.docx), CSV (.csv), JSON (.json).",
        );
      }

      const bytes = new Uint8Array(Buffer.from(input.base64, "base64"));
      if (bytes.byteLength === 0 || bytes.byteLength > 10 * 1024 * 1024) {
        throw new CommandError("conflict", "Knowledge files must be between 1 byte and 10 MB.");
      }

      let extractedText = "";
      if (mediaType === "application/json" || mediaType.startsWith("text/")) {
        try {
          extractedText = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
        } catch {
          throw new CommandError("conflict", "Text file must contain valid UTF-8.");
        }
      } else if (convertDocument) {
        const converted = await convertDocument(bytes, mediaType);
        extractedText = converted.text.trim();
      } else {
        throw new CommandError("conflict", "Document converter is unavailable for this file type.");
      }

      if (!extractedText) {
        throw new CommandError("conflict", "No readable text could be extracted from this file.");
      }

      const trimmedText =
        extractedText.length > PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES
          ? extractedText.slice(0, PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES)
          : extractedText;

      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [existing] = await db
          .select()
          .from(projectAgent)
          .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
        if (!existing) throw new CommandError("not-found", "Agent not found.");

        const currentDocs = existing.knowledgeDocs ?? [];
        if (currentDocs.length >= PROJECT_AGENT_MAX_KNOWLEDGE_DOCS) {
          throw new CommandError(
            "conflict",
            `At most ${PROJECT_AGENT_MAX_KNOWLEDGE_DOCS} knowledge files can be attached per agent.`,
          );
        }

        const nextDocs = [
          ...currentDocs,
          {
            id: crypto.randomUUID(),
            name: input.fileName,
            mediaType,
            content: trimmedText,
            bytes: Buffer.byteLength(trimmedText, "utf8"),
            addedAt: new Date().toISOString(),
          },
        ];

        const [updated] = await db
          .update(projectAgent)
          .set({ knowledgeDocs: nextDocs, updatedAt: new Date() })
          .where(eq(projectAgent.id, existing.id))
          .returning();
        if (!updated) throw new CommandError("conflict", "Failed to save knowledge document.");
        return toAgentView(updated);
      });
    },

    async deleteKnowledge(
      userID: string,
      projectID: string,
      agentID: string,
      docID: string,
    ): Promise<ProjectAgentView> {
      await requireMember(userID, projectID);
      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [existing] = await db
          .select()
          .from(projectAgent)
          .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
        if (!existing) throw new CommandError("not-found", "Agent not found.");
        const nextDocs = (existing.knowledgeDocs ?? []).filter((doc) => doc.id !== docID);
        const [updated] = await db
          .update(projectAgent)
          .set({ knowledgeDocs: nextDocs, updatedAt: new Date() })
          .where(eq(projectAgent.id, existing.id))
          .returning();
        if (!updated) throw new CommandError("conflict", "Failed to remove knowledge document.");
        return toAgentView(updated);
      });
    },

    async chat(
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentChatRequest,
      stream?: {
        signal?: AbortSignal | undefined;
        onDelta?: ((text: string) => void) | undefined;
        onStep?: ((step: import("#domain/project/agents").ProjectAgentRunStep) => void) | undefined;
      },
    ): Promise<{ run: ProjectAgentRunView }> {
      await requireMember(userID, projectID);
      const input = projectAgentChatRequestInput.parse(raw);

      const [agentRow] = await database.db
        .select()
        .from(projectAgent)
        .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
      if (!agentRow) throw new CommandError("not-found", "Agent not found.");

      const { modelId, connection } = await resolveProjectModel(
        projectID,
        userID,
        agentRow.modelId,
      );
      const tools = await buildAgentToolBindings({
        projectID,
        userID,
        agent: agentRow,
        connection,
        defaultModelId: modelId,
      });

      const startedAt = Date.now();
      try {
        const capabilities = normalizeProjectAgentCapabilities(agentRow.capabilities);
        let execution: Awaited<ReturnType<typeof executeProjectAgentChat>> | null = null;

        if (executeWorkspaceAgent) {
          const repoScan = await inspectProjectRepository(projectID, userID).catch(() => null);
          const repoMatch = repoScan?.repoAgents.find(
            (ra) => slugifyAgentName(ra.id || ra.name) === agentRow.slug,
          );
          if (repoMatch) {
            const wsRes = await executeWorkspaceAgent({
              userID,
              projectID,
              mastraRoot: repoMatch.mastraRoot,
              agentSlug: repoMatch.id || agentRow.slug,
              message: input.message,
              history: agentRow.memoryEnabled ? input.history : [],
              scorerIds: capabilities.scorers,
            });
            if (wsRes.executed) {
              for (const step of wsRes.steps) stream?.onStep?.(step);
              if (wsRes.outputText) stream?.onDelta?.(wsRes.outputText);
              execution = {
                outputText: wsRes.outputText,
                modelId: wsRes.modelId,
                durationMs: wsRes.durationMs,
                inputTokens: wsRes.inputTokens,
                outputTokens: wsRes.outputTokens,
                steps: wsRes.steps,
              };
            }
          }
        }

        if (!execution) {
          execution = await executeProjectAgentChat({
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
          });
        }

        const [savedRun] = await database.db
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
        const [savedRun] = await database.db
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
    },

    async createEval(
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentEvalCreate,
    ): Promise<ProjectAgentEvalView> {
      await requireMember(userID, projectID);
      const input = projectAgentEvalCreateInput.parse(raw);
      const [agentRow] = await database.db
        .select({ id: projectAgent.id })
        .from(projectAgent)
        .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
      if (!agentRow) throw new CommandError("not-found", "Agent not found.");

      const now = new Date();
      const [created] = await database.db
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
    },

    async deleteEval(userID: string, projectID: string, evalID: string) {
      await requireMember(userID, projectID);
      await database.db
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
      await requireMember(userID, projectID);
      const [agentRow] = await database.db
        .select()
        .from(projectAgent)
        .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
      if (!agentRow) throw new CommandError("not-found", "Agent not found.");

      const targets = await database.db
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

      const { modelId, connection } = await resolveProjectModel(
        projectID,
        userID,
        agentRow.modelId,
      );
      const tools = await buildAgentToolBindings({
        projectID,
        userID,
        agent: agentRow,
        connection,
        defaultModelId: modelId,
      });

      const updatedEvals: ProjectAgentEvalView[] = [];
      const createdRuns: ProjectAgentRunView[] = [];
      const evalCapabilities = normalizeProjectAgentCapabilities(agentRow.capabilities);
      const evalRepoMatch = executeWorkspaceAgent
        ? (await inspectProjectRepository(projectID, userID).catch(() => null))?.repoAgents.find(
            (ra) => slugifyAgentName(ra.id || ra.name) === agentRow.slug,
          )
        : undefined;

      for (const testCase of targets) {
        const startedAt = Date.now();
        try {
          let execution: Awaited<ReturnType<typeof executeProjectAgentChat>> | null = null;
          let repoScorerResults:
            | Array<{ id: string; score: number; reason?: string | undefined }>
            | undefined;

          if (executeWorkspaceAgent && evalRepoMatch) {
            const wsRes = await executeWorkspaceAgent({
              userID,
              projectID,
              mastraRoot: evalRepoMatch.mastraRoot,
              agentSlug: evalRepoMatch.id || agentRow.slug,
              message: testCase.prompt,
              history: [],
              scorerIds: evalCapabilities.scorers,
            });
            if (wsRes.executed) {
              execution = {
                outputText: wsRes.outputText,
                modelId: wsRes.modelId,
                durationMs: wsRes.durationMs,
                inputTokens: wsRes.inputTokens,
                outputTokens: wsRes.outputTokens,
                steps: wsRes.steps,
              };
              repoScorerResults = wsRes.scorerResults;
            }
          }

          if (!execution) {
            execution = await executeProjectAgentChat({
              agentId: agentRow.id,
              name: agentRow.name,
              instructions: agentRow.instructions,
              skills: agentRow.skills ?? [],
              knowledgeDocs: agentRow.knowledgeDocs ?? [],
              modelId,
              temperature: agentRow.temperature,
              memoryEnabled: false,
              connection,
              message: testCase.prompt,
              history: [],
              tools,
            });
          }

          const judgeVerdict = await gradeAgentEvalResponse({
            prompt: testCase.prompt,
            expected: testCase.expected,
            actualOutput: execution.outputText,
            modelId,
            connection,
          });
          const failedRepoScorer = repoScorerResults?.find((s) => s.score < 0.5);
          const avgRepoScore =
            repoScorerResults && repoScorerResults.length > 0
              ? repoScorerResults.reduce((acc, s) => acc + s.score, 0) / repoScorerResults.length
              : null;
          const verdict = {
            pass: judgeVerdict.pass && !failedRepoScorer,
            score:
              avgRepoScore !== null
                ? Number(((judgeVerdict.score + avgRepoScore) / 2).toFixed(2))
                : judgeVerdict.score,
            reason: failedRepoScorer
              ? `${judgeVerdict.reason} [Scorer ${failedRepoScorer.id}: ${failedRepoScorer.reason || `score ${failedRepoScorer.score}`}]`
              : repoScorerResults && repoScorerResults.length > 0
                ? `${judgeVerdict.reason} [${repoScorerResults.map((s) => `${s.id}: ${Math.round(s.score * 100)}%`).join(", ")}]`
                : judgeVerdict.reason,
          };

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
          if (updatedEval) updatedEvals.push(toEvalView(updatedEval));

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
          if (savedRun) createdRuns.push(toRunView(savedRun));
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
          if (updatedEval) updatedEvals.push(toEvalView(updatedEval));
        }
      }

      // Stamp aggregate eval pass rate onto the latest prompt revision for history comparison
      const allAgentEvals = await database.db
        .select({ lastStatus: projectAgentEval.lastStatus })
        .from(projectAgentEval)
        .where(eq(projectAgentEval.agentId, agentRow.id));
      const evaluated = allAgentEvals.filter((e) => e.lastStatus !== "pending");
      if (evaluated.length > 0) {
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

      return { evals: updatedEvals, runs: createdRuns };
    },

    async importRepoAgent(
      userID: string,
      projectID: string,
      repoAgentId: string,
    ): Promise<ProjectAgentView> {
      await requireMember(userID, projectID);
      return repoSync.importRepoAgent(userID, projectID, repoAgentId);
    },

    async generateEvals(
      userID: string,
      projectID: string,
      agentID: string,
    ): Promise<ProjectAgentEvalView[]> {
      await requireMember(userID, projectID);
      const [agentRow] = await database.db
        .select()
        .from(projectAgent)
        .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
      if (!agentRow) throw new CommandError("not-found", "Agent not found.");

      const existingEvals = await database.db
        .select({ name: projectAgentEval.name })
        .from(projectAgentEval)
        .where(eq(projectAgentEval.agentId, agentRow.id));

      const { modelId, connection } = await resolveProjectModel(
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
        const [created] = await database.db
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
    },

    async syncFromRepo(
      userID: string,
      projectID: string,
      agentID: string,
    ): Promise<ProjectAgentView> {
      await requireMember(userID, projectID);
      return repoSync.syncFromRepo(projectID, agentID);
    },

    async publishToRepo(
      userID: string,
      projectID: string,
      agentID: string,
      targetMastraRoot?: string | undefined,
    ): Promise<{ agent: ProjectAgentView; branch: string; prUrl: string; filesWritten: string[] }> {
      const authority = await requireMember(userID, projectID);
      if (!authority.develop && !authority.manage) {
        throw new CommandError(
          "forbidden",
          "Developer or Project Manager permission is required to publish an agent to the repository.",
        );
      }
      return repoSync.publishToRepo(userID, projectID, agentID, targetMastraRoot);
    },

    async evalSummary(userID: string, projectID: string): Promise<ProjectAgentEvalSummary> {
      await requireMember(userID, projectID);
      const rows = await database.db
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

    async comparePrompt(
      userID: string,
      projectID: string,
      agentID: string,
      message: string,
    ): Promise<{
      published: { outputText: string; durationMs: number; tokens: number | null; modelId: string };
      draft: { outputText: string; durationMs: number; tokens: number | null; modelId: string };
    }> {
      await requireMember(userID, projectID);
      const trimmed = message.trim();
      if (!trimmed) throw new CommandError("invalid", "Message is required.");

      const [agentRow] = await database.db
        .select()
        .from(projectAgent)
        .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)))
        .limit(1);
      if (!agentRow) throw new CommandError("not-found", "Project agent not found.");

      const repoScan = await inspectProjectRepository(projectID);
      const repoMatch = repoScan.repoAgents.find(
        (ra) => slugifyAgentName(ra.id || ra.name) === agentRow.slug,
      );
      if (!repoMatch) {
        throw new CommandError(
          "not-found",
          "No published version of this agent exists on main yet.",
        );
      }

      const resolved = await resolveProjectModel(projectID, userID, agentRow.modelId);
      const tools = await buildAgentToolBindings({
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
    },

    async runWorkflow(
      userID: string,
      projectID: string,
      rawInput: ProjectAgentWorkflowRunInput,
    ): Promise<ProjectAgentWorkflowRunResult> {
      await requireMember(userID, projectID);
      const repoScan = await inspectProjectRepository(projectID);
      const workflow = repoScan.repoWorkflows.find((w) => w.id === rawInput.workflowId);
      if (!workflow) {
        throw new CommandError(
          "not-found",
          `Workflow "${rawInput.workflowId}" not found in repository.`,
        );
      }
      return executeProjectWorkflowRun({
        database,
        userID,
        projectID,
        workflow,
        rawInput,
        resolveModel: resolveProjectModel,
        executeWorkspaceStep,
      });
    },
  };
}
