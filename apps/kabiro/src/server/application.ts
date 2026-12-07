import { kabiroSigningSecret } from "#auth/signing-secret";
import { createDatabase } from "#db/client";
import { configuredSubstrateInstallation } from "../runtime/substrate-workspaces";
import { usageCatalogue } from "../usage/rates";
import { createReadInvalidationHub } from "../zero/invalidation-hub";
import { readServerConfig } from "./config";
import { createWiringHooks } from "./wiring-hooks";
import { wirePlatform } from "./wiring-platform";
import { wireProduct } from "./wiring-product";
import { wireRuntime } from "./wiring-runtime";
import { wireServices } from "./wiring-services";

export async function createKabiroApplication() {
  const config = readServerConfig();
  const nativeSetup = configuredSubstrateInstallation();
  if (!nativeSetup) throw new Error("Kabiro requires its Substrate installation configuration");

  const database = createDatabase();
  const readInvalidationHub = createReadInvalidationHub(database);
  void usageCatalogue.refresh();
  const runtimeSecret = kabiroSigningSecret();
  const hooks = createWiringHooks();

  const platform = await wirePlatform({ config, database, runtimeSecret });
  const runtime = await wireRuntime({
    config,
    database,
    runtimeSecret,
    nativeSetup,
    platform,
    hooks,
  });
  const product = await wireProduct({
    config,
    database,
    runtimeSecret,
    platform,
    runtime,
    hooks,
  });
  const services = await wireServices({
    config,
    database,
    runtimeSecret,
    ...(config.planningCacheEpoch ? { planningCacheEpoch: config.planningCacheEpoch } : {}),
    platform,
    runtime,
    product,
  });

  return {
    accessController: platform.accessController,
    agentController: product.agentController,
    attachmentRoutes: runtime.attachmentRoutes,
    attachmentStore: runtime.attachmentStore,
    buildBrowserController: runtime.buildBrowserController,
    buildBrowserEndpoint: runtime.buildBrowserEndpoint,
    database,
    demandRuntime: runtime.demandRuntime,
    developerEditors: runtime.developerEditors,
    developerIDEEdge: runtime.developerIDEEdge,
    deliveryController: product.deliveryController,
    environmentController: platform.environmentController,
    environmentSecrets: platform.environmentSecrets,
    kabiroAuth: platform.kabiroAuth,
    kabiroHost: config.kabiroHost,
    kabiroPort: config.kabiroPort,
    kabiroOrigin: config.kabiroOrigin,
    forgeConfig: {
      apiURL: config.forge.apiURL,
      token: config.forge.token,
      owner: config.forge.owner,
      publicURL: config.forge.publicOrigin,
    },
    ...(config.helmRelease ? { helmRelease: config.helmRelease } : {}),
    forgeIdentityRoutes: runtime.forgeIdentityRoutes,
    idleCompute: runtime.idleCompute,
    implementationOrders: product.implementationOrders,
    knowledgeController: product.knowledgeController,
    learningWorker: platform.learningWorker,
    mcpConnections: platform.mcpConnections,
    mcpOAuthCallback: platform.mcpOAuthCallback,
    mcpSourceEndpoint: runtime.mcpSourceEndpoint,
    deployOidcIssuer: services.deployOidcIssuer,
    deployTargetsController: services.deployTargetsController,
    externalMCP: services.externalMCP,
    userSSHKeys: runtime.userSSHKeys,
    workspaceTransferRoutes: runtime.workspaceTransferRoutes,
    workspaceSSHGateway: runtime.workspaceSSHGateway,
    monitoringRoutes: product.monitoringRoutes,
    monitoringWorker: product.monitoringWorker,
    observeRecoveredRuntimes: runtime.observeRecoveredRuntimes,
    planningCacheURL: config.planningCacheURL,
    projectAgentController: product.projectAgentController,
    projectAgentRoutes: services.projectAgentRoutes,
    projectSetup: product.projectSetup,
    readInvalidationHub,
    readInvalidationRoutes: readInvalidationHub.handleRoute,
    setupReadiness: product.setupReadiness,
    relayModel: runtime.relayModel,
    releaseController: runtime.releaseController,
    requireSession: platform.requireSession,
    reviewMedia: runtime.reviewMedia,
    reviewMediaRoutes: runtime.reviewMediaRoutes,
    desktopVncHandler: runtime.desktopVncHandler,
    runtimeAccess: runtime.runtimeAccess,
    runtimeController: runtime.runtimeController,
    runtimeEnvironmentEndpoint: runtime.runtimeEnvironmentEndpoint,
    runtimeHub: runtime.runtimeHub,
    runtimeReady: runtime.runtimeReady,
    sameRuntimeOrigin: runtime.sameRuntimeOrigin,
    serverFunctionEndpoint: services.serverFunctionEndpoint,
    sourceProtocol: runtime.sourceProtocol,
    startupID: config.startupID,
    staticAssets: services.staticAssets,
    startFetch: services.startFetch,
    voiceRoutes: services.voiceRoutes,
    voiceStreamHandler: services.voiceStreamHandler,
    wikiSourceUpdates: product.wikiSourceUpdates,
    workspaceSources: runtime.workspaceSources,
    workspaceSharing: runtime.workspaceSharing,
    workspaceCommands: runtime.workspaceCommands,
    accessRevocation: runtime.accessRevocation,
    workspaceCollaboration: runtime.workspaceCollaboration,
    workspaceSubmission: runtime.workspaceSubmission,
    workspaceFiles: runtime.workspaceFiles,
  };
}
export type KabiroApplication = Awaited<ReturnType<typeof createKabiroApplication>>;
