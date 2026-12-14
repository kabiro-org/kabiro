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
  for (const [k, v] of [
    ["cache-control", "no-store, no-transform"],
    ["x-accel-buffering", "no"],
    ["x-content-type-options", "nosniff"],
    ["x-frame-options", "DENY"],
    ["referrer-policy", "strict-origin-when-cross-origin"],
    ["content-security-policy", HTML_DOCUMENT_CSP],
  ] as const)
    headers.set(k, v);
  try {
    if (new URL(kabiroOrigin).protocol === "https:")
      headers.set("strict-transport-security", "max-age=31536000; includeSubDomains");
  } catch {
    /* Ignore malformed origins; never emit HSTS on non-HTTPS origins. */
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

  const revocableVoice = agentVoiceLiveHandler as typeof agentVoiceLiveHandler &
    RevocableAgentVoiceLiveHandler;
  const sweepVoiceStreams = async (): Promise<boolean> => {
    let checked = 0;
    await Promise.allSettled([
      voiceStreamHandler.sweep((d) => {
        checked++;
        return runtime.isActiveSessionAuthorized(d.userID, d.sessionID);
      }),
      revocableVoice?.sweep?.(async (d) => {
        checked++;
        if (!(await runtime.isActiveSessionAuthorized(d.userID, d.sessionID))) return false;
        return d.projectID && d.agentID
          ? (await agentVoiceLiveHandler.authorizeUpgrade(d.userID, d.projectID, d.agentID)).ok
          : true;
      }),
    ]);
    return checked > 0;
  };
  hooks?.registerVoiceRevocation((uid) => {
    voiceStreamHandler.revokeUser(uid);
    revocableVoice?.revokeUser?.(uid);
  });
  hooks?.registerSessionInvalidation(async () => {
    await sweepVoiceStreams();
  });

  const buildDir = kabiroBuildDirectory();
  const bootstrapService = createBootstrapService({
    policy: () => platform.kabiroAuth.policy,
    forgeOrigins: { browser: config.forge.publicOrigin, transport: config.forge.transportOrigin },
    modelAvailability: async () =>
      Boolean(
        config.fallbackModelConfigured ||
          (await database.client.begin((tx) => platform.modelConnections.reference("build", tx))),
      ),
  });
  const serverFunctions: typeof import("../../start-server") = await import(
    pathToFileURL(resolve(buildDir, "server/entry.js")).href
  );
  const contextDeps = {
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
        admit: (cid, uid, tx, text, cmd) =>
          product.agentController.admitPromptIn(tx, cid, uid, text, cmd),
        dispatchPending: (cid) => product.agentController.dispatchPending(cid),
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
        observeRetry: (pid, uid, gid) => product.setupReadiness.observeWikiRetry(pid, uid, gid),
      }),
    },
    maintenance: () =>
      config.helmRelease ? installationInMaintenance(database) : Promise.resolve(false),
    requireFresh: (req: Request) => platform.kabiroAuth.requireFresh(req),
  };
  const buildKabiroContext = createKabiroContextBuilder(contextDeps);
  const serverFunctionEndpoint = createServerFunctionEndpoint({
    origin: kabiroOrigin,
    ...contextDeps,
    handle: async (req, opts) => serverFunctions.default.fetch(req, opts),
    publicFunctionIDs: serverFunctions.publicFunctionIDs,
    functionIDs: serverFunctions.functionIDs,
  });
  const clientDir = resolve(buildDir, "client");
  const pageHint = createPageHint(clientDir);
  const staticAssets = createStaticAssets(clientDir, async (req) =>
    applyHtmlDocumentSecurityHeaders(
      await serverFunctions.default.fetch(req, {
        context: { kabiro: await buildKabiroContext(req) },
      }),
      kabiroOrigin,
      pageHint,
    ),
  );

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
