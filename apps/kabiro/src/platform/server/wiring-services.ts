import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { createDatabase } from "#db/client";
import { createAgentService } from "../../agents/agent/service";
import { createConversationService } from "../../agents/orchestrator/service";
import { createBootstrapService } from "../../app/bootstrap/service";
import { createTicketService } from "../../coding/change/service";
import { createDeliveryService } from "../../coding/delivery/controller";
import { createReviewService } from "../../coding/review/controller";
import { createRuntimeService } from "../../coding/runtime/service";
import { createWorkspaceService } from "../../coding/workspace/service";
import { createMCPService } from "../../integrations/mcp/connections";
import { createMonitoringService } from "../../integrations/monitoring/controller";
import { createPlanningService } from "../../planning/board/service";
import { createInboxService } from "../../planning/inbox/service";
import { createKnowledgeService } from "../../planning/knowledge/controller";
import { installationInMaintenance } from "../installation/maintenance";
import { createServerFunctionEndpoint } from "../server-functions/endpoint";
import { createSetupService } from "../setup/service";
import { kabiroBuildDirectory } from "./build-directory";
import type { ServerConfig } from "./config";
import { createPageHint, createStaticAssets } from "./static-assets";
import {
  type wireCodingAgent,
  type wireProjectAgent,
  wireProjectAgentStudio,
} from "./wiring-agents";
import {
  type wireCodingFoundation,
  wireCodingSurfaces,
  type wireDeliveryAndTrash,
} from "./wiring-coding";
import type { WiringHooks } from "./wiring-hooks";
import { wireIntegrationSurfaces, type wireMonitoring } from "./wiring-integrations";
import type { wireKnowledge, wireProjectLifecycle } from "./wiring-planning";
import type { PlatformSubsystem, RuntimeSubsystem } from "./wiring-runtime";

type ProductServices = Pick<
  Awaited<ReturnType<typeof wireCodingFoundation>>,
  "ticketDocuments" | "changeController"
> &
  ReturnType<typeof wireDeliveryAndTrash> & {
    agentController: Awaited<ReturnType<typeof wireCodingAgent>>;
    projectAgentController: Awaited<ReturnType<typeof wireProjectAgent>>;
    knowledgeController: ReturnType<typeof wireKnowledge>;
  } & Pick<Awaited<ReturnType<typeof wireMonitoring>>, "monitoringController"> &
  Pick<
    Awaited<ReturnType<typeof wireProjectLifecycle>>,
    "projectService" | "setupReadiness" | "projectSetup" | "setupInspection"
  >;

export const HTML_DOCUMENT_CSP = "frame-ancestors 'none'; base-uri 'self'; object-src 'none'";

export function applyHtmlDocumentSecurityHeaders(
  response: Response,
  kabiroOrigin: string,
  pageHint?: string,
): Response {
  response.headers.set("cache-control", "no-store");
  response.headers.set("x-content-type-options", "nosniff");
  response.headers.set("x-frame-options", "DENY");
  response.headers.set("referrer-policy", "strict-origin-when-cross-origin");
  response.headers.set("content-security-policy", HTML_DOCUMENT_CSP);
  try {
    if (new URL(kabiroOrigin).protocol === "https:") {
      response.headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
    }
  } catch {
    // Ignore malformed origins; never emit HSTS on non-HTTPS origins.
  }
  if (pageHint) response.headers.append("link", pageHint);
  return response;
}

type RevocableAgentVoiceLiveHandler = {
  revokeUser?: (userID: string) => void;
  sweep?: (
    isAuthorized: (data: {
      userID: string;
      sessionID?: string;
      projectID?: string;
      agentID?: string;
    }) => Promise<boolean>,
  ) => Promise<void>;
};

/**
 * Wires external-facing service surfaces: bootstrap, external Kabiro MCP,
 * compiled server-function RPC endpoint, and static client assets.
 */
