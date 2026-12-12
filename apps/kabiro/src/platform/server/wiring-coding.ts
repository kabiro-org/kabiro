import type { createDatabase } from "#db/client";
import type { createAgentController } from "../../agents/agent/controller";
import type { createBroadcastPhraser } from "../../agents/conversations/api";
import { createChangeController } from "../../coding/change/controller";
import { createTicketDocumentController } from "../../coding/change/document";
import { createTicketTrashController } from "../../coding/change/trash";
import { createDeliveryController } from "../../coding/delivery/controller";
import { createChangeIntegration } from "../../coding/delivery/integration";
import { createSystemTopologyController } from "../../coding/system-topology/controller";
import { CommandError } from "../../shared/command-error";
import type { ServerConfig } from "./config";
import type { WiringHooks } from "./wiring-hooks";
import type { PlatformSubsystem, RuntimeSubsystem } from "./wiring-runtime";

type Database = ReturnType<typeof createDatabase>;
type ProtectChange = (
  changeID: string,
  writers: readonly string[],
  unavailableMessage: string,
) => Promise<void>;

/**
 * Wires foundational coding workflows: ticket documents, change controller,
 * and build browser recovery.
 */
export async function wireCodingFoundation({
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
  const { owner: forgeOwner } = config.forge;
  const { forgeClient, forgeAccess } = platform;
  const { runtimeController, buildBrowserController } = runtime;

  const protectChange: ProtectChange = async (changeID, writers, unavailableMessage) => {
    if (!forgeAccess) throw new CommandError("unavailable", unavailableMessage);
    await forgeAccess.protectChange(changeID, writers);
  };

  const ticketDocuments = createTicketDocumentController(database, (tx, input) =>
    hooks.admitTechnical(tx, input),
  );

  const changeController = createChangeController(
    database,
    runtimeController,
    (changeID) => hooks.dispatchPendingCoding(changeID),
    // Native branch creation itself is a protected write. Only the existing
    // Kabiro control identity may create it; developers remain excluded.
    (changeID) => protectChange(changeID, [forgeOwner], "Forge protection is not configured"),
    forgeClient,
  );
  await Promise.all([changeController.recover(), buildBrowserController.recover()]);

  return {
    protectChange,
    ticketDocuments,
    changeController,
  };
}

/**
 * Wires delivery and ticket trash controllers after the coding agent is ready.
 */
export function wireDeliveryAndTrash({
  config,
  database,
  platform,
  runtime,
  agentController,
  broadcastPhraser,
  protectChange,
}: {
  config: ServerConfig;
  database: Database;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  agentController: ReturnType<typeof createAgentController>;
  broadcastPhraser: ReturnType<typeof createBroadcastPhraser>;
  protectChange: ProtectChange;
}) {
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

  return {
    deliveryController,
    ticketTrash,
  };
}

/**
 * Wires coding surface controllers used by external-facing service endpoints:
 * system topology.
 */
export function wireCodingSurfaces({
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
  const { owner: forgeOwner } = config.forge;

  const systemTopologyController = createSystemTopologyController({
    database,
    forge: platform.forgeClient,
    forgeOwner,
    mcpConnections: platform.mcpConnections,
    runtimeHub: runtime.runtimeHub,
  });

  return {
    systemTopologyController,
  };
}
