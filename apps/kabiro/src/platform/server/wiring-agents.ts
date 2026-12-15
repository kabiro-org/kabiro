import type { createDatabase } from "#db/client";
import { createAgentController } from "../../agents/agent/controller";
import {
  createOrchestratorTriggerRouter,
  ORCHESTRATOR_FORGE_EVENTS,
} from "../../agents/agent/triggers";
import { configureDefaultTurnMcpBinding, type TurnMcpBinding } from "../../agents/agent/turn-store";
import { createProjectAgentController } from "../../agents/orchestrator/controller";
import { createProjectAgentsController } from "../../agents/studio/controller";
import { createProjectAgentRoutes } from "../../agents/studio/routes";
import { createMCPLibrary } from "../../integrations/mcp/library-service";
import { inputTicketAssignmentsIn } from "../../integrations/monitoring/authority";
import { createAgentVoiceLiveHandler } from "../../integrations/voice/api";
import { convertAttachment } from "../../planning/attachments/conversion";
import type { createKnowledgeController } from "../../planning/knowledge/controller";
import type { ServerConfig } from "./config";
import type { WiringHooks } from "./wiring-hooks";
import type { PlatformSubsystem, RuntimeSubsystem } from "./wiring-runtime";

type Database = ReturnType<typeof createDatabase>;

const turnMcpBinding: TurnMcpBinding = {
  admitMcpIn: (database, transaction, turnId, projectId, userId, role, personal) =>
    createMCPLibrary(database).admitIn(transaction, turnId, projectId, userId, role, personal),
  inputTicketAssignmentsIn,
};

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
  configureDefaultTurnMcpBinding(turnMcpBinding);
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
    turnMcpBinding,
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
  configureDefaultTurnMcpBinding(turnMcpBinding);
  const projectAgentController = createProjectAgentController(
    database,
    knowledgeController,
    platform.mcpConnections,
    (cid, ctx) => agentController.retainedMessages(cid, ctx),
    {
      access: platform.accessController,
      modelSettings: platform.modelSettingsController,
      modelConnections: platform.modelConnections,
      modelAllowedOrigins: config.modelAllowedOrigins,
      forge: platform.forgeClient,
      forgeOrigin: {
        apiURL: config.forge.apiURL,
        owner: config.forge.owner,
        ...(config.forge.publicOrigin ? { publicURL: config.forge.publicOrigin } : {}),
      },
      coordinator: {
        promptWorker: (cid, text, uid, cmd) => agentController.prompt(cid, text, uid, cmd),
        stopWorker: (cid) => agentController.stop(cid),
      },
    },
  );
  hooks.registerAdmitTechnical((tx, input) => projectAgentController.admitTechnicalIn(tx, input));
  await projectAgentController.recover();
  return projectAgentController;
}

export function wireOrchestratorTriggers({
  config,
  database,
  agentController,
}: {
  config: ServerConfig;
  database: Database;
  agentController: ReturnType<typeof createAgentController>;
}) {
  return {
    orchestratorTriggers: createOrchestratorTriggerRouter({
      database,
      forgeOwner: config.forge.owner,
      promptWorker: (cid, text, uid, cmd) => agentController.prompt(cid, text, uid, cmd),
    }),
    hookEvents: ORCHESTRATOR_FORGE_EVENTS,
  };
}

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
    environmentSecrets: platform.environmentSecrets,
  });
  return {
    projectAgentsController,
    projectAgentRoutes: createProjectAgentRoutes(projectAgentsController),
    agentVoiceLiveHandler: createAgentVoiceLiveHandler({
      runtimeHub: runtime.runtimeHub,
      resolveVoiceTarget: (userID, projectID, agentSlug) =>
        projectAgentsController.resolveVoiceTarget(userID, projectID, agentSlug),
    }),
  };
}
