import type { createDatabase } from "#db/client";
import type { createAgentController } from "../../agents/agent/controller";
import type { createBroadcastPhraser } from "../../agents/conversations/api";
import { createChangeController } from "../../coding/change/controller";
import { createTicketDocumentController } from "../../coding/change/document";
import { createTicketTrashController } from "../../coding/change/trash";
import { createDeliveryController } from "../../coding/delivery/controller";
import { createChangeIntegration } from "../../coding/delivery/integration";
import { createDeployTargetsController } from "../../coding/deploy-targets/controller";
import { createKabiroDeployOidcIssuer } from "../../coding/deploy-targets/oidc";
import { createOpenBaoDeployOidcKeyStore } from "../../coding/deploy-targets/openbao";
import { createSystemTopologyController } from "../../coding/system-topology/controller";
import { createChangeWriterController } from "../../coding/writer/writer-controller";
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
 * build browser recovery, and change writer authority with its hook binding.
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
  const { runtimeController, buildBrowserController, workspaceSources } = runtime;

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

  const changeWriters = createChangeWriterController({
    database,
    runtime: runtimeController,
    stopAgent: (changeID) => hooks.stopAgent(changeID),
    agentUsername: forgeOwner,
    fenceSource: workspaceSources.fenceChange,
    protect: (changeID, writers) =>
      protectChange(changeID, writers, "Forge writing authority is not configured"),
  });
  hooks.registerWriterAccess(changeWriters);

  return {
    protectChange,
    ticketDocuments,
    changeController,
    changeWriters,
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
 * system topology, deploy OIDC issuer, and deploy targets.
 */
export function wireCodingSurfaces({
  config,
  database,
  runtimeSecret,
  platform,
  runtime,
  ensureDefaultOtelHook,
}: {
  config: ServerConfig;
  database: Database;
  runtimeSecret: string;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  ensureDefaultOtelHook: Parameters<
    typeof createDeployTargetsController
  >[0]["ensureDefaultOtelHook"];
}) {
  const { kabiroOrigin } = config;
  const {
    owner: forgeOwner,
    transportOrigin: forgeTransportOrigin,
    publicOrigin: forgePublicOrigin,
  } = config.forge;

  const systemTopologyController = createSystemTopologyController({
    database,
    forge: platform.forgeClient,
    forgeOwner,
    mcpConnections: platform.mcpConnections,
    runtimeHub: runtime.runtimeHub,
  });

  const deployOidcIssuer = createKabiroDeployOidcIssuer({
    kabiroOrigin,
    keyStore: createOpenBaoDeployOidcKeyStore(),
  });

  const deployTargetsController = createDeployTargetsController({
    database,
    forge: platform.forgeClient,
    forgeOwner,
    forgeTransportOrigin,
    forgePublicOrigin,
    kabiroOrigin,
    runtimeSecret,
    oidcIssuer: deployOidcIssuer,
    ensureDefaultOtelHook,
    resolveRegistryPullCredential: (projectID, userID) =>
      runtime.releaseController.resolvePackagePullCredential(projectID, userID),
  });

  return {
    systemTopologyController,
    deployOidcIssuer,
    deployTargetsController,
  };
}
