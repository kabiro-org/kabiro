import { and, asc, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import {
  monitoringHook,
  project,
  projectAgent,
  projectAgentEval,
  projectAgentRun,
} from "#db/schema";
import {
  normalizeProjectAgentCapabilities,
  PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES,
  PROJECT_AGENT_MAX_KNOWLEDGE_DOCS,
  type ProjectAgentCreate,
  type ProjectAgentKnowledgeUpload,
  type ProjectAgentsStudioSnapshot,
  type ProjectAgentUpdate,
  type ProjectAgentView,
  projectAgentCreateInput,
  projectAgentKnowledgeUploadInput,
  projectAgentUpdateInput,
  slugifyAgentName,
} from "#domain/project-agents";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { isModernCatalogueModel, providerCatalogue } from "../models/native";
import {
  createWorkspaceAgentExecutor,
  createWorkspaceVoiceSynthesizer,
  findAwakeWorkspaceID,
} from "./agent-workspace-exec";
import {
  createEvalOperations,
  createRunOperations,
  createToolBindingsLoader,
  requireDeveloperOrManagerAuthority,
} from "./controller-runs";
import {
  type AgentRow,
  appendAgentRevision,
  hydrateAgentRow,
  hydrateRunRow,
  normalizeKnowledgeMediaType,
  type ProjectAgentsContext,
  type ProjectAgentsControllerDependencies,
  requireProjectAgent,
  SUPPORTED_KNOWLEDGE_MEDIA_TYPES,
  storeAgentKnowledgeDocs,
  storeAgentRevisions,
  storeAgentSkills,
  toAgentView,
  toEvalView,
  toRunView,
  uniqueAgentSlug,
} from "./controller-views";
import { createProjectAgentRepoSync, type RepoInspectionResult } from "./repo-sync";

export type { ProjectAgentsControllerDependencies } from "./controller-views";

const snapshotOptionsSchema = z
  .object({
    includeRepo: z.boolean().optional(),
    includeRuns: z.boolean().optional(),
  })
  .optional();

type ProjectAgentsSnapshotOptions = {
  includeRepo?: boolean | undefined;
  includeRuns?: boolean | undefined;
};

function emptyRepoInfo(): RepoInspectionResult {
  return {
    mastraRoots: [],
    repoTargetFolders: [],
    installedMastraPackages: [],
    repoAgents: [],
    repoWorkflows: [],
    repoTools: [],
    repoProcessors: [],
    repoScorers: [],
  };
}

function computeNextRevisions(
  existing: AgentRow,
  input: ReturnType<typeof projectAgentUpdateInput.parse>,
) {
  const nextInstructions = input.instructions ?? existing.instructions;
  const nextModelId = input.modelId !== undefined ? input.modelId : existing.modelId;
  const promptChanged =
    nextInstructions !== existing.instructions || nextModelId !== existing.modelId;
  return input.recordRevision === true || (input.recordRevision !== false && promptChanged)
    ? appendAgentRevision(existing.revisions ?? [], nextInstructions, nextModelId)
    : (existing.revisions ?? []);
}

async function extractKnowledgeText(
  bytes: Uint8Array,
  mediaType: string,
  convertDocument: ProjectAgentsContext["convertDocument"],
): Promise<string> {
  if (mediaType === "application/json" || mediaType.startsWith("text/")) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
    } catch {
      throw new CommandError("conflict", "Text file must contain valid UTF-8.");
    }
  }
  if (convertDocument) return (await convertDocument(bytes, mediaType)).text.trim();
  throw new CommandError("conflict", "Document converter is unavailable for this file type.");
}

async function listConfiguredEnvKeys(
  database: ProjectAgentsControllerDependencies["database"],
  projectID: string,
): Promise<string[]> {
  const [row] = await database.db
    .select({ environments: project.environments })
    .from(project)
    .where(eq(project.id, projectID))
    .limit(1);
  const keys = new Set<string>();
  for (const entry of Object.values(row?.environments ?? {})) {
    const manifest = entry?.manifest as { variables?: Array<{ name?: unknown }> } | null;
    for (const variable of manifest?.variables ?? []) {
      if (typeof variable?.name === "string" && variable.name.trim()) {
        keys.add(variable.name.trim());
      }
    }
  }
  return [...keys].sort();
}

