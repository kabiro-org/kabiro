import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { project } from "#db/schema";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { createAgentController } from "../../agents/agent/controller";
import type { createBroadcastPhraser } from "../../agents/conversations/api";
import type { createChangeController } from "../../coding/change/controller";
import type { createDeliveryController } from "../../coding/delivery/controller";
import type { createChangeWriterController } from "../../coding/writer/writer-controller";
import {
  createExternalKabiroMCP,
  type ExternalMCPDeployTargetsPort,
  type ExternalMCPReleasesPort,
  type ExternalMCPSetupPort,
  type ExternalMCPStudioPort,
  type ExternalMCPTicketsPort,
  type ExternalMCPTopologyPort,
} from "../../integrations/mcp/external";
import { createMonitoringController } from "../../integrations/monitoring/controller";
import { createMonitoringRoutes } from "../../integrations/monitoring/routes";
import { createMonitoringWorker } from "../../integrations/monitoring/worker";
import { createRepositoryMirrorController } from "../../integrations/repository-mirrors/controller";
import { createVoiceRoutes } from "../../integrations/voice/routes";
import { createVoiceStreamHandler } from "../../integrations/voice/stream";
import type { createKnowledgeController } from "../../planning/knowledge/controller";
import type { createProjectService } from "../../planning/projects/service";
import type { ServerConfig } from "./config";
import { reportFailure } from "./failure-log";
import type { WiringHooks } from "./wiring-hooks";
import type { PlatformSubsystem, RuntimeSubsystem } from "./wiring-runtime";

type Database = ReturnType<typeof createDatabase>;

/**
 * Wires monitoring intake, incident diagnosis worker, monitoring routes,
 * trigger hook binding, and starts worker recovery + access revocation.
 */
export async function wireMonitoring({
  config,
  database,
  runtimeSecret,
  platform,
  runtime,
  hooks,
  knowledgeController,
  changeController,
  agentController,
  deliveryController,
  broadcastPhraser,
}: {
  config: ServerConfig;
  database: Database;
  runtimeSecret: string;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  hooks: WiringHooks;
  knowledgeController: ReturnType<typeof createKnowledgeController>;
  changeController: ReturnType<typeof createChangeController>;
  agentController: ReturnType<typeof createAgentController>;
  deliveryController: ReturnType<typeof createDeliveryController>;
  broadcastPhraser: ReturnType<typeof createBroadcastPhraser>;
}) {
  const monitoringController = createMonitoringController(
    database,
    runtimeSecret,
    config.kabiroOrigin,
    (projectID) => hooks.onMonitoringTrigger(projectID),
  );
  const monitoringWorker = createMonitoringWorker(database, {
    mcp: platform.mcpConnections,
    code: knowledgeController,
    changes: changeController,
    agent: agentController,
    delivery: deliveryController,
    signingKey: runtimeSecret,
    modelSettings: platform.modelSettingsController,
    modelConnections: platform.modelConnections,
    modelAllowedOrigins: config.modelAllowedOrigins,
    broadcastPhraser,
  });
  hooks.registerMonitoringTrigger((projectID) => {
    void monitoringWorker.project(projectID).catch(reportFailure("Monitoring project run"));
  });
  const monitoringRoutes = createMonitoringRoutes(monitoringController);
  await Promise.all([monitoringWorker.recover(), runtime.accessRevocation.start()]);

  return {
    monitoringController,
    monitoringWorker,
    monitoringRoutes,
  };
}

/**
 * Wires external integration surfaces: voice transcription routes/stream,
 * external Kabiro MCP endpoint, and repository mirror controller.
 */
export function wireIntegrationSurfaces({
  config,
  database,
  runtimeSecret,
  platform,
  runtime,
  projectService,
  changeWriters,
  studio,
  topology,
  deployTargets,
  releases,
  tickets,
  setup,
}: {
  config: ServerConfig;
  database: Database;
  runtimeSecret: string;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  projectService: ReturnType<typeof createProjectService>;
  changeWriters: ReturnType<typeof createChangeWriterController>;
  studio?: ExternalMCPStudioPort | undefined;
  topology?: ExternalMCPTopologyPort | undefined;
  deployTargets?: ExternalMCPDeployTargetsPort | undefined;
  releases?: ExternalMCPReleasesPort | undefined;
  tickets?: ExternalMCPTicketsPort | undefined;
  setup?: ExternalMCPSetupPort | undefined;
}) {
  const { kabiroOrigin } = config;
  const { apiURL: forgeAPIURL, owner: forgeOwner, publicOrigin: forgePublicOrigin } = config.forge;

  const voiceRoutes = createVoiceRoutes({ config: config.voiceTranscription });
  const voiceStreamHandler = createVoiceStreamHandler({ config: config.voiceTranscription });
  const setupWithRepoScan = setup
    ? {
        ...setup,
        async listRepoPaths(_userID: string, projectID: string): Promise<string[]> {
          const [row] = await database.db
            .select({ repositoryUrl: project.repositoryUrl })
            .from(project)
            .where(eq(project.id, projectID))
            .limit(1);
          if (!row?.repositoryUrl) return [];
          const repository = forgeRepositoryFromURL(row.repositoryUrl);
          if (!repository) return [];
          const branch = await platform.forgeClient.getDefaultBranch(repository);
          const entries = await platform.forgeClient.listFiles(repository, branch.headSha);
          return entries.map((e) => e.path);
        },
      }
    : undefined;
  const externalMCP = createExternalKabiroMCP({
    database,
    kabiroAuth: platform.kabiroAuth,
    kabiroOrigin,
    workspaceSources: runtime.workspaceSources,
    workspaceCommands: runtime.workspaceCommands,
    runtimeController: runtime.runtimeController,
    workspaceSubmission: runtime.workspaceSubmission,
    runtimeHub: runtime.runtimeHub,
    projects: projectService,
    writers: changeWriters,
    ...(studio ? { studio } : {}),
    ...(topology ? { topology } : {}),
    ...(deployTargets ? { deployTargets } : {}),
    ...(releases ? { releases } : {}),
    ...(tickets ? { tickets } : {}),
    ...(setupWithRepoScan ? { setup: setupWithRepoScan } : {}),
  });
  const repositoryMirrors = createRepositoryMirrorController({
    database,
    forge: platform.forgeClient,
    apiURL: forgeAPIURL,
    publicURL: forgePublicOrigin,
    owner: forgeOwner,
    signingKey: runtimeSecret,
    allowedOrigins: config.gitImportOrigins,
    access: platform.accessController,
  });

  return {
    voiceRoutes,
    voiceStreamHandler,
    externalMCP,
    repositoryMirrors,
  };
}
