import type { createDatabase } from "#db/client";
import type { ServerConfig } from "./config";
import {
  createPlanningBroadcast,
  wireCodingAgent,
  wireOrchestratorTriggers,
  wireProjectAgent,
} from "./wiring-agents";
import { wireCodingFoundation, wireDeliveryAndTrash } from "./wiring-coding";
import type { WiringHooks } from "./wiring-hooks";
import { wireMonitoring } from "./wiring-integrations";
import { wireKnowledge, wireProjectLifecycle } from "./wiring-planning";
import type { PlatformSubsystem, RuntimeSubsystem } from "./wiring-runtime";
import { wireServerServices } from "./wiring-services";

export type ProductWiringInput = {
  config: ServerConfig;
  database: ReturnType<typeof createDatabase>;
  runtimeSecret: string;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  hooks: WiringHooks;
};

/**
 * Wires product workflows: changes, writers, coding agent, delivery, knowledge,
 * project planning agent, monitoring, project setup/readiness and registration,
 * completing all cross-subsystem hook bindings and recovery in exact startup order.
 */
export async function wireProduct({
  config,
  database,
  runtimeSecret,
  platform,
  runtime,
  hooks,
}: ProductWiringInput) {
  const { resolvePlanningModelRefIn, resolvePlanningConnection, broadcastPhraser } =
    createPlanningBroadcast({ database, platform });

  const { protectChange, ticketDocuments, changeController, changeWriters } =
    await wireCodingFoundation({ config, database, platform, runtime, hooks });

  const agentController = await wireCodingAgent({
    config,
    database,
    platform,
    runtime,
    hooks,
    changeWriters,
    broadcastPhraser,
  });

  const { deliveryController, ticketTrash } = wireDeliveryAndTrash({
    config,
    database,
    platform,
    runtime,
    agentController,
    broadcastPhraser,
    protectChange,
  });
  const knowledgeController = wireKnowledge({ config, database, platform });
  await Promise.all([
    ticketTrash.recover(),
    deliveryController.recover(),
    knowledgeController.recover(),
  ]);

  const projectAgentController = await wireProjectAgent({
    config,
    database,
    platform,
    hooks,
    knowledgeController,
    agentController,
    broadcastPhraser,
  });

  const { monitoringController, monitoringWorker, monitoringRoutes } = await wireMonitoring({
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
  });

  const { orchestratorTriggers, hookEvents } = wireOrchestratorTriggers({
    config,
    database,
    agentController,
    broadcastPhraser,
  });

  const { wikiSourceUpdates, setupReadiness, setupInspection, projectSetup, projectService } =
    await wireProjectLifecycle({
      config,
      database,
      runtimeSecret,
      platform,
      runtime,
      hooks,
      knowledgeController,
      hookEvents,
      onRepositoryEvent: (event) => orchestratorTriggers.handleForgeEvent(event),
      resolvePlanningModelRefIn,
      resolvePlanningConnection,
    });

  return {
    ticketDocuments,
    changeController,
    changeWriters,
    agentController,
    deliveryController,
    ticketTrash,
    knowledgeController,
    projectAgentController,
    monitoringController,
    monitoringWorker,
    monitoringRoutes,
    wikiSourceUpdates,
    projectService,
    setupReadiness,
    projectSetup,
    setupInspection,
  };
}

type ProductSubsystem = Awaited<ReturnType<typeof wireProduct>>;

export type ServicesWiringInput = {
  config: ServerConfig;
  database: ReturnType<typeof createDatabase>;
  runtimeSecret: string;
  planningCacheEpoch?: string;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  product: ProductSubsystem;
  hooks?: WiringHooks;
};

/**
 * Wires external-facing service surfaces: bootstrap, external Kabiro MCP,
 * compiled server-function RPC endpoint, and static client assets.
 */
export async function wireServices(input: ServicesWiringInput) {
  return wireServerServices(input);
}