export async function wireServerServices({
  config,
  database,
  runtimeSecret,
  planningCacheEpoch,
  platform,
  runtime,
  product,
  hooks,
}: {
  config: ServerConfig;
  database: ReturnType<typeof createDatabase>;
  runtimeSecret: string;
  planningCacheEpoch?: string;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  product: ProductServices;
  hooks?: WiringHooks;
}) {
  const { kabiroOrigin } = config;
  const { transportOrigin: forgeTransportOrigin, publicOrigin: forgePublicOrigin } = config.forge;

  const { projectAgentsController, projectAgentRoutes, agentVoiceLiveHandler } =
    wireProjectAgentStudio({
      config,
      database,
      platform,
      runtime,
    });

  const { systemTopologyController, deployOidcIssuer, deployTargetsController } =
    wireCodingSurfaces({
      config,
      database,
      runtimeSecret,
      platform,
      runtime,
      ensureDefaultOtelHook: (projectID, userID) =>
        product.monitoringController.ensureDefaultOtelHook(projectID, userID),
    });

  const ticketService = createTicketService({
    database,
    access: platform.accessController,
    documents: product.ticketDocuments,
    trash: product.ticketTrash,
    changes: product.changeController,
    agent: product.agentController,
    planning: product.projectAgentController,
  });

  const setupService = createSetupService({
    database,
    drafts: product.projectSetup,
    inspection: product.setupInspection,
    readiness: product.setupReadiness,
    access: platform.accessController,
  });

  const { voiceRoutes, voiceStreamHandler, externalMCP, repositoryMirrors } =
    wireIntegrationSurfaces({
      config,
      database,
      platform,
      runtime,
      projectService: product.projectService,
      studio: projectAgentsController,
      topology: systemTopologyController,
      deployTargets: deployTargetsController,
      releases: runtime.releaseController,
      tickets: ticketService,
      setup: setupService,
    });

  const revocableAgentVoiceLive = agentVoiceLiveHandler as typeof agentVoiceLiveHandler &
    RevocableAgentVoiceLiveHandler;
  const sweepVoiceStreams = async () => {
    await Promise.allSettled([
      voiceStreamHandler.sweep((data) =>
        runtime.isActiveSessionAuthorized(data.userID, data.sessionID),
      ),
      revocableAgentVoiceLive?.sweep?.(async (data) => {
        if (!(await runtime.isActiveSessionAuthorized(data.userID, data.sessionID))) return false;
        if (data.projectID && data.agentID) {
          const allowed = await agentVoiceLiveHandler.authorizeUpgrade(
            data.userID,
            data.projectID,
            data.agentID,
          );
          return allowed.ok;
        }
        return true;
      }),
    ]);
  };
  hooks?.registerVoiceRevocation((userID) => {
    voiceStreamHandler.revokeUser(userID);
    revocableAgentVoiceLive?.revokeUser?.(userID);
  });
  hooks?.registerSessionInvalidation(sweepVoiceStreams);

  const buildDirectory = kabiroBuildDirectory();
  const bootstrapService = createBootstrapService({
    policy: () => platform.kabiroAuth.policy,
    preference: platform.uiPreferenceController.get,
    signingKey: runtimeSecret,
    ...(planningCacheEpoch ? { planningCacheEpoch } : {}),
    forgeOrigins: { browser: forgePublicOrigin, transport: forgeTransportOrigin },
    async modelAvailability() {
      return Boolean(
        config.fallbackModelConfigured ||
          (await database.client.begin((tx) => platform.modelConnections.reference("build", tx))),
      );
    },
  });

  const serverFunctionEntry = pathToFileURL(resolve(buildDirectory, "server/entry.js")).href;
  const serverFunctions: typeof import("../../start-server") = await import(serverFunctionEntry);
  const serverFunctionEndpoint = createServerFunctionEndpoint({
    origin: kabiroOrigin,
    session: platform.requireSession,
    services: {
      repositoryMirrors,
      learning: platform.learningService,
      inbox: createInboxService(database),
      planning: createPlanningService(database, platform.accessController),
      releases: runtime.releaseController,
      projects: product.projectService,
      delivery: createDeliveryService({
        access: platform.accessController,
        controller: product.deliveryController,
      }),
      runtime: createRuntimeService({
        database,
        access: platform.accessController,
        changes: product.changeController,
        runtime: runtime.runtimeController,
        previews: runtime.projectAppPreviews,
        closeBrowser: (id) => runtime.buildBrowserController.closeChange(id),
        cancelDelivery: (id) => product.deliveryController.cancel(id),
        revokeAttempt: (id) => runtime.runtimeAccess.revokeAttempt(id),
        suspendAttempt: (id) => runtime.runtimeHub.suspend(id),
      }),
      agent: createAgentService({
        access: platform.accessController,
        controller: product.agentController,
      }),
      conversations: createConversationService({
        access: platform.accessController,
        controller: product.projectAgentController,
      }),
      projectAgents: projectAgentsController,
      systemTopology: systemTopologyController,
      deployTargets: deployTargetsController,
      tickets: ticketService,
      usage: platform.usageService,
      models: platform.modelService,
      environments: platform.environmentController,
      access: runtime.accessService,
      sshKeys: runtime.userSSHKeys,
      sshGateway: runtime.workspaceSSHGateway,
      bootstrap: bootstrapService,
      desktopState: platform.desktopStateController,
      setup: setupService,
      skills: platform.skillService,
      mcp: createMCPService(platform.mcpConnections),
      monitoring: createMonitoringService(product.monitoringController, platform.accessController),
      review: createReviewService({
        controller: runtime.visualReview,
        access: platform.accessController,
        admit: (changeID, userID, tx, text, commandID) =>
          product.agentController.admitPromptIn(tx, changeID, userID, text, commandID),
        dispatchPending: (changeID) => product.agentController.dispatchPending(changeID),
      }),
      attachments: runtime.attachmentStore,
      workspaces: createWorkspaceService({
        sources: runtime.workspaceSources,
        editors: runtime.developerEditors,
        revokeEditor: (userID) => runtime.developerIDEEdge.revokeUser(userID),
        personalCoding: runtime.personalCoding,
      }),
      knowledge: createKnowledgeService({
        controller: product.knowledgeController,
        access: platform.accessController,
        observeRetry: (projectID, userID, generationID) =>
          product.setupReadiness.observeWikiRetry(projectID, userID, generationID),
      }),
    },
    maintenance: () =>
      config.helmRelease ? installationInMaintenance(database) : Promise.resolve(false),
    requireFresh: (request) => platform.kabiroAuth.requireFresh(request),
    handle: async (request, options) => serverFunctions.default.fetch(request, options),
    publicFunctionIDs: serverFunctions.publicFunctionIDs,
    functionIDs: serverFunctions.functionIDs,
  });

  const clientDirectory = resolve(buildDirectory, "client");
  const pageHint = createPageHint(clientDirectory);
  const staticAssets = createStaticAssets(clientDirectory, async (request) => {
    const response = await serverFunctions.default.fetch(request, { context: {} });
    return applyHtmlDocumentSecurityHeaders(response, kabiroOrigin, pageHint);
  });

  return {
    deployOidcIssuer,
    deployTargetsController,
    externalMCP,
    projectAgentRoutes,
    agentVoiceLiveHandler,
    serverFunctionEndpoint,
    staticAssets,
    startFetch: serverFunctions.default.fetch,
    voiceRoutes,
    voiceStreamHandler,
    sweepVoiceStreams,
  };
}
