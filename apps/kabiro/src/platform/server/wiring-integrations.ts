import type { createDatabase } from "#db/client";
import type { createAgentController } from "../../agents/agent/controller";
import type { createBroadcastPhraser } from "../../agents/conversations/api";
import type { createChangeController } from "../../coding/change/controller";
import type { createDeliveryController } from "../../coding/delivery/controller";
import type { createChangeWriterController } from "../../coding/writer/writer-controller";
import { createExternalKabiroMCP } from "../../integrations/mcp/external";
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
}: {
  config: ServerConfig;
  database: Database;
  runtimeSecret: string;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  projectService: ReturnType<typeof createProjectService>;
  changeWriters: ReturnType<typeof createChangeWriterController>;
}) {
  const { kabiroOrigin } = config;
  const { apiURL: forgeAPIURL, owner: forgeOwner, publicOrigin: forgePublicOrigin } = config.forge;

  const voiceRoutes = createVoiceRoutes({ config: config.voiceTranscription });
  const voiceStreamHandler = createVoiceStreamHandler({ config: config.voiceTranscription });
  const externalMCP = createExternalKabiroMCP({
    database,
    kabiroAuth: platform.kabiroAuth,
    kabiroOrigin,
    workspaceSources: runtime.workspaceSources,
    workspaceSharing: runtime.workspaceSharing,
    workspaceCommands: runtime.workspaceCommands,
    workspaceFiles: runtime.workspaceFiles,
    runtimeController: runtime.runtimeController,
    workspaceCollaboration: runtime.workspaceCollaboration,
    runtimeAccess: runtime.runtimeAccess,
    workspaceSubmission: runtime.workspaceSubmission,
    runtimeHub: runtime.runtimeHub,
    projects: projectService,
    writers: changeWriters,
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