function modelMatchesProvider(modelId: string, provider: string): boolean {
  const lower = modelId.trim().toLowerCase();
  if (lower.includes("/")) return lower.startsWith(`${provider}/`);
  if (lower.startsWith("gemini-")) return provider === "google";
  if (lower.startsWith("claude-")) return provider === "anthropic";
  if (lower.startsWith("deepseek-")) return provider === "deepseek";
  if (/^(gpt-|o1|o3|o4)/.test(lower)) return provider === "openai";
  return true;
}

function resolveCompatibleModelId(
  preferredModelId: string | null | undefined,
  provider: string,
  fallbackModelId: string | null | undefined,
): string | null {
  const normalize = (id: string) => {
    const trimmed = id.trim();
    const prefix = `${provider}/`;
    return trimmed.toLowerCase().startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
  };
  const preferred = preferredModelId?.trim() || null;
  if (preferred && modelMatchesProvider(preferred, provider)) {
    return normalize(preferred);
  }
  const fallback = fallbackModelId?.trim() || null;
  if (fallback && modelMatchesProvider(fallback, provider)) {
    return normalize(fallback);
  }
  return null;
}

async function resolveProjectModelImpl(
  deps: ProjectAgentsControllerDependencies,
  projectID: string,
  userID: string,
  preferredModelId?: string | null,
): Promise<{ modelId: string; connection: ResolvedModelConnection }> {
  const { database, modelSettings, modelConnections, fallbackModelConnection } = deps;
  const resolved = await database.client.begin(async (sql) => {
    const defaultModel = modelSettings
      ? await modelSettings.resolve("planning", sql, { projectID, userID }).catch(() => null)
      : null;
    const reference = modelConnections
      ? await modelConnections.reference("planning", sql).catch(() => null)
      : null;
    return {
      defaultModel,
      preferredModel: preferredModelId?.trim() || null,
      connectionID: reference?.connectionID ?? null,
      connectionVersion: reference?.version ?? null,
    };
  });

  const connection =
    modelConnections && resolved.connectionID && resolved.connectionVersion
      ? await modelConnections.resolve(resolved.connectionID, resolved.connectionVersion)
      : fallbackModelConnection?.();

  const provider = connection?.provider ?? "openai";
  const modelId = resolveCompatibleModelId(
    resolved.preferredModel,
    provider,
    resolved.defaultModel,
  );

  if (!connection || !modelId) {
    throw new CommandError(
      "conflict",
      "No compatible AI model is configured for this provider. Configure a model in Settings → Models first.",
    );
  }

  return { modelId, connection };
}

async function listAvailableModelsImpl(
  { modelSettings }: ProjectAgentsControllerDependencies,
  projectID: string,
  userID: string,
) {
  const [inherited, catalogue] = await Promise.all([
    modelSettings?.getInherited(projectID, userID).catch(() => null) ?? Promise.resolve(null),
    providerCatalogue().catch(() => []),
  ]);
  const effectivePlanning = inherited?.effective.planning;
  const defaultModelId = effectivePlanning?.available ? effectivePlanning.modelId : null;
  const settings = inherited?.system ?? null;
  const pinned = [defaultModelId, settings?.planningModelId, settings?.buildModelId].filter(
    (m): m is string => Boolean(m),
  );
  const installedModels = (settings?.models ?? []).filter(
    (m) =>
      Boolean(m) &&
      isModernCatalogueModel(m) &&
      !(pinned.length > 0 && /^kabiro-(?:planning|coding)-model$/.test(m)),
  );
  const multiProviderModels = catalogue.flatMap((entry) => entry.models);
  const available = [...new Set([...pinned, ...installedModels, ...multiProviderModels])];
  return { defaultModelId, availableModels: available.slice(0, 140) };
}

