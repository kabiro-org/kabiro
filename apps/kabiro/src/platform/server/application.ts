import { kabiroSigningSecret } from "#auth/signing-secret";
import { createDatabase } from "#db/client";
import { createChangeController } from "../../coding/change/controller";
import { createTicketDocumentController } from "../../coding/change/document";
import { createTicketTrashController } from "../../coding/change/trash";
import { createDeliveryController } from "../../coding/delivery/controller";
import { createChangeIntegration } from "../../coding/delivery/integration";
import { configuredSubstrateInstallation } from "../../coding/runtime/substrate-workspaces";
import { CommandError } from "../../shared/command-error";
import { usageCatalogue } from "../usage/contract-rates";
import { readServerConfig } from "./config";
import { createReadInvalidationHub } from "./invalidation-hub";
import {
  createPlanningBroadcast,
  wireCodingAgent,
  wireOrchestratorTriggers,
  wireProjectAgent,
} from "./wiring-agents";
import { createWiringHooks } from "./wiring-hooks";
import { wireMonitoring } from "./wiring-integrations";
import { wireKnowledge, wireProjectLifecycle } from "./wiring-planning";
import { wirePlatform, wireRuntime } from "./wiring-runtime";
import { wireServerServices } from "./wiring-services";

export async function createKabiroApplication() {
  const config = readServerConfig();
  const nativeSetup = configuredSubstrateInstallation();
  if (!nativeSetup) throw new Error("Kabiro requires its Substrate installation configuration");

  const database = createDatabase();
  const readInvalidationHub = createReadInvalidationHub(database);
  void usageCatalogue.refresh();
  const runtimeSecret = kabiroSigningSecret();
  const hooks = createWiringHooks();

  const platform = await wirePlatform({ config, database, runtimeSecret, hooks });
  const runtime = await wireRuntime({
    config,
    database,
    runtimeSecret,
    nativeSetup,
    platform,
    hooks,
  });

  const { resolvePlanningModelRefIn, resolvePlanningConnection, broadcastPhraser } =
    createPlanningBroadcast({ database, platform });

  const protectChange = async (
    changeID: string,
    writers: readonly string[],
    unavailableMessage: string,
  ) => {
    if (!platform.forgeAccess) throw new CommandError("unavailable", unavailableMessage);
    await platform.forgeAccess.protectChange(changeID, writers);
  };

  const ticketDocuments = createTicketDocumentController(database, (tx, input) =>
    hooks.admitTechnical(tx, input),
  );
  const changeController = createChangeController(
    database,
    runtime.runtimeController,
    (changeID) => hooks.dispatchPendingCoding(changeID),
    // Native branch creation itself is a protected write. Only the existing
    // Kabiro control identity may create it; developers remain excluded.
    (changeID) =>
      protectChange(changeID, [config.forge.owner], "Forge protection is not configured"),
    platform.forgeClient,
  );
  await Promise.all([changeController.recover(), runtime.buildBrowserController.recover()]);

  const agentController = await wireCodingAgent({
    config,
    database,
    platform,
    runtime,
    hooks,
    broadcastPhraser,
  });

  const deliveryController = createDeliveryController(
    database,
    runtime.runtimeController,
    agentController,
    (changeID) => protectChange(changeID, [], "Forge branch retirement is not configured"),
    { client: platform.forgeClient, owner: config.forge.owner },
    createChangeIntegration(
      database,
      runtime.runtimeHub,
      agentController,
      runtime.runtimeController,
    ),
    { access: platform.accessController, broadcastPhraser },
  );
  const ticketTrash = createTicketTrashController(
    database,
    runtime.runtimeController,
    agentController,
    deliveryController,
  );
  const knowledgeController = wireKnowledge({ config, database, platform });
  await Promise.all([ticketTrash.recover(), knowledgeController.recover()]);

  const projectAgentController = await wireProjectAgent({
    config,
    database,
    platform,
    hooks,
    knowledgeController,
    agentController,
    broadcastPhraser,
  });
  const monitoring = await wireMonitoring({
    config,
    database,
    runtimeSecret,
    platform,
    runtime,
    hooks,
    knowledgeController,
    broadcastPhraser,
  });
  const { orchestratorTriggers, hookEvents } = wireOrchestratorTriggers({
    config,
    database,
    agentController,
    broadcastPhraser,
  });
  const lifecycle = await wireProjectLifecycle({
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

  const product = {
    ticketDocuments,
    changeController,
    agentController,
    deliveryController,
    ticketTrash,
    knowledgeController,
    projectAgentController,
    ...monitoring,
    ...lifecycle,
  };
  const services = await wireServerServices({
    config,
    database,
    platform,
    runtime,
    product,
    hooks,
  });

  return {
    ...platform,
    ...runtime,
    ...product,
    ...services,
    database,
    readInvalidationHub,
    readInvalidationRoutes: readInvalidationHub.handleRoute,
    kabiroHost: config.kabiroHost,
    kabiroPort: config.kabiroPort,
    kabiroOrigin: config.kabiroOrigin,
    startupID: config.startupID,
    forgeConfig: {
      apiURL: config.forge.apiURL,
      token: config.forge.token,
      owner: config.forge.owner,
      publicURL: config.forge.publicOrigin,
    },
    ...(config.helmRelease ? { helmRelease: config.helmRelease } : {}),
  };
}
export type KabiroApplication = Awaited<ReturnType<typeof createKabiroApplication>>;
