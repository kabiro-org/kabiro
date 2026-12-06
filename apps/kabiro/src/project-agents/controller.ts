import { and, asc, desc, eq } from "drizzle-orm";
import {
  monitoringHook,
  operation,
  projectAgent,
  projectAgentEval,
  projectAgentRun,
} from "#db/schema";
import type {
  ProjectAgentsStudioSnapshot,
  ProjectAgentView,
  ProjectMcpOption,
} from "#domain/project/agents";
import { projectAccessIn } from "../access/authority";
import { CommandError } from "../command-error";
import type { ResolvedModelConnection } from "../models/inference-contracts";
import { createWorkspaceAgentExecutor, findAwakeWorkspaceID } from "./agent-workspace-exec";
import { createAgentOperations } from "./controller-agents";
import { createEvalOperations } from "./controller-evals";
import { createRunOperations, createToolBindingsLoader } from "./controller-runs";
import {
  type ProjectAgentsContext,
  type ProjectAgentsControllerDependencies,
  toAgentView,
  toEvalView,
  toRunView,
} from "./controller-views";
import { createProjectAgentRepoSync } from "./repo-sync";
import { createWorkspaceStepExecutor } from "./workflow-workspace-exec";

export type { ProjectAgentsControllerDependencies } from "./controller-views";

async function listConfiguredEnvKeys(
  database: ProjectAgentsControllerDependencies["database"],
  projectID: string,
): Promise<string[]> {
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

async function listAvailableModelsImpl(
  deps: ProjectAgentsControllerDependencies,
  projectID: string,
  userID: string,
) {
  const { database, modelSettings } = deps;
  return database.client.begin(async (sql) => {
    const defaultModelId = modelSettings
      ? await modelSettings.resolve("planning", sql, { projectID, userID }).catch(() => null)
      : null;
    const available: string[] = [];
    if (defaultModelId) available.push(defaultModelId);
    if (modelSettings) {
      const settings = await modelSettings.get(sql).catch(() => null);
      if (settings) {
        for (const candidate of [
          settings.planningModelId,
          settings.buildModelId,
          ...settings.models,
        ]) {
          if (candidate && !available.includes(candidate)) available.push(candidate);
        }
      }
    }
    return { defaultModelId, availableModels: available.slice(0, 24) };
  });
}

async function loadProjectMcpOptionsImpl(
  mcpConnections: ProjectAgentsControllerDependencies["mcpConnections"],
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

async function buildSnapshotImpl(
  deps: ProjectAgentsControllerDependencies,
  ctx: ProjectAgentsContext,
  userID: string,
  projectID: string,
): Promise<ProjectAgentsStudioSnapshot> {
  const { database, forge, forgeOwner, mcpConnections, runtimeHub } = deps;
  const authority = await ctx.requireMember(userID, projectID);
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
    listAvailableModelsImpl(deps, projectID, userID),
    loadProjectMcpOptionsImpl(mcpConnections, userID, projectID),
    ctx.inspectProjectRepository(projectID, authority.develop ? userID : undefined),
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
}

export function createProjectAgentsController(dependencies: ProjectAgentsControllerDependencies) {
  const {
    database,
    forge,
    forgeOwner,
    mcpConnections,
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

  const requireMember = (userID: string, projectID: string) =>
    database.client.begin(async (sql) => projectAccessIn(sql, userID, projectID));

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
    buildAgentToolBindings: createToolBindingsLoader({ database, mcpConnections, requireMember }),
    executeWorkspaceAgent,
    executeWorkspaceStep,
  };

  return {
    snapshot: (userID: string, projectID: string) =>
      buildSnapshotImpl(dependencies, ctx, userID, projectID),
    ...createAgentOperations(ctx),
    ...createRunOperations(ctx),
    ...createEvalOperations(ctx),
    async importRepoAgent(
      userID: string,
      projectID: string,
      repoAgentId: string,
    ): Promise<ProjectAgentView> {
      await requireMember(userID, projectID);
      return repoSync.importRepoAgent(userID, projectID, repoAgentId);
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
  };
}