async function buildSnapshotImpl(
  deps: ProjectAgentsControllerDependencies,
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
  rawOptions?: ProjectAgentsSnapshotOptions,
): Promise<ProjectAgentsStudioSnapshot> {
  const options = snapshotOptionsSchema.parse(rawOptions);
  const includeRepo = options?.includeRepo ?? true;
  const includeRuns = options?.includeRuns ?? true;
  const { database, forge, forgeOwner, runtimeHub } = deps;
  const authority = await ctx.requireMember(userID, projectID);
  const [
    hydratedAgents,
    evalRows,
    hydratedRuns,
    hookRows,
    modelInfo,
    repoInfo,
    configuredEnvKeys,
    awakeWorkspaceID,
  ] = await Promise.all([
    database.db
      .select()
      .from(projectAgent)
      .where(eq(projectAgent.projectId, projectID))
      .orderBy(desc(projectAgent.updatedAt))
      .then((rows) => Promise.all(rows.map(hydrateAgentRow))),
    database.db
      .select()
      .from(projectAgentEval)
      .where(eq(projectAgentEval.projectId, projectID))
      .orderBy(asc(projectAgentEval.createdAt)),
    includeRuns
      ? database.db
          .select()
          .from(projectAgentRun)
          .where(eq(projectAgentRun.projectId, projectID))
          .orderBy(desc(projectAgentRun.createdAt))
          .limit(120)
          .then((rows) => Promise.all(rows.map(hydrateRunRow)))
      : Promise.resolve([]),
    database.db
      .select({ id: monitoringHook.id })
      .from(monitoringHook)
      .where(and(eq(monitoringHook.projectId, projectID), eq(monitoringHook.enabled, true)))
      .limit(1),
    listAvailableModelsImpl(deps, projectID, userID),
    includeRepo
      ? ctx.inspectProjectRepository(projectID, authority.develop ? userID : undefined)
      : Promise.resolve(emptyRepoInfo()),
    listConfiguredEnvKeys(database, projectID),
    findAwakeWorkspaceID(database, runtimeHub, projectID, userID),
  ]);

  return {
    projectId: projectID,
    defaultModelId: modelInfo.defaultModelId,
    availableModels: modelInfo.availableModels,
    canPublishToRepo: Boolean(forge && forgeOwner && (authority.develop || authority.manage)),
    hasMonitoringHook: hookRows.length > 0,
    workspaceAwake: Boolean(awakeWorkspaceID),
    agents: hydratedAgents.map(toAgentView),
    evals: evalRows.map(toEvalView),
    runs: hydratedRuns.map(toRunView),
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
}

export function createProjectAgentsController(dependencies: ProjectAgentsControllerDependencies) {
  const { database, forge, forgeOwner, convertDocument, workspaceCommands, runtimeHub } =
    dependencies;

  const executeWorkspaceAgent =
    workspaceCommands && runtimeHub
      ? createWorkspaceAgentExecutor({ database, workspaceCommands, runtimeHub })
      : undefined;

  const synthesizeWorkspaceVoice =
    workspaceCommands && runtimeHub
      ? createWorkspaceVoiceSynthesizer({ database, workspaceCommands, runtimeHub })
      : undefined;

  const requireMember = (userID: string, projectID: string) =>
    database.client.begin(async (sql) => projectAccessIn(sql, userID, projectID));

  const requireDeveloperOrManager = (userID: string, projectID: string, message?: string) =>
    requireDeveloperOrManagerAuthority(requireMember, userID, projectID, message);

  const repoSync = createProjectAgentRepoSync({
    database,
    forge,
    forgeOwner,
    runtimeHub,
    toAgentView,
    listAvailableModels: (projectID, userID) =>
      listAvailableModelsImpl(dependencies, projectID, userID),
  });

  const ctx: ProjectAgentsContext = {
    database,
    convertDocument,
    requireMember,
    resolveProjectModel: (projectID, userID, preferredModelId) =>
      resolveProjectModelImpl(dependencies, projectID, userID, preferredModelId),
    inspectProjectRepository: repoSync.inspectProjectRepository,
    buildAgentToolBindings: createToolBindingsLoader({ database }),
    executeWorkspaceAgent,
  };

  async function updateKnowledgeDocs(
    projectID: string,
    agentID: string,
    failMessage: string,
    mutate: (
      current: NonNullable<AgentRow["knowledgeDocs"]>,
    ) => NonNullable<AgentRow["knowledgeDocs"]>,
  ): Promise<ProjectAgentView> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const snapshot = await requireProjectAgent(database.db, projectID, agentID);
      const nextDocs = mutate(snapshot.knowledgeDocs ?? []);
      const storedDocs = await storeAgentKnowledgeDocs(nextDocs);
      const saved = await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [locked] = await db
          .select({ id: projectAgent.id, updatedAt: projectAgent.updatedAt })
          .from(projectAgent)
          .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)))
          .for("update");
        if (!locked) throw new CommandError("not-found", "Agent not found.");
        if (locked.updatedAt.getTime() !== snapshot.updatedAt.getTime()) return null;
        const [updated] = await db
          .update(projectAgent)
          .set({ knowledgeDocs: storedDocs, updatedAt: new Date() })
          .where(eq(projectAgent.id, locked.id))
          .returning();
        if (!updated) throw new CommandError("conflict", failMessage);
        await notifyInvalidation(sql, [
          { projectId: projectID, scope: "agents" },
          { projectId: projectID, scope: "system" },
        ]);
        return toAgentView({
          ...updated,
          skills: snapshot.skills,
          knowledgeDocs: nextDocs,
          revisions: snapshot.revisions,
        });
      });
      if (saved) return saved;
    }
    throw new CommandError("conflict", failMessage);
  }

  return {
    snapshot: (userID: string, projectID: string, options?: ProjectAgentsSnapshotOptions) =>
      buildSnapshotImpl(dependencies, ctx, userID, projectID, options),
    async createAgent(
      userID: string,
      projectID: string,
      raw: ProjectAgentCreate,
    ): Promise<ProjectAgentView> {
      await requireDeveloperOrManager(userID, projectID);
      const input = projectAgentCreateInput.parse(raw);
      const now = new Date();
      const initialRevisions = appendAgentRevision([], input.instructions, input.modelId ?? null, {
        now,
      });
      const [storedSkills, storedRevisions] = await Promise.all([
        storeAgentSkills(input.skills),
        storeAgentRevisions(initialRevisions),
      ]);
      return database.client.begin(async (sql) => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`project-agent-create:${projectID}`}, 0))`;
        const db = drizzleTransaction(sql);
        const existingRows = await db
          .select({ slug: projectAgent.slug })
          .from(projectAgent)
          .where(eq(projectAgent.projectId, projectID));
        const slug = uniqueAgentSlug(
          slugifyAgentName(input.slug || input.name),
          new Set(existingRows.map((r) => r.slug)),
        );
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
            reasoningEffort: input.reasoningEffort ?? null,
            memoryEnabled: input.memoryEnabled,
            subAgentIds: input.subAgentIds,
            skills: storedSkills,
            knowledgeDocs: [],
            capabilities: normalizeProjectAgentCapabilities(input.capabilities),
            revisions: storedRevisions,
            createdBy: userID,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        if (!created) throw new CommandError("conflict", "Failed to create agent.");
        await notifyInvalidation(sql, [
          { projectId: projectID, scope: "agents" },
          { projectId: projectID, scope: "system" },
        ]);
        return toAgentView({
          ...created,
          skills: input.skills,
          knowledgeDocs: [],
          revisions: initialRevisions,
        });
      });
    },
    async updateAgent(
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentUpdate,
    ): Promise<ProjectAgentView> {
      await requireDeveloperOrManager(userID, projectID);
      const input = projectAgentUpdateInput.parse(raw);
      const { recordRevision: _, capabilities, skills: inputSkills, ...patch } = input;
      const defined = Object.fromEntries(
        Object.entries(patch).filter(([, value]) => value !== undefined),
      );
      for (let attempt = 0; attempt < 2; attempt++) {
        const snapshot = await requireProjectAgent(database.db, projectID, agentID);
        const nextSkills = inputSkills !== undefined ? inputSkills : snapshot.skills;
        const nextRevisions = computeNextRevisions(snapshot, input);
        const [storedSkills, storedRevisions] = await Promise.all([
          inputSkills !== undefined ? storeAgentSkills(inputSkills) : Promise.resolve(undefined),
          storeAgentRevisions(nextRevisions),
        ]);
        const saved = await database.client.begin(async (sql) => {
          const db = drizzleTransaction(sql);
          const [locked] = await db
            .select({ id: projectAgent.id, updatedAt: projectAgent.updatedAt })
            .from(projectAgent)
            .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)))
            .for("update");
          if (!locked) throw new CommandError("not-found", "Agent not found.");
          if (locked.updatedAt.getTime() !== snapshot.updatedAt.getTime()) return null;
          const [updated] = await db
            .update(projectAgent)
            .set({
              ...defined,
              ...(storedSkills !== undefined ? { skills: storedSkills } : {}),
              ...(capabilities !== undefined
                ? { capabilities: normalizeProjectAgentCapabilities(capabilities) }
                : {}),
              revisions: storedRevisions,
              updatedAt: new Date(),
            })
            .where(eq(projectAgent.id, locked.id))
            .returning();
          if (!updated) throw new CommandError("conflict", "Failed to update agent.");
          await notifyInvalidation(sql, [
            { projectId: projectID, scope: "agents" },
            { projectId: projectID, scope: "system" },
          ]);
          return toAgentView({
            ...updated,
            skills: nextSkills,
            knowledgeDocs: snapshot.knowledgeDocs,
            revisions: nextRevisions,
          });
        });
        if (saved) return saved;
      }
      throw new CommandError("conflict", "Failed to update agent.");
    },
    async deleteAgent(userID: string, projectID: string, agentID: string) {
      await requireDeveloperOrManager(userID, projectID);
      const deleted = await database.db
        .delete(projectAgent)
        .where(and(eq(projectAgent.id, agentID), eq(projectAgent.projectId, projectID)))
        .returning({ id: projectAgent.id });
      if (deleted.length > 0) {
        await notifyInvalidation(database.db, [
          { projectId: projectID, scope: "agents" },
          { projectId: projectID, scope: "system" },
        ]);
      }
      return { ok: true as const };
    },
    async uploadKnowledge(
      userID: string,
      projectID: string,
      agentID: string,
      raw: ProjectAgentKnowledgeUpload,
    ): Promise<ProjectAgentView> {
      await requireDeveloperOrManager(userID, projectID);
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
      const extractedText = await extractKnowledgeText(bytes, mediaType, convertDocument);
      if (!extractedText) {
        throw new CommandError("conflict", "No readable text could be extracted from this file.");
      }
      const trimmedText = extractedText.slice(0, PROJECT_AGENT_MAX_KNOWLEDGE_DOC_BYTES);
      return updateKnowledgeDocs(
        projectID,
        agentID,
        "Failed to save knowledge document.",
        (currentDocs) => {
          if (currentDocs.length >= PROJECT_AGENT_MAX_KNOWLEDGE_DOCS) {
            throw new CommandError(
              "conflict",
              `At most ${PROJECT_AGENT_MAX_KNOWLEDGE_DOCS} knowledge files can be attached per agent.`,
            );
          }
          return [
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
        },
      );
    },
    async deleteKnowledge(
      userID: string,
      projectID: string,
      agentID: string,
      docID: string,
    ): Promise<ProjectAgentView> {
      await requireDeveloperOrManager(userID, projectID);
      return updateKnowledgeDocs(
        projectID,
        agentID,
        "Failed to remove knowledge document.",
        (docs) => docs.filter((doc) => doc.id !== docID),
      );
    },
    ...createRunOperations(ctx),
    ...createEvalOperations(ctx),
    async speak(
      userID: string,
      projectID: string,
      agentID: string,
      input: { text: string; speaker?: string | undefined },
    ): Promise<
      | {
          source: "mastra";
          mediaType: "audio/mpeg" | "audio/wav" | "audio/ogg" | "audio/webm";
          audioBase64: string;
        }
      | { source: "unavailable" }
    > {
      await requireDeveloperOrManager(userID, projectID);
      const agentRow = await requireProjectAgent(database.db, projectID, agentID);
      if (!synthesizeWorkspaceVoice) return { source: "unavailable" };
      const text = input.text.trim().slice(0, 1500);
      if (!text) return { source: "unavailable" };
      const repoInfo = await repoSync.inspectProjectRepository(projectID);
      const mastraRoot =
        repoInfo.repoAgents.find((a) => slugifyAgentName(a.id || a.name) === agentRow.slug)
          ?.mastraRoot ||
        repoInfo.mastraRoots[0] ||
        "src/mastra";
      const speaker =
        input.speaker?.trim() ||
        normalizeProjectAgentCapabilities(agentRow.capabilities).voice?.speaker ||
        undefined;
      const result = await synthesizeWorkspaceVoice({
        userID,
        projectID,
        mastraRoot,
        agentSlug: agentRow.slug,
        text,
        speaker,
      });
      if (!result.executed) return { source: "unavailable" };
      return {
        source: "mastra",
        mediaType: result.mediaType,
        audioBase64: result.audioBase64,
      };
    },
    async importRepoAgent(
      userID: string,
      projectID: string,
      repoAgentId: string,
    ): Promise<ProjectAgentView> {
      await requireDeveloperOrManager(userID, projectID);
      return repoSync.importRepoAgent(userID, projectID, repoAgentId);
    },
    async syncFromRepo(
      userID: string,
      projectID: string,
      agentID: string,
    ): Promise<ProjectAgentView> {
      await requireDeveloperOrManager(userID, projectID);
      return repoSync.syncFromRepo(projectID, agentID);
    },
    async publishToRepo(
      userID: string,
      projectID: string,
      agentID: string,
      targetMastraRoot?: string | undefined,
    ): Promise<{ agent: ProjectAgentView; branch: string; prUrl: string; filesWritten: string[] }> {
      await requireDeveloperOrManager(
        userID,
        projectID,
        "Developer or Project Manager permission is required to publish an agent to the repository.",
      );
      return repoSync.publishToRepo(userID, projectID, agentID, targetMastraRoot);
    },
  };
}
