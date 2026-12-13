import type { createDatabase, DatabaseTransaction } from "#db/client";
import { createAgentController } from "../../agents/agent/controller";
import {
  createOrchestratorTriggerRouter,
  ORCHESTRATOR_FORGE_EVENTS,
} from "../../agents/agent/triggers";
import { installationPlanningConnection } from "../../agents/models/resolver";
import { createProjectAgentController } from "../../agents/orchestrator/controller";
import { createAgentVoiceLiveHandler } from "../../agents/studio/agent-voice-live";
import { createProjectAgentsController } from "../../agents/studio/controller";
import { createProjectAgentRoutes } from "../../agents/studio/routes";
import { convertAttachment } from "../../planning/attachments/conversion";
import type { createKnowledgeController } from "../../planning/knowledge/controller";
import type { ServerConfig } from "./config";
import type { WiringHooks } from "./wiring-hooks";
import type { PlatformSubsystem, RuntimeSubsystem } from "./wiring-runtime";

type Database = ReturnType<typeof createDatabase>;

/**
 * Builds planning model resolution helpers.
 */
export function createPlanningBroadcast({
  platform,
}: {
  database?: Database;
  platform: PlatformSubsystem;
}) {
  const { modelSettingsController, modelConnections } = platform;

  const resolvePlanningModelRefIn = async (
    projectID: string,
    userID: string,
    tx: DatabaseTransaction,
  ) => {
    const modelID = await modelSettingsController.resolve("planning", tx, { projectID, userID });
    const reference = await modelConnections.reference("planning", tx);
    return {
      modelID,
      connectionID: reference?.connectionID ?? null,
      connectionVersion: reference?.version ?? null,
    };
  };

  const resolvePlanningConnection = (reference: {
    connectionID: string | null;
    connectionVersion: number | null;
  }) =>
    reference.connectionID && reference.connectionVersion
      ? modelConnections.resolve(reference.connectionID, reference.connectionVersion)
      : installationPlanningConnection();

  return {
    resolvePlanningModelRefIn,
    resolvePlanningConnection,
  };
}

/**
 * Wires the coding agent controller, binds its runtime/coding hooks, and runs recovery.
 */
export async function wireCodingAgent({
  config,
  database,
  platform,
  runtime,
  hooks,
}: {
  config: ServerConfig;
  database: Database;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  hooks: WiringHooks;
}) {
  const agentController = createAgentController(
    database,
    runtime.runtimeHub,
    runtime.runtimeController,
    runtime.buildBrowserController,
    {
      settings: platform.modelSettingsController,
      connections: platform.modelConnections,
      allowedOrigins: config.modelAllowedOrigins,
    },
  );

  hooks.registerAgent({
    stopCoding: (changeID) => agentController.stop(changeID),
    onRuntimeActivity: () => agentController.runtimeActivityChanged(),
    onRuntimeReady: async (attemptID) => {
      await agentController.recoverRuntimeWork(attemptID);
      await agentController.dispatchRuntimePending(attemptID);
    },
    dispatchPendingCoding: (changeID) => agentController.dispatchPending(changeID),
  });
  await agentController.recover();

  return agentController;
}

/**
 * Wires the project planning/orchestrator agent controller, binds technical
 * admission hooks, and runs recovery.
 */
export async function wireProjectAgent({
  config,
  database,
  platform,
  hooks,
  knowledgeController,
  agentController,
}: {
  config: ServerConfig;
  database: Database;
  platform: PlatformSubsystem;
  hooks: WiringHooks;
  knowledgeController: ReturnType<typeof createKnowledgeController>;
  agentController: ReturnType<typeof createAgentController>;
}) {
  const projectAgentController = createProjectAgentController(
    database,
    knowledgeController,
    platform.mcpConnections,
    (conversationID, contextID) => agentController.retainedMessages(conversationID, contextID),
    {
      access: platform.accessController,
      modelSettings: platform.modelSettingsController,
      modelConnections: platform.modelConnections,
      modelAllowedOrigins: config.modelAllowedOrigins,
      coordinator: {
        promptWorker: (changeID, text, userID, commandID) =>
          agentController.prompt(changeID, text, userID, commandID),
        stopWorker: (changeID) => agentController.stop(changeID),
      },
    },
  );

  hooks.registerAdmitTechnical((tx, input) => projectAgentController.admitTechnicalIn(tx, input));
  await projectAgentController.recover();

  return projectAgentController;
}

/**
 * Wires the orchestrator trigger router for Forge repository events.
 */
export function wireOrchestratorTriggers({
  config,
  database,
  agentController,
}: {
  config: ServerConfig;
  database: Database;
  agentController: ReturnType<typeof createAgentController>;
}) {
  const orchestratorTriggers = createOrchestratorTriggerRouter({
    database,
    forgeOwner: config.forge.owner,
    promptWorker: (changeID, text, userID, commandID) =>
      agentController.prompt(changeID, text, userID, commandID),
  });

  return {
    orchestratorTriggers,
    hookEvents: ORCHESTRATOR_FORGE_EVENTS,
  };
}

/**
 * Wires Agents Studio controller and routes.
 */
export function wireProjectAgentStudio({
  config,
  database,
  platform,
  runtime,
}: {
  config: ServerConfig;
  database: Database;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
}) {
  const projectAgentsController = createProjectAgentsController({
    database,
    forge: platform.forgeClient,
    forgeOwner: config.forge.owner,
    modelSettings: platform.modelSettingsController,
    modelConnections: platform.modelConnections,
    convertDocument: convertAttachment,
    workspaceCommands: runtime.workspaceCommands,
    runtimeHub: runtime.runtimeHub,
  });
  const projectAgentRoutes = createProjectAgentRoutes(projectAgentsController);
  const agentVoiceLiveHandler = createAgentVoiceLiveHandler({
    database,
    environmentSecrets: platform.environmentSecrets,
    modelConnections: platform.modelConnections,
  });

  return {
    projectAgentsController,
    projectAgentRoutes,
    agentVoiceLiveHandler,
  };
}
