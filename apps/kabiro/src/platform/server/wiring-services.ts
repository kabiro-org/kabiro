import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { createDatabase } from "#db/client";
import { createAgentService } from "../../agents/agent/service";
import { createConversationService } from "../../agents/orchestrator/service";
import { createBootstrapService } from "../../app/bootstrap/service";
import type { createChangeController } from "../../coding/change/controller";
import type { createTicketDocumentController } from "../../coding/change/document";
import { createTicketService } from "../../coding/change/service";
import type { createTicketTrashController } from "../../coding/change/trash";
import {
  type createDeliveryController,
  createDeliveryService,
} from "../../coding/delivery/controller";
import { createReviewService } from "../../coding/review/controller";
import { createRuntimeService } from "../../coding/runtime/api";
import { createSystemTopologyController } from "../../coding/system-topology/controller";
import { createWorkspaceService } from "../../coding/workspace/api";
import { createMCPService } from "../../integrations/mcp/connections";
import { createMonitoringService } from "../../integrations/monitoring/controller";
import { createPlanningService } from "../../planning/board/service";
import { createInboxService } from "../../planning/inbox/service";
import { createKnowledgeService } from "../../planning/knowledge/controller";
import { installationInMaintenance } from "../installation/maintenance";
import {
  createKabiroContextBuilder,
  createServerFunctionEndpoint,
} from "../server-functions/endpoint";
import { createSetupService } from "../setup/service";
import { kabiroBuildDirectory } from "./build-directory";
import type { ServerConfig } from "./config";
import { createPageHint, createStaticAssets } from "./static-assets";
import {
  type wireCodingAgent,
  type wireProjectAgent,
  wireProjectAgentStudio,
} from "./wiring-agents";
import type { WiringHooks } from "./wiring-hooks";
import { wireIntegrationSurfaces, type wireMonitoring } from "./wiring-integrations";
import type { wireKnowledge, wireProjectLifecycle } from "./wiring-planning";
import type { PlatformSubsystem, RuntimeSubsystem } from "./wiring-runtime";

export type ProductServices = {
  ticketDocuments: ReturnType<typeof createTicketDocumentController>;
  changeController: ReturnType<typeof createChangeController>;
  deliveryController: ReturnType<typeof createDeliveryController>;
  ticketTrash: ReturnType<typeof createTicketTrashController>;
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
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store, no-transform");
  headers.set("x-accel-buffering", "no");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-frame-options", "DENY");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  headers.set("content-security-policy", HTML_DOCUMENT_CSP);
  try {
    if (new URL(kabiroOrigin).protocol === "https:") {
      headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
    }
  } catch {
    // Ignore malformed origins; never emit HSTS on non-HTTPS origins.
  }
  if (pageHint) headers.append("link", pageHint);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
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
  platform,
  runtime,
  product,
  hooks,
}: {
  config: ServerConfig;
  database: ReturnType<typeof createDatabase>;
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

  const systemTopologyController = createSystemTopologyController({
    database,
    forge: platform.forgeClient,
    forgeOwner: config.forge.owner,
    mcpConnections: platform.mcpConnections,
    runtimeHub: runtime.runtimeHub,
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
      releases: runtime.releaseController,
      tickets: ticketService,
      setup: setupService,
    });

  const revocableAgentVoiceLive = agentVoiceLiveHandler as typeof agentVoiceLiveHandler &
    RevocableAgentVoiceLiveHandler;
  const sweepVoiceStreams = async (): Promise<boolean> => {
    let checked = 0;
    await Promise.allSettled([
      voiceStreamHandler.sweep((data) => {
        checked++;
        return runtime.isActiveSessionAuthorized(data.userID, data.sessionID);
      }),
      revocableAgentVoiceLive?.sweep?.(async (data) => {
        checked++;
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
    return checked > 0;
  };
  hooks?.registerVoiceRevocation((userID) => {
    voiceStreamHandler.revokeUser(userID);
    revocableAgentVoiceLive?.revokeUser?.(userID);
  });
  hooks?.registerSessionInvalidation(async () => {
    await sweepVoiceStreams();
  });

  const buildDirectory = kabiroBuildDirectory();
  const bootstrapService = createBootstrapService({
    policy: () => platform.kabiroAuth.policy,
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
  const contextDependencies = {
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
      tickets: ticketService,
      usage: platform.usageService,
      models: platform.modelService,
      environments: platform.environmentController,
      access: runtime.accessService,
      sshKeys: runtime.userSSHKeys,
      sshGateway: runtime.workspaceSSHGateway,
      bootstrap: bootstrapService,
      setup: setupService,
      skills: platform.skillService,
      mcp: createMCPService(platform.mcpConnections),
      monitoring: createMonitoringService(product.monitoringController),
      review: createReviewService({
        controller: runtime.visualReview,
        admit: (changeID, userID, tx, text, commandID) =>
          product.agentController.admitPromptIn(tx, changeID, userID, text, commandID),
        dispatchPending: (changeID) => product.agentController.dispatchPending(changeID),
      }),
      attachments: runtime.attachmentStore,
      workspaces: createWorkspaceService({
        sources: runtime.workspaceSources,
        editors: runtime.developerEditors,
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
    requireFresh: (request: Request) => platform.kabiroAuth.requireFresh(request),
  };
  const buildKabiroContext = createKabiroContextBuilder(contextDependencies);
  const serverFunctionEndpoint = createServerFunctionEndpoint({
    origin: kabiroOrigin,
    ...contextDependencies,
    handle: async (request, options) => serverFunctions.default.fetch(request, options),
    publicFunctionIDs: serverFunctions.publicFunctionIDs,
    functionIDs: serverFunctions.functionIDs,
  });

  const clientDirectory = resolve(buildDirectory, "client");
  const pageHint = createPageHint(clientDirectory);
  const staticAssets = createStaticAssets(clientDirectory, async (request) => {
    const kabiro = await buildKabiroContext(request);
    const response = await serverFunctions.default.fetch(request, { context: { kabiro } });
    return applyHtmlDocumentSecurityHeaders(response, kabiroOrigin, pageHint);
  });

  return {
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
