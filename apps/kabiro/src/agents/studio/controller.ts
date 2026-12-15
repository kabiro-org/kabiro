import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { monitoringHook, project, projectAgentEvalResult, projectAgentRun } from "#db/schema";
import { isSafeAgentContentPath } from "#domain/agents-contract";
import {
  AGENT_STUDIO_MAX_KNOWLEDGE_DOC_BYTES,
  AGENT_STUDIO_MAX_KNOWLEDGE_DOCS,
  type AgentEvalView,
  type ContentWriteOutcome,
  type ProjectAgentsStudioSnapshot,
  type StudioEvalUpsert,
  type StudioScaffoldAgent,
  safeFileSlug,
  studioEvalBatchUpsertInput,
  studioEvalUpsertInput,
  studioKnowledgeUploadInput,
  studioSaveInstructionsInput,
  studioScaffoldAgentInput,
} from "#domain/project-agents";
import { generateStarterAgentScaffold, validateMastraRoot } from "#domain/project-agents-files";
import { patchEvalsJson } from "#domain/project-agents-evals";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { isModernCatalogueModel, providerCatalogue } from "../models/native";
import {
  createWorkspaceAgentExecutor,
  findAwakeWorkspace,
  resolveSystemAppChannel,
} from "./agent-workspace-exec";
import {
  createEvalOperations,
  createRunOperations,
  requireContributorOrHigherAuthority,
  requireDeveloperOrManagerAuthority,
} from "./controller-runs";
import {
  deleteEvalResultRow,
  hydrateRunRow,
  normalizeKnowledgeMediaType,
  type ProjectAgentsContext,
  type ProjectAgentsControllerDependencies,
  resolveCompatibleModelId,
  SUPPORTED_KNOWLEDGE_MEDIA_TYPES,
  summarizeRunRow,
  toEvalResultView,
  toRunView,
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

const SNAPSHOT_HYDRATED_RUN_LIMIT = 12;

function emptyRepoInfo(): RepoInspectionResult {
  return {
    hasAgentsManifest: false,
    mastraRoots: [],
    repoTargetFolders: [],
    installedMastraPackages: [],
    systemContract: null,
    fileMap: new Map(),
    repoAgents: [],
    repoWorkflows: [],
    repoTools: [],
    repoProcessors: [],
    repoScorers: [],
  };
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
  const { database, runtimeHub } = deps;
  const authority = await ctx.requireMember(userID, projectID);
  const canDevelop = Boolean(authority.develop || authority.manage);
  const [evalResultRows, hydratedRuns, hookRows, modelInfo, repoInfo, configuredEnvKeys, awakeWs] =
    await Promise.all([
      database.db
        .select()
        .from(projectAgentEvalResult)
        .where(eq(projectAgentEvalResult.projectId, projectID)),
      includeRuns
        ? database.db
            .select()
            .from(projectAgentRun)
            .where(eq(projectAgentRun.projectId, projectID))
            .orderBy(desc(projectAgentRun.createdAt))
            .limit(120)
            .then(async (rows) => {
              const hydratedHead = await Promise.all(
                rows.slice(0, SNAPSHOT_HYDRATED_RUN_LIMIT).map(hydrateRunRow),
              );
              const summarizedTail = rows.slice(SNAPSHOT_HYDRATED_RUN_LIMIT).map(summarizeRunRow);
              return [...hydratedHead, ...summarizedTail];
            })
        : Promise.resolve([]),
      database.db
        .select({ id: monitoringHook.id })
        .from(monitoringHook)
        .where(and(eq(monitoringHook.projectId, projectID), eq(monitoringHook.enabled, true)))
        .limit(1),
      listAvailableModelsImpl(deps, projectID, userID),
      includeRepo
        ? ctx.repoSync.inspectProjectRepository(projectID, canDevelop ? userID : undefined)
        : Promise.resolve(emptyRepoInfo()),
      listConfiguredEnvKeys(database, projectID),
      canDevelop
        ? findAwakeWorkspace(database, runtimeHub, projectID, userID)
        : Promise.resolve(null),
    ]);

  const resultMap = new Map(
    evalResultRows.map((row) => [`${row.agentSlug}::${row.evalKey}`, toEvalResultView(row)]),
  );

  const evals: AgentEvalView[] = [];
  for (const agent of repoInfo.repoAgents) {
    for (const item of agent.evals) {
      const prev = resultMap.get(`${agent.slug}::${item.id}`);
      evals.push({
        ...item,
        projectId: projectID,
        agentSlug: agent.slug,
        evalKey: item.id,
        lastStatus: prev?.lastStatus ?? "pending",
        lastScore: prev?.lastScore ?? null,
        lastOutput: prev?.lastOutput ?? null,
        lastReason: prev?.lastReason ?? null,
        lastDurationMs: prev?.lastDurationMs ?? null,
        lastTools: prev?.lastTools ?? [],
        lastRunAt: prev?.lastRunAt ?? null,
      });
    }
  }

  return {
    projectId: projectID,
    hasAgentsManifest: repoInfo.hasAgentsManifest,
    defaultModelId: modelInfo.defaultModelId,
    availableModels: modelInfo.availableModels,
    canDevelop,
    canContribute: Boolean(authority.contribute || authority.develop || authority.manage),
    hasMonitoringHook: hookRows.length > 0,
    workspaceAwake: Boolean(awakeWs),
    activeAppChannels: awakeWs && runtimeHub ? runtimeHub.appChannels(awakeWs.attemptID) : [],
    agents: repoInfo.repoAgents,
    evals,
    runs: hydratedRuns.map(toRunView),
    mastraRoots: repoInfo.mastraRoots,
    repoTargetFolders: repoInfo.repoTargetFolders,
    installedMastraPackages: repoInfo.installedMastraPackages,
    configuredEnvKeys,
    repoWorkflows: repoInfo.repoWorkflows,
    repoTools: repoInfo.repoTools,
    repoProcessors: repoInfo.repoProcessors,
    repoScorers: repoInfo.repoScorers,
  };
}

export function createProjectAgentsController(dependencies: ProjectAgentsControllerDependencies) {
  const {
    database,
    forge,
    forgeOwner,
    convertDocument,
    workspaceCommands,
    runtimeHub,
    environmentSecrets,
  } = dependencies;

  const executeWorkspaceAgent =
    workspaceCommands && runtimeHub
      ? createWorkspaceAgentExecutor({
          database,
          workspaceCommands,
          runtimeHub,
          ...(environmentSecrets ? { environmentSecrets } : {}),
        })
      : undefined;

  const requireMember = (userID: string, projectID: string) =>
    database.client.begin(async (sql) => projectAccessIn(sql, userID, projectID));

  const repoSync = createProjectAgentRepoSync({ database, forge, forgeOwner, runtimeHub });

  const ctx: ProjectAgentsContext = {
    database,
    convertDocument,
    requireMember,
    resolveProjectModel: (projectID, userID, preferredModelId) =>
      resolveProjectModelImpl(dependencies, projectID, userID, preferredModelId),
    repoSync,
    executeWorkspaceAgent,
  };

  async function buildRuntimeAuthHeaders(
    projectID: string,
    authHeaderEnv: string | undefined,
    authHeaderName: string | undefined,
  ): Promise<Record<string, string>> {
    if (!authHeaderEnv || !environmentSecrets?.configured) return {};
    const [projRow] = await database.db
      .select({ environments: project.environments })
      .from(project)
      .where(eq(project.id, projectID))
      .limit(1);
    const envs = projRow?.environments ?? {};
    for (const entry of [envs.development, envs["main-preview"]]) {
      if (!entry?.secretKey) continue;
      const stored = await environmentSecrets.read(entry.secretKey).catch(() => undefined);
      const val = stored?.bundle.variables.find((v) => v.name === authHeaderEnv)?.value?.trim();
      if (!val) continue;
      const name = authHeaderName?.trim() || "authorization";
      return { [name]: name.toLowerCase() === "authorization" ? `Bearer ${val}` : val };
    }
    return {};
  }

  return {
    snapshot: (userID: string, projectID: string, options?: ProjectAgentsSnapshotOptions) =>
      buildSnapshotImpl(dependencies, ctx, userID, projectID, options),

    async scaffoldAgent(
      userID: string,
      projectID: string,
      raw: StudioScaffoldAgent,
    ): Promise<ContentWriteOutcome & { slug: string }> {
      await requireDeveloperOrManagerAuthority(requireMember, userID, projectID);
      const input = studioScaffoldAgentInput.parse(raw);
      const repoInfo = await repoSync.inspectProjectRepository(projectID, userID, { fresh: true });
      const rawRoot = input.targetFolder
        ? `${input.targetFolder.replace(/\/+$/, "")}/src/mastra`
        : repoInfo.mastraRoots[0] || "src/mastra";
      let cleanRoot: string;
      try {
        cleanRoot = validateMastraRoot(rawRoot);
      } catch (cause) {
        throw new CommandError(
          "invalid",
          cause instanceof Error ? cause.message : "Invalid target folder.",
        );
      }
      const { defaultModelId } = await listAvailableModelsImpl(dependencies, projectID, userID);
      const { slug, files } = generateStarterAgentScaffold({
        mastraRoot: cleanRoot,
        name: input.name,
        description: input.description,
        instructions: input.instructions,
        model: input.model || defaultModelId || undefined,
        existingManifest: repoInfo.fileMap.get(".kabiro/agents.json"),
        includeTelemetry: !repoInfo.fileMap.has(`${cleanRoot}/telemetry.ts`),
        includeIndex: !repoInfo.fileMap.has(`${cleanRoot}/index.ts`),
      });
      const outcome = await repoSync.writeAgentContentFiles({
        userID,
        projectID,
        agentSlug: slug,
        canDevelop: true,
        files,
        commitMessage: `Scaffold project agent: ${input.name}`,
        prTitle: `Agent: ${input.name}`,
      });
      return { ...outcome, slug };
    },

    async saveInstructions(
      userID: string,
      projectID: string,
      agentSlug: string,
      rawInstructions: string,
    ): Promise<ContentWriteOutcome> {
      const authority = await requireContributorOrHigherAuthority(requireMember, userID, projectID);
      const { instructions } = studioSaveInstructionsInput.parse({ instructions: rawInstructions });
      const canDevelop = Boolean(authority.develop || authority.manage);
      const repoInfo = await repoSync.inspectProjectRepository(
        projectID,
        canDevelop ? userID : undefined,
        { fresh: true },
      );
      const agent = repoSync.findAgentBySlug(repoInfo.repoAgents, agentSlug);
      if (!agent) throw new CommandError("not-found", "Agent not found in repository.");
      if (!agent.instructionsPath || !isSafeAgentContentPath(agent.instructionsPath)) {
        throw new CommandError(
          "conflict",
          "This agent does not define a separate instructionsPath file. Update it via Chat or IDE.",
        );
      }
      return repoSync.writeAgentContentFiles({
        userID,
        projectID,
        agentSlug: agent.slug,
        canDevelop,
        files: [{ path: agent.instructionsPath, content: `${instructions.trim()}\n` }],
        commitMessage: `Update instructions for agent: ${agent.name}`,
        prTitle: `Agent instructions: ${agent.name}`,
      });
    },

    async uploadKnowledge(
      userID: string,
      projectID: string,
      agentSlug: string,
      raw: z.input<typeof studioKnowledgeUploadInput>,
    ): Promise<ContentWriteOutcome> {
      const authority = await requireContributorOrHigherAuthority(requireMember, userID, projectID);
      const input = studioKnowledgeUploadInput.parse(raw);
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
      const canDevelop = Boolean(authority.develop || authority.manage);
      const repoInfo = await repoSync.inspectProjectRepository(
        projectID,
        canDevelop ? userID : undefined,
        { fresh: true },
      );
      const agent = repoSync.findAgentBySlug(repoInfo.repoAgents, agentSlug);
      if (!agent) throw new CommandError("not-found", "Agent not found in repository.");
      if (!agent.knowledgeDir || !isSafeAgentContentPath(agent.knowledgeDir)) {
        throw new CommandError(
          "conflict",
          "This agent does not declare a knowledgeDir in .kabiro/agents.json.",
        );
      }
      if (agent.knowledgeDocs.length >= AGENT_STUDIO_MAX_KNOWLEDGE_DOCS) {
        throw new CommandError(
          "conflict",
          `At most ${AGENT_STUDIO_MAX_KNOWLEDGE_DOCS} knowledge files can be stored per agent.`,
        );
      }
      const fileSlug = safeFileSlug(input.fileName, "document");
      const targetPath = `${agent.knowledgeDir.replace(/\/+$/, "")}/${fileSlug}.md`;
      if (!isSafeAgentContentPath(targetPath)) {
        throw new CommandError("invalid", "Invalid knowledge file path.");
      }
      const content = `# ${input.fileName}\n\n${extractedText.slice(0, AGENT_STUDIO_MAX_KNOWLEDGE_DOC_BYTES)}\n`;
      return repoSync.writeAgentContentFiles({
        userID,
        projectID,
        agentSlug: agent.slug,
        canDevelop,
        files: [{ path: targetPath, content }],
        commitMessage: `Add knowledge doc "${fileSlug}.md" for ${agent.name}`,
        prTitle: `Agent knowledge: ${agent.name}`,
      });
    },

    async deleteKnowledge(
      userID: string,
      projectID: string,
      agentSlug: string,
      docPath: string,
    ): Promise<ContentWriteOutcome> {
      const authority = await requireContributorOrHigherAuthority(requireMember, userID, projectID);
      const canDevelop = Boolean(authority.develop || authority.manage);
      const repoInfo = await repoSync.inspectProjectRepository(
        projectID,
        canDevelop ? userID : undefined,
        { fresh: true },
      );
      const agent = repoSync.findAgentBySlug(repoInfo.repoAgents, agentSlug);
      if (!agent) throw new CommandError("not-found", "Agent not found in repository.");
      const target = agent.knowledgeDocs.find((d) => d.path === docPath || d.name === docPath);
      if (!target || !isSafeAgentContentPath(target.path)) {
        throw new CommandError("not-found", "Knowledge file not found.");
      }
      return repoSync.deleteAgentContentFile({
        userID,
        projectID,
        agentSlug: agent.slug,
        canDevelop,
        filePath: target.path,
        commitMessage: `Remove knowledge doc "${target.name}" from ${agent.name}`,
        prTitle: `Agent knowledge: ${agent.name}`,
      });
    },

    async upsertEval(
      userID: string,
      projectID: string,
      agentSlug: string,
      raw: StudioEvalUpsert,
    ): Promise<ContentWriteOutcome & { evalKey: string }> {
      const authority = await requireContributorOrHigherAuthority(requireMember, userID, projectID);
      const entry = studioEvalUpsertInput.parse(raw);
      const canDevelop = Boolean(authority.develop || authority.manage);
      const [repoInfo, awakeWs] = await Promise.all([
        repoSync.inspectProjectRepository(projectID, canDevelop ? userID : undefined, {
          fresh: true,
        }),
        canDevelop
          ? findAwakeWorkspace(database, runtimeHub, projectID, userID)
          : Promise.resolve(null),
      ]);
      const agent = repoSync.findAgentBySlug(repoInfo.repoAgents, agentSlug);
      if (!agent) throw new CommandError("not-found", "Agent not found in repository.");
      if (!agent.evalsPath || !isSafeAgentContentPath(agent.evalsPath)) {
        throw new CommandError(
          "conflict",
          "This agent does not define an evalsPath file in .kabiro/agents.json.",
        );
      }
      const existingRaw = awakeWs
        ? repoInfo.fileMap.get(agent.evalsPath)
        : ((await repoSync.readSuggestionFile(projectID, agent.slug, agent.evalsPath)) ??
          repoInfo.fileMap.get(agent.evalsPath));
      let patched: ReturnType<typeof patchEvalsJson>;
      try {
        patched = patchEvalsJson(existingRaw, { kind: "upsert", entry });
      } catch (cause) {
        throw new CommandError(
          "conflict",
          cause instanceof Error ? cause.message : "Could not patch evals.json.",
        );
      }
      const outcome = await repoSync.writeAgentContentFiles({
        userID,
        projectID,
        agentSlug: agent.slug,
        canDevelop,
        files: [{ path: agent.evalsPath, content: patched.content }],
        commitMessage: `Update eval "${entry.name}" for ${agent.name}`,
        prTitle: `Agent evals: ${agent.name}`,
      });
      return { ...outcome, evalKey: patched.evalKey };
    },

    async upsertEvalBatch(
      userID: string,
      projectID: string,
      agentSlug: string,
      raw: readonly StudioEvalUpsert[],
    ): Promise<ContentWriteOutcome & { count: number }> {
      const authority = await requireContributorOrHigherAuthority(requireMember, userID, projectID);
      const entries = studioEvalBatchUpsertInput.parse(raw);
      const canDevelop = Boolean(authority.develop || authority.manage);
      const [repoInfo, awakeWs] = await Promise.all([
        repoSync.inspectProjectRepository(projectID, canDevelop ? userID : undefined, {
          fresh: true,
        }),
        canDevelop
          ? findAwakeWorkspace(database, runtimeHub, projectID, userID)
          : Promise.resolve(null),
      ]);
      const agent = repoSync.findAgentBySlug(repoInfo.repoAgents, agentSlug);
      if (!agent) throw new CommandError("not-found", "Agent not found in repository.");
      if (!agent.evalsPath || !isSafeAgentContentPath(agent.evalsPath)) {
        throw new CommandError(
          "conflict",
          "This agent does not define an evalsPath file in .kabiro/agents.json.",
        );
      }
      const existingRaw = awakeWs
        ? repoInfo.fileMap.get(agent.evalsPath)
        : ((await repoSync.readSuggestionFile(projectID, agent.slug, agent.evalsPath)) ??
          repoInfo.fileMap.get(agent.evalsPath));
      let patched: ReturnType<typeof patchEvalsJson>;
      try {
        patched = patchEvalsJson(existingRaw, { kind: "upsertBatch", entries });
      } catch (cause) {
        throw new CommandError(
          "conflict",
          cause instanceof Error ? cause.message : "Could not patch evals.json.",
        );
      }
      const outcome = await repoSync.writeAgentContentFiles({
        userID,
        projectID,
        agentSlug: agent.slug,
        canDevelop,
        files: [{ path: agent.evalsPath, content: patched.content }],
        commitMessage: `Import ${entries.length} eval cases for ${agent.name}`,
        prTitle: `Agent evals: ${agent.name}`,
      });
      return { ...outcome, count: entries.length };
    },

    async deleteEval(
      userID: string,
      projectID: string,
      agentSlug: string,
      evalKey: string,
    ): Promise<ContentWriteOutcome> {
      const authority = await requireContributorOrHigherAuthority(requireMember, userID, projectID);
      const canDevelop = Boolean(authority.develop || authority.manage);
      const [repoInfo, awakeWs] = await Promise.all([
        repoSync.inspectProjectRepository(projectID, canDevelop ? userID : undefined, {
          fresh: true,
        }),
        canDevelop
          ? findAwakeWorkspace(database, runtimeHub, projectID, userID)
          : Promise.resolve(null),
      ]);
      const agent = repoSync.findAgentBySlug(repoInfo.repoAgents, agentSlug);
      if (!agent) throw new CommandError("not-found", "Agent not found in repository.");
      if (!agent.evalsPath || !isSafeAgentContentPath(agent.evalsPath)) {
        throw new CommandError("conflict", "This agent does not define an evalsPath file.");
      }
      const existingRaw = awakeWs
        ? repoInfo.fileMap.get(agent.evalsPath)
        : ((await repoSync.readSuggestionFile(projectID, agent.slug, agent.evalsPath)) ??
          repoInfo.fileMap.get(agent.evalsPath));
      let patched: ReturnType<typeof patchEvalsJson>;
      try {
        patched = patchEvalsJson(existingRaw, { kind: "delete", evalKey });
      } catch (cause) {
        throw new CommandError(
          "conflict",
          cause instanceof Error ? cause.message : "Could not patch evals.json.",
        );
      }
      const outcome = await repoSync.writeAgentContentFiles({
        userID,
        projectID,
        agentSlug: agent.slug,
        canDevelop,
        files: [{ path: agent.evalsPath, content: patched.content }],
        commitMessage: `Remove eval "${evalKey}" from ${agent.name}`,
        prTitle: `Agent evals: ${agent.name}`,
      });
      if (outcome.mode === "workspace") {
        await deleteEvalResultRow(database.db, projectID, agent.slug, evalKey);
      }
      return outcome;
    },

    ...createRunOperations(ctx),
    ...createEvalOperations(ctx),

    async resolveVoiceTarget(
      userID: string,
      projectID: string,
      agentSlug: string,
    ): Promise<
      | {
          ok: true;
          attemptID: string;
          channel: string;
          path: string;
          headers: Record<string, string>;
        }
      | { ok: false; status: number; error: string }
    > {
      const authority = await requireMember(userID, projectID);
      if (!authority.develop && !authority.manage) {
        return {
          ok: false,
          status: 403,
          error: "Developer permission is required to connect to a Workspace voice endpoint.",
        };
      }
      const repoInfo = await repoSync.inspectProjectRepository(projectID, userID);
      const agent = repoSync.findAgentBySlug(repoInfo.repoAgents, agentSlug);
      if (!agent) return { ok: false, status: 404, error: "Repository agent not found." };
      const rt = agent.runtime;
      if (rt?.kind !== "http" || !rt.voiceWsPath) {
        return {
          ok: false,
          status: 409,
          error:
            "Live voice requires an HTTP runtime adapter with voiceWsPath declared in .kabiro/agents.json.",
        };
      }
      const ws = await findAwakeWorkspace(database, runtimeHub, projectID, userID);
      if (!ws) {
        return {
          ok: false,
          status: 409,
          error: "Start your Workspace to connect to the agent's live voice endpoint.",
        };
      }
      const channel = resolveSystemAppChannel(rt.app, repoInfo.systemContract);
      if (!runtimeHub?.hasAppChannel(ws.attemptID, channel)) {
        return {
          ok: false,
          status: 409,
          error: `Declared app "${rt.app}" is not running in the active Workspace.`,
        };
      }
      const headers = await buildRuntimeAuthHeaders(projectID, rt.authHeaderEnv, rt.authHeaderName);
      return { ok: true, attemptID: ws.attemptID, channel, path: rt.voiceWsPath, headers };
    },
  };
}
