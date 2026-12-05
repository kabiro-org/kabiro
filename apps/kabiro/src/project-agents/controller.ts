import { and, asc, desc, eq } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  monitoringHook,
  project,
  projectAgent,
  projectAgentEval,
  projectAgentRun,
} from "#db/schema";
import {
  discoverRepoTargetFolders,
  evaluateWorkflowBranchLabel,
  generateMastraAgentFiles,
  isMastraCandidatePath,
  PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES,
  PROJECT_AGENT_MAX_KNOWLEDGE_DOCS,
  type ProjectAgentChatRequest,
  type ProjectAgentCreate,
  type ProjectAgentEvalCreate,
  type ProjectAgentEvalSummary,
  type ProjectAgentEvalView,
  type ProjectAgentKnowledgeUpload,
  type ProjectAgentRunStep,
  type ProjectAgentRunView,
  type ProjectAgentsStudioSnapshot,
  type ProjectAgentUpdate,
  type ProjectAgentView,
  type ProjectAgentWorkflowRunInput,
  type ProjectAgentWorkflowRunResult,
  type ProjectAgentWorkflowStepState,
  type ProjectMcpOption,
  parseMastraRepoFiles,
  projectAgentChatRequestInput,
  projectAgentCreateInput,
  projectAgentEvalCreateInput,
  projectAgentKnowledgeUploadInput,
  projectAgentPublishBranch,
  projectAgentUpdateInput,
  projectAgentWorkflowRunInput,
  slugifyAgentName,
} from "#domain/project/agents";
import type { createForgejoClient } from "#forge/forge";
import { projectAccessIn } from "../access/authority";
import { CommandError } from "../command-error";
import type { createMCPConnections } from "../mcp/api";
import type { createModelConnections, createModelSettingsController } from "../models/api";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import {
  executeProjectAgentChat,
  generateAgentEvalsWithModel,
  gradeAgentEvalResponse,
  type RuntimeToolBinding,
} from "./runtime";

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
  } = dependencies;

  function repositoryNameFromURL(rawUrl: string): string | null {
    const match = /\/([\w.-]+?)(?:\.git)?$/i.exec(rawUrl.trim());
    return match?.[1] ?? null;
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

  async function inspectProjectRepository(projectID: string) {
    const empty = {
      mastraRoots: [] as string[],
      repoTargetFolders: [] as string[],
      repoAgents: [] as ReturnType<typeof parseMastraRepoFiles>["repoAgents"],
      repoWorkflows: [] as ReturnType<typeof parseMastraRepoFiles>["repoWorkflows"],
      repoTools: [] as ReturnType<typeof parseMastraRepoFiles>["repoTools"],
    };
    if (!forge || !forgeOwner) return empty;
    const [proj] = await database.db
      .select({ repositoryUrl: project.repositoryUrl })
      .from(project)
      .where(eq(project.id, projectID));
    const repoName = proj?.repositoryUrl ? repositoryNameFromURL(proj.repositoryUrl) : null;
    if (!repoName) return empty;

    try {
      const repository = { owner: forgeOwner, name: repoName };
      const defaultBranch = await forge.getDefaultBranch(repository);
      const entries = await forge.listFiles(repository, defaultBranch.headSha);
      const repoTargetFolders = discoverRepoTargetFolders(entries.map((entry) => entry.path));
      const candidateFiles = entries
        .filter((entry) => isMastraCandidatePath(entry.path) && entry.size <= 128_000)
        .slice(0, 100);
      if (candidateFiles.length === 0) {
        return { ...empty, repoTargetFolders };
      }
      const loaded = await Promise.all(
        candidateFiles.map(async (entry) => ({
          path: entry.path,
          content:
            (await forge.getOptionalFile(repository, entry.path, defaultBranch.headSha)) ?? "",
        })),
      );
      const parsed = parseMastraRepoFiles(loaded.filter((f) => f.content.length > 0));
      return { ...parsed, repoTargetFolders };
    } catch {
      /* Repository may be initializing or unreachable; never block Studio. */
      return empty;
    }
  }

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
      const [agentsRows, evalRows, runRows, hookRows, modelInfo, mcpOptions, repoInfo] =
        await Promise.all([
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
          inspectProjectRepository(projectID),
        ]);

      return {
        projectId: projectID,
        defaultModelId: modelInfo.defaultModelId,
        availableModels: modelInfo.availableModels,
        canPublishToRepo: Boolean(forge && forgeOwner && (authority.develop || authority.manage)),
        hasMonitoringHook: hookRows.length > 0,
        agents: agentsRows.map(toAgentView),
        evals: evalRows.map(toEvalView),
        runs: runRows.map(toRunView),
        mcpConnections: mcpOptions,
        mastraRoots: repoInfo.mastraRoots,
        repoTargetFolders: repoInfo.repoTargetFolders,
        repoAgents: repoInfo.repoAgents,
        repoWorkflows: repoInfo.repoWorkflows,
        repoTools: repoInfo.repoTools,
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
        const execution = await executeProjectAgentChat({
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

      for (const testCase of targets) {
        const startedAt = Date.now();
        try {
          const execution = await executeProjectAgentChat({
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

          const verdict = await gradeAgentEvalResponse({
            prompt: testCase.prompt,
            expected: testCase.expected,
            actualOutput: execution.outputText,
            modelId,
            connection,
          });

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
      const repoInfo = await inspectProjectRepository(projectID);
      const target = repoInfo.repoAgents.find(
        (candidate) => candidate.id === repoAgentId || candidate.name === repoAgentId,
      );
      if (!target) throw new CommandError("not-found", "Repository agent not found.");

      const existingRows = await database.db
        .select()
        .from(projectAgent)
        .where(eq(projectAgent.projectId, projectID));
      const existing = existingRows.find(
        (row) => row.slug === slugifyAgentName(target.id) || row.name === target.name,
      );
      if (existing) return toAgentView(existing);

      const now = new Date();
      const baseSlug = slugifyAgentName(target.id || target.name);
      const existingSlugs = new Set(existingRows.map((r) => r.slug));
      let slug = baseSlug;
      let suffix = 2;
      while (existingSlugs.has(slug)) {
        slug = `${baseSlug.slice(0, 52)}-${suffix}`;
        suffix += 1;
      }

      const rawModel = target.model?.includes("/")
        ? target.model.split("/").slice(1).join("/")
        : target.model;

      const created = await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [inserted] = await db
          .insert(projectAgent)
          .values({
            id: crypto.randomUUID(),
            projectId: projectID,
            slug,
            name: target.name,
            description: target.description || `Imported from ${target.path}`,
            instructions: target.instructions || target.instructionsPreview,
            modelId: rawModel ?? null,
            temperature: null,
            memoryEnabled: true,
            mcpConnectionIds: [],
            subAgentIds: [],
            skills: target.skills.map((s) => ({ ...s, id: crypto.randomUUID() })),
            knowledgeDocs: target.knowledgeDocs.map((d) => ({
              ...d,
              id: crypto.randomUUID(),
              addedAt: now.toISOString(),
            })),
            revisions: [
              {
                version: 1,
                savedAt: now.toISOString(),
                instructions: target.instructions || target.instructionsPreview,
                modelId: rawModel ?? null,
              },
            ],
            createdBy: userID,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        if (!inserted) throw new CommandError("conflict", "Failed to import repository agent.");

        for (const evalDef of target.evals) {
          await db.insert(projectAgentEval).values({
            id: crypto.randomUUID(),
            projectId: projectID,
            agentId: inserted.id,
            name: evalDef.name,
            prompt: evalDef.prompt,
            expected: evalDef.expected,
            lastStatus: "pending",
            createdBy: userID,
            createdAt: now,
            updatedAt: now,
          });
        }
        return inserted;
      });

      return toAgentView(created);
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
      const [existing] = await database.db
        .select()
        .from(projectAgent)
        .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
      if (!existing) throw new CommandError("not-found", "Agent not found.");

      const repoInfo = await inspectProjectRepository(projectID);
      const match = repoInfo.repoAgents.find(
        (candidate) =>
          slugifyAgentName(candidate.id) === existing.slug || candidate.name === existing.name,
      );
      if (!match) {
        throw new CommandError(
          "not-found",
          "Matching repository agent not found on default branch.",
        );
      }

      const now = new Date();
      const rawModel = match.model?.includes("/")
        ? match.model.split("/").slice(1).join("/")
        : match.model;
      const nextInstructions = match.instructions || match.instructionsPreview;
      const existingRevisions = existing.revisions ?? [];
      const nextVersion = existingRevisions.reduce((max, rev) => Math.max(max, rev.version), 0) + 1;
      const nextRevisions = [
        ...existingRevisions,
        {
          version: nextVersion,
          savedAt: now.toISOString(),
          instructions: nextInstructions,
          modelId: rawModel ?? existing.modelId,
        },
      ].slice(-20);

      const [updated] = await database.db
        .update(projectAgent)
        .set({
          name: match.name || existing.name,
          description: match.description || existing.description,
          instructions: nextInstructions,
          modelId: rawModel ?? existing.modelId,
          skills: match.skills.map((s) => ({ ...s, id: crypto.randomUUID() })),
          knowledgeDocs: match.knowledgeDocs.map((d) => ({
            ...d,
            id: crypto.randomUUID(),
            addedAt: now.toISOString(),
          })),
          revisions: nextRevisions,
          updatedAt: now,
        })
        .where(eq(projectAgent.id, existing.id))
        .returning();
      if (!updated) throw new CommandError("conflict", "Failed to sync agent from repository.");
      return toAgentView(updated);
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
      if (!forge || !forgeOwner) {
        throw new CommandError("conflict", "Git repository integration is unavailable.");
      }

      const [proj] = await database.db
        .select({ repositoryUrl: project.repositoryUrl })
        .from(project)
        .where(eq(project.id, projectID));
      const repoName = proj?.repositoryUrl ? repositoryNameFromURL(proj.repositoryUrl) : null;
      if (!repoName) {
        throw new CommandError("conflict", "Project repository is not initialized yet.");
      }

      const [agentRow] = await database.db
        .select()
        .from(projectAgent)
        .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)));
      if (!agentRow) throw new CommandError("not-found", "Agent not found.");

      const evalRows = await database.db
        .select()
        .from(projectAgentEval)
        .where(eq(projectAgentEval.agentId, agentRow.id))
        .orderBy(asc(projectAgentEval.createdAt));

      const repoInfo = await inspectProjectRepository(projectID);
      const matchingRepoAgent = repoInfo.repoAgents.find(
        (candidate) =>
          slugifyAgentName(candidate.id) === agentRow.slug || candidate.name === agentRow.name,
      );
      const resolvedMastraRoot =
        targetMastraRoot?.trim() ||
        matchingRepoAgent?.mastraRoot ||
        repoInfo.mastraRoots[0] ||
        "src/mastra";

      const { defaultModelId } = await listAvailableModels(projectID, userID);
      const files = generateMastraAgentFiles({
        mastraRoot: resolvedMastraRoot,
        slug: agentRow.slug,
        name: agentRow.name,
        description: agentRow.description,
        instructions: agentRow.instructions,
        modelId: agentRow.modelId,
        defaultModelId,
        temperature: agentRow.temperature,
        memoryEnabled: agentRow.memoryEnabled,
        skills: agentRow.skills ?? [],
        knowledgeDocs: agentRow.knowledgeDocs ?? [],
        evals: evalRows.map((e) => ({ name: e.name, prompt: e.prompt, expected: e.expected })),
      });

      const repository = { owner: forgeOwner, name: repoName };
      const defaultBranch = await forge.getDefaultBranch(repository);
      const branchName = projectAgentPublishBranch(agentRow.slug);
      const existingBranch = await forge.getBranch(repository, branchName);
      if (!existingBranch) {
        await forge.ensureBranch(repository, branchName, defaultBranch.headSha);
      }

      const commit = await forge.upsertFiles({
        repository,
        branch: branchName,
        message: `Add/update project agent: ${agentRow.name}`,
        files,
      });

      const pr = await forge.ensurePullRequest({
        repository,
        baseBranch: defaultBranch.name,
        headBranch: branchName,
        expectedHeadSha: commit.commitSha,
        title: `Agent: ${agentRow.name}`,
        body: [
          `Published from Kabiro Agents Studio for **${agentRow.name}** (\`${agentRow.slug}\`).`,
          "",
          "Files:",
          ...files.map((f) => `- \`${f.path}\``),
        ].join("\n"),
      });

      const now = new Date();
      const existingRevisions = agentRow.revisions ?? [];
      const latestRev = existingRevisions.at(-1);
      const nextVersion = existingRevisions.reduce((max, rev) => Math.max(max, rev.version), 0) + 1;
      const nextRevisions =
        !latestRev ||
        latestRev.instructions !== agentRow.instructions ||
        latestRev.modelId !== agentRow.modelId
          ? [
              ...existingRevisions,
              {
                version: nextVersion,
                savedAt: now.toISOString(),
                instructions: agentRow.instructions,
                modelId: agentRow.modelId,
              },
            ].slice(-20)
          : existingRevisions;

      const [updated] = await database.db
        .update(projectAgent)
        .set({
          publishedBranch: branchName,
          publishedPrUrl: pr.url,
          publishedAt: now,
          revisions: nextRevisions,
          updatedAt: now,
        })
        .where(eq(projectAgent.id, agentRow.id))
        .returning();
      if (!updated) throw new CommandError("conflict", "Failed to record published agent state.");

      return {
        agent: toAgentView(updated),
        branch: branchName,
        prUrl: pr.url,
        filesWritten: files.map((f) => f.path),
      };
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

    async runWorkflow(
      userID: string,
      projectID: string,
      rawInput: ProjectAgentWorkflowRunInput,
    ): Promise<ProjectAgentWorkflowRunResult> {
      await requireMember(userID, projectID);
      const input = projectAgentWorkflowRunInput.parse(rawInput);
      const startedAt = Date.now();
      const repoScan = await inspectProjectRepository(projectID);
      const workflow = repoScan.repoWorkflows.find((w) => w.id === input.workflowId);
      if (!workflow) {
        throw new CommandError(
          "not-found",
          `Workflow "${input.workflowId}" not found in repository.`,
        );
      }

      let payload: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(input.inputJson || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        throw new CommandError("invalid", "Workflow test input must be valid JSON.");
      }

      const dbAgents = await database.db
        .select()
        .from(projectAgent)
        .where(eq(projectAgent.projectId, projectID));
      const agentBySlug = new Map(dbAgents.map((a) => [a.slug, a]));

      const nodeById = new Map(workflow.nodes.map((n) => [n.id, n]));
      const stepMap = new Map<string, ProjectAgentWorkflowStepState>();
      for (const prev of input.priorSteps ?? []) {
        stepMap.set(prev.nodeId, prev);
      }

      const skippedIds = new Set<string>(
        [...stepMap.values()].filter((s) => s.status === "skipped").map((s) => s.nodeId),
      );
      const startNode = workflow.nodes.find((n) => n.kind === "start") ?? workflow.nodes[0];
      const queue: string[] = startNode ? [startNode.id] : [];
      const visited = new Set<string>();
      let suspendedNodeId: string | null = null;
      let finalStatus: "ok" | "suspended" | "error" = "ok";
      let finalOutput = "";

      while (queue.length > 0) {
        const nodeId = queue.shift();
        if (!nodeId || visited.has(nodeId) || skippedIds.has(nodeId)) continue;
        visited.add(nodeId);
        const node = nodeById.get(nodeId);
        if (!node) continue;

        const existing = stepMap.get(node.id);
        const isResumingHere = input.resumeNodeId === node.id;

        if (existing && existing.status === "ok" && !isResumingHere) {
          for (const nextId of node.nextIds) {
            if (!skippedIds.has(nextId)) queue.push(nextId);
          }
          continue;
        }

        const stepStart = Date.now();
        if (node.kind === "start") {
          stepMap.set(node.id, {
            nodeId: node.id,
            label: node.label,
            kind: node.kind,
            status: "ok",
            durationMs: 4,
            outputPreview: JSON.stringify(payload).slice(0, 220),
          });
        } else if (node.kind === "branch") {
          let chosenId: string | undefined;
          for (const nextId of node.nextIds) {
            const label = node.edgeLabels?.[nextId];
            if (evaluateWorkflowBranchLabel(label, payload) === true) {
              chosenId = nextId;
              break;
            }
          }
          if (!chosenId) {
            chosenId =
              node.nextIds.find(
                (id) => evaluateWorkflowBranchLabel(node.edgeLabels?.[id], payload) === null,
              ) ?? node.nextIds[0];
          }
          const chosenLabel = chosenId ? (node.edgeLabels?.[chosenId] ?? chosenId) : "none";
          for (const nextId of node.nextIds) {
            if (nextId !== chosenId) {
              skippedIds.add(nextId);
              const skippedNode = nodeById.get(nextId);
              if (skippedNode) {
                stepMap.set(nextId, {
                  nodeId: skippedNode.id,
                  label: skippedNode.label,
                  kind: skippedNode.kind,
                  status: "skipped",
                  outputPreview: "Branch not taken",
                });
              }
            }
          }
          stepMap.set(node.id, {
            nodeId: node.id,
            label: node.label,
            kind: node.kind,
            status: "ok",
            durationMs: Math.max(8, Date.now() - stepStart),
            outputPreview: `Routed → ${chosenLabel}`,
          });
          if (chosenId) queue.push(chosenId);
          continue;
        } else if (node.kind === "suspend") {
          if (!isResumingHere) {
            suspendedNodeId = node.id;
            finalStatus = "suspended";
            stepMap.set(node.id, {
              nodeId: node.id,
              label: node.label,
              kind: node.kind,
              status: "suspended",
              durationMs: Math.max(12, Date.now() - stepStart),
              suspendReason: node.description || "Waiting for human approval",
              outputPreview: "Paused at suspend() gate",
            });
            break;
          }
          if (input.resumeDecision === "reject") {
            finalStatus = "error";
            finalOutput = input.resumeNote
              ? `Rejected at ${node.label}: ${input.resumeNote}`
              : `Rejected at ${node.label}`;
            stepMap.set(node.id, {
              nodeId: node.id,
              label: node.label,
              kind: node.kind,
              status: "error",
              durationMs: Math.max(10, Date.now() - stepStart),
              outputPreview: finalOutput,
            });
            break;
          }
          stepMap.set(node.id, {
            nodeId: node.id,
            label: node.label,
            kind: node.kind,
            status: "ok",
            durationMs: Math.max(10, Date.now() - stepStart),
            outputPreview: input.resumeNote
              ? `Approved: ${input.resumeNote}`
              : "Approved by reviewer",
          });
        } else if (node.kind === "agent") {
          const refSlug = slugifyAgentName(node.referencedAgentId ?? node.label);
          const matchedAgent = agentBySlug.get(refSlug);
          let outputPreview = `Grounded response from ${node.referencedAgentId ?? node.label}`;
          if (matchedAgent) {
            try {
              const resolved = await resolveProjectModel(projectID, userID, matchedAgent.modelId);
              const result = await executeProjectAgentChat({
                agentId: matchedAgent.id,
                name: matchedAgent.name,
                instructions: matchedAgent.instructions,
                skills: matchedAgent.skills ?? [],
                knowledgeDocs: matchedAgent.knowledgeDocs ?? [],
                modelId: resolved.modelId,
                temperature: matchedAgent.temperature ?? null,
                memoryEnabled: false,
                connection: resolved.connection,
                message: `Workflow "${workflow.name}" step "${node.label}" input:\n${JSON.stringify(payload, null, 2)}`,
                history: [],
              });
              outputPreview = result.outputText.slice(0, 420);
            } catch {
              outputPreview = `Simulated ${matchedAgent.name} reply (configure a project model for live inference)`;
            }
          }
          finalOutput = outputPreview;
          stepMap.set(node.id, {
            nodeId: node.id,
            label: node.label,
            kind: node.kind,
            status: "ok",
            durationMs: Math.max(18, Date.now() - stepStart),
            outputPreview,
          });
        } else if (node.kind === "end") {
          const summary = finalOutput || `Completed "${workflow.name}" cleanly.`;
          finalOutput = summary;
          stepMap.set(node.id, {
            nodeId: node.id,
            label: node.label,
            kind: node.kind,
            status: "ok",
            durationMs: 6,
            outputPreview: summary.slice(0, 260),
          });
        } else {
          stepMap.set(node.id, {
            nodeId: node.id,
            label: node.label,
            kind: node.kind,
            status: "ok",
            durationMs: Math.max(14, Date.now() - stepStart),
            outputPreview: node.description || `Completed ${node.label}`,
          });
        }

        for (const nextId of node.nextIds) {
          if (!skippedIds.has(nextId)) queue.push(nextId);
        }
      }

      const orderedSteps: ProjectAgentWorkflowStepState[] = workflow.nodes.map(
        (n) =>
          stepMap.get(n.id) ?? {
            nodeId: n.id,
            label: n.label,
            kind: n.kind,
            status: skippedIds.has(n.id) ? "skipped" : "pending",
          },
      );

      const durationMs = Math.max(1, Date.now() - startedAt);
      const runId = crypto.randomUUID();

      // Persist completed or rejected workflow runs in Tests & Traces
      if (finalStatus !== "suspended") {
        const traceSteps: ProjectAgentRunStep[] = orderedSteps
          .filter((s) => s.status === "ok" || s.status === "error")
          .map((s) => ({
            id: crypto.randomUUID(),
            kind: "workflow-step" as const,
            name: s.label,
            status: s.status === "error" ? ("error" as const) : ("ok" as const),
            durationMs: s.durationMs ?? 10,
            outputPreview: s.outputPreview,
          }));
        await database.db.insert(projectAgentRun).values({
          id: runId,
          projectId: projectID,
          agentId: null,
          threadId: workflow.id,
          source: "studio",
          kind: "workflow",
          entityName: workflow.name,
          status: finalStatus === "error" ? "error" : "ok",
          inputText: input.inputJson.slice(0, 2000),
          outputText: (finalOutput || `Workflow ${workflow.name} finished.`).slice(0, 4000),
          errorMessage: finalStatus === "error" ? finalOutput.slice(0, 1000) : null,
          durationMs,
          steps: traceSteps,
          createdBy: userID,
        });
      }

      return {
        runId,
        workflowId: workflow.id,
        status: finalStatus,
        suspendedNodeId,
        steps: orderedSteps,
        outputText:
          finalOutput ||
          (finalStatus === "suspended"
            ? "Paused for human approval."
            : `Workflow ${workflow.name} completed.`),
        durationMs,
      };
    },
  };
}
