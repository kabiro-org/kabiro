import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { modelSettings, project as projectTable } from "#db/schema";
import { forgeRepositoryFromURL } from "#forge/repository";
import { createAgentController } from "../../agents/agent/controller";
import { createAgentService } from "../../agents/agent/service";
import {
  createOrchestratorTriggerRouter,
  ORCHESTRATOR_FORGE_EVENTS,
} from "../../agents/agent/triggers";
import { configureDefaultTurnMcpBinding, type TurnMcpBinding } from "../../agents/agent/turn-store";
import { clarifyProjectInput } from "../../agents/orchestrator/api";
import { createProjectAgentController } from "../../agents/orchestrator/controller";
import { createConversationService } from "../../agents/orchestrator/service";
import { createProjectAgentsController } from "../../agents/studio/controller";
import { createProjectAgentRoutes } from "../../agents/studio/routes";
import { createBootstrapService, createInitialPlanningReader } from "../../app/bootstrap/service";
import { createChangeController } from "../../coding/change/controller";
import { createTicketDocumentController } from "../../coding/change/document";
import { createTicketService } from "../../coding/change/service";
import { createTicketTrashController } from "../../coding/change/trash";
import { createDeliveryController, createDeliveryService } from "../../coding/delivery/controller";
import { createChangeIntegration } from "../../coding/delivery/integration";
import { createReviewService } from "../../coding/review/controller";
import { createRuntimeService } from "../../coding/runtime/api";
import { createSystemTopologyController } from "../../coding/system-topology/controller";
import { createWorkspaceService } from "../../coding/workspace/api";
import { createMCPService } from "../../integrations/mcp/connections";
import { createExternalKabiroMCP } from "../../integrations/mcp/external";
import { createMCPLibrary } from "../../integrations/mcp/library-service";
import { inputTicketAssignmentsIn } from "../../integrations/monitoring/authority";
import {
  createMonitoringController,
  createMonitoringService,
} from "../../integrations/monitoring/controller";
import { createMonitoringRoutes } from "../../integrations/monitoring/routes";
import { createMonitoringWorker } from "../../integrations/monitoring/worker";
import { createRepositoryMirrorController } from "../../integrations/repository-mirrors/controller";
import { createAgentVoiceLiveHandler } from "../../integrations/voice/api";
import { createVoiceRoutes } from "../../integrations/voice/routes";
import { createVoiceStreamHandler } from "../../integrations/voice/stream";
import { convertAttachment } from "../../planning/attachments/conversion";
import { createPlanningService } from "../../planning/board/service";
import { createInboxService } from "../../planning/inbox/service";
import {
  createKnowledgeController,
  createKnowledgeService,
} from "../../planning/knowledge/controller";
import { kabiroForgeSource } from "../../planning/knowledge/forge-source";
import { createWikiSourceUpdates } from "../../planning/knowledge/source-updates";
import { createProjectIn } from "../../planning/projects/creation";
import { createProjectService } from "../../planning/projects/service";
import { CommandError } from "../../shared/command-error";
import { installationInMaintenance } from "../installation/maintenance";
import {
  createKabiroContextBuilder,
  createServerFunctionEndpoint,
} from "../server-functions/endpoint";
import { validateRepositoryActorTemplate } from "../setup/configuration";
import { createProjectSetupController } from "../setup/controller";
import { createSetupInspection } from "../setup/inspection";
import { createSetupReadiness } from "../setup/readiness";
import { createSetupService } from "../setup/service";
import { kabiroBuildDirectory } from "./build-directory";
import type { ServerConfig } from "./config";
import { reportFailure } from "./failure-log";
import { compressResponse } from "./http";
import { createPageHint, createStaticAssets } from "./static-assets";
import type { Database, PlatformSubsystem, RuntimeSubsystem, WiringRefs } from "./wiring-runtime";

const turnMcpBinding: TurnMcpBinding = {
  admitMcpIn: (database, transaction, turnId, projectId, userId, role, personal) =>
    createMCPLibrary(database).admitIn(transaction, turnId, projectId, userId, role, personal),
  inputTicketAssignmentsIn,
};

export async function wireProductAndServices({
  config,
  database,
  runtimeSecret,
  platform,
  runtime,
  refs,
}: {
  config: ServerConfig;
  database: Database;
  runtimeSecret: string;
  platform: PlatformSubsystem;
  runtime: RuntimeSubsystem;
  refs: WiringRefs;
}) {
  const { kabiroOrigin } = config;
  const { apiURL, owner, transportOrigin, publicOrigin } = config.forge;
  const { accessController, forgeClient, forgeAccess, mcpConnections } = platform;

  const protectChange = async (changeID: string, writers: readonly string[], msg: string) => {
    if (!forgeAccess) throw new CommandError("unavailable", msg);
    await forgeAccess.protectChange(changeID, writers);
  };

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
  refs.bindAgent({
    stopCoding: (changeID) => agentController.stop(changeID),
    onRuntimeActivity: () => agentController.runtimeActivityChanged(),
    onRuntimeReady: async (attemptID) => {
      await agentController.recoverRuntimeWork(attemptID);
      await agentController.dispatchRuntimePending(attemptID);
    },
  });

  const changeController = createChangeController(
    database,
    runtime.runtimeController,
    (changeID) => agentController.dispatchPending(changeID),
    (changeID) => protectChange(changeID, [owner], "Forge protection is not configured"),
    forgeClient,
  );
  await Promise.all([
    changeController.recover(),
    runtime.buildBrowserController.recover(),
    agentController.recover(),
  ]);

  const deliveryController = createDeliveryController(
    database,
    runtime.runtimeController,
    agentController,
    (changeID) => protectChange(changeID, [], "Forge branch retirement is not configured"),
    { client: forgeClient, owner },
    createChangeIntegration(
      database,
      runtime.runtimeHub,
      agentController,
      runtime.runtimeController,
    ),
    { access: accessController },
  );
  const ticketTrash = createTicketTrashController(
    database,
    runtime.runtimeController,
    agentController,
    deliveryController,
  );
  const knowledgeController = createKnowledgeController(database, forgeClient, undefined, {
    access: accessController,
    forgeOrigin: { apiURL, publicURL: publicOrigin, owner },
  });
  await Promise.all([ticketTrash.recover(), knowledgeController.recover()]);

  const projectAgentController = createProjectAgentController(
    database,
    knowledgeController,
    mcpConnections,
    (cid, ctx) => agentController.retainedMessages(cid, ctx),
    {
      access: accessController,
      modelSettings: platform.modelSettingsController,
      modelConnections: platform.modelConnections,
      modelAllowedOrigins: config.modelAllowedOrigins,
      forge: forgeClient,
      forgeOrigin: { apiURL, owner, ...(publicOrigin ? { publicURL: publicOrigin } : {}) },
      coordinator: {
        promptWorker: (cid, text, uid, cmd) => agentController.prompt(cid, text, uid, cmd),
        stopWorker: (cid) => agentController.stop(cid),
      },
    },
  );
  await projectAgentController.recover();
  const ticketDocuments = createTicketDocumentController(database, (tx, input) =>
    projectAgentController.admitTechnicalIn(tx, input),
  );

  let monitoringWorker: ReturnType<typeof createMonitoringWorker> | undefined;
  const monitoringController = createMonitoringController(
    database,
    runtimeSecret,
    kabiroOrigin,
    (projectID) =>
      void monitoringWorker?.project(projectID).catch(reportFailure("Monitoring project run")),
  );
  monitoringWorker = createMonitoringWorker(database, {
    mcp: mcpConnections,
    code: knowledgeController,
    signingKey: runtimeSecret,
    modelSettings: platform.modelSettingsController,
    modelConnections: platform.modelConnections,
    modelAllowedOrigins: config.modelAllowedOrigins,
    prepare: clarifyProjectInput,
  });
  const monitoringRoutes = createMonitoringRoutes(monitoringController);
  await Promise.all([monitoringWorker.recover(), runtime.accessRevocation.start()]);

  const orchestratorTriggers = createOrchestratorTriggerRouter({
    database,
    forgeOwner: owner,
    promptWorker: (cid, text, uid, cmd) => agentController.prompt(cid, text, uid, cmd),
  });
  const wikiSourceUpdates = createWikiSourceUpdates({
    database,
    forge: forgeClient,
    apiURL,
    publicURL: publicOrigin,
    owner,
    receiverURL: config.wiki.receiverURL,
    signingKey: config.wiki.webhookSecret ?? runtimeSecret,
    reconcile: (id) => knowledgeController.reconcile(id),
    hookEvents: ORCHESTRATOR_FORGE_EVENTS,
    onRepositoryEvent: (event) => orchestratorTriggers.handleForgeEvent(event),
  });

  const loadProject = async (projectID: string) => {
    const [row] = await database.db
      .select({
        slug: projectTable.slug,
        configuration: projectTable.actorTemplatePath,
        branch: projectTable.defaultBranch,
        knowledgeState: projectTable.knowledgeState,
      })
      .from(projectTable)
      .where(eq(projectTable.id, projectID));
    if (!row) throw new Error("Project not found");
    return row;
  };
  const setupReadiness = createSetupReadiness({
    database,
    environments: platform.environmentController,
    signingKey: runtimeSecret,
    access: accessController,
    validateActorTemplate: async (projectID) => {
      const p = await loadProject(projectID);
      const repo = { owner, name: p.slug };
      const head = await forgeClient.getDefaultBranch(repo);
      await validateRepositoryActorTemplate(p.configuration, (path) =>
        forgeClient.getFile(repo, path, head.headSha),
      );
    },
    protection: async (projectID) => {
      const p = await loadProject(projectID);
      const repo = { owner, name: p.slug };
      await forgeClient.ensureDefaultBranchProtection(repo, p.branch);
      await forgeClient.protectSetupWorkflow(repo, p.branch);
    },
    hook: async (projectID) => {
      await wikiSourceUpdates.ensure(projectID);
      const row = await loadProject(projectID);
      const cur = row.knowledgeState?.["sourceUpdate"];
      const latest =
        cur && typeof cur === "object" && !Array.isArray(cur)
          ? (cur as { state?: string })
          : Array.isArray(row.knowledgeState?.["sourceUpdates"])
            ? (row.knowledgeState["sourceUpdates"] as Array<{ state?: string }>).at(-1)
            : undefined;
      if (latest?.state !== "ready") throw new Error("Repository hook needs retry");
    },
    wiki: async (projectID, userID, automatic) => {
      const gen = await knowledgeController.generate(projectID, userID, automatic);
      if (!gen) throw new Error("Wiki generation was not admitted");
      return z.uuid().parse(gen["id"]);
    },
    preview: async (projectID, userID) => {
      const attempt = await runtime.runtimeController.ensureStaging(projectID, userID);
      if (!attempt) throw new Error("Main-Preview was not admitted");
      return attempt.id;
    },
  });
  const setupInspection = createSetupInspection({
    database,
    forge: forgeClient,
    forgeURL: apiURL,
    forgePublicURL: publicOrigin,
    forgeOwner: owner,
    resolveForgeSource: kabiroForgeSource,
    access: accessController,
    ready: (pid, uid) => setupReadiness.markConfigurationReady(pid, uid),
  });
  const projectSetup = createProjectSetupController({
    database,
    forge: forgeClient,
    forgeOwner: owner,
    forgeOrigin: transportOrigin,
    importOrigins: config.gitImportOrigins,
    access: accessController,
    createProjectIn,
    onCreated: async (projectID, userID) => {
      const [intent] = await database.db
        .select({
          kind: sql<string | null>`${projectTable.setupState}->'repositoryIntent'->>'kind'`,
        })
        .from(projectTable)
        .where(eq(projectTable.id, projectID));
      void setupReadiness
        .start(projectID, userID, intent?.kind === "starter")
        .catch(reportFailure("Project preparation needs attention"));
      if (intent?.kind === "import")
        void setupInspection
          .start(projectID, userID, projectID)
          .catch(reportFailure("Project configuration inspection needs attention"));
    },
  });
  const projectService = createProjectService({
    database,
    localRepositoryOrigin: transportOrigin,
    publicRepositoryOrigin: publicOrigin,
    readDefaultBranch: async (repo) => (await forgeClient.getDefaultBranch(repo)).name,
    onRegistered: async (projectID, userID) => {
      await setupReadiness.start(projectID, userID, false);
      await setupInspection.start(projectID, userID, projectID);
    },
    forgeOwner: owner,
  });
  await projectService.recover().catch(reportFailure("Registered Project recovery is unavailable"));

  const projectAgentsController = createProjectAgentsController({
    database,
    forge: forgeClient,
    forgeOwner: owner,
    modelSettings: platform.modelSettingsController,
    modelConnections: platform.modelConnections,
    convertDocument: convertAttachment,
    workspaceCommands: runtime.workspaceCommands,
    runtimeHub: runtime.runtimeHub,
    environmentSecrets: platform.environmentSecrets,
  });
  const projectAgentRoutes = createProjectAgentRoutes(projectAgentsController);
  const agentVoiceLiveHandler = createAgentVoiceLiveHandler({
    runtimeHub: runtime.runtimeHub,
    resolveVoiceTarget: (userID, projectID, slug) =>
      projectAgentsController.resolveVoiceTarget(userID, projectID, slug),
  });
  const systemTopologyController = createSystemTopologyController({
    database,
    forge: forgeClient,
    forgeOwner: owner,
    mcpConnections,
    runtimeHub: runtime.runtimeHub,
  });
  const ticketService = createTicketService({
    database,
    access: accessController,
    documents: ticketDocuments,
    trash: ticketTrash,
    changes: changeController,
    agent: agentController,
    planning: projectAgentController,
  });
  const setupService = createSetupService({
    database,
    drafts: projectSetup,
    inspection: setupInspection,
    readiness: setupReadiness,
    access: accessController,
  });
  const planningService = createPlanningService(database, accessController);
  const monitoringService = createMonitoringService(monitoringController);

  const voiceRoutes = createVoiceRoutes({ config: config.voiceTranscription });
  const voiceStreamHandler = createVoiceStreamHandler({ config: config.voiceTranscription });
  const sweepVoiceStreams = async (): Promise<boolean> => {
    let checked = 0;
    await Promise.allSettled([
      voiceStreamHandler.sweep((d) => {
        checked++;
        return runtime.isActiveSessionAuthorized(d.userID, d.sessionID);
      }),
      agentVoiceLiveHandler.sweep(async (d) => {
        checked++;
        if (!(await runtime.isActiveSessionAuthorized(d.userID, d.sessionID))) return false;
        return d.projectID && d.agentID
          ? (await agentVoiceLiveHandler.authorizeUpgrade(d.userID, d.projectID, d.agentID)).ok
          : true;
      }),
    ]);
    return checked > 0;
  };
  refs.bindVoiceRevocation((uid) => {
    voiceStreamHandler.revokeUser(uid);
    agentVoiceLiveHandler.revokeUser(uid);
  });
  refs.onSessionInvalidation(async () => void (await sweepVoiceStreams()));

  const externalMCP = createExternalKabiroMCP({
    database,
    kabiroAuth: platform.kabiroAuth,
    kabiroOrigin,
    workspaceSources: runtime.workspaceSources,
    workspaceCommands: runtime.workspaceCommands,
    runtimeController: runtime.runtimeController,
    workspaceSubmission: runtime.workspaceSubmission,
    runtimeHub: runtime.runtimeHub,
    projects: projectService,
    planning: planningService,
    studio: projectAgentsController,
    topology: systemTopologyController,
    monitoring: monitoringService,
    releases: runtime.releaseController,
    tickets: ticketService,
    setup: {
      ...setupService,
      async listRepoPaths(_userID: string, projectID: string): Promise<string[]> {
        const [row] = await database.db
          .select({ repositoryUrl: projectTable.repositoryUrl })
          .from(projectTable)
          .where(eq(projectTable.id, projectID))
          .limit(1);
        const repository = row?.repositoryUrl ? forgeRepositoryFromURL(row.repositoryUrl) : null;
        if (!repository) return [];
        const branch = await forgeClient.getDefaultBranch(repository);
        return (await forgeClient.listFiles(repository, branch.headSha)).map((e) => e.path);
      },
    },
  });
  const repositoryMirrors = createRepositoryMirrorController({
    database,
    forge: forgeClient,
    apiURL,
    publicURL: publicOrigin,
    owner,
    allowedOrigins: config.gitImportOrigins,
    access: accessController,
  });

  const buildDir = kabiroBuildDirectory();
  const bootstrapService = createBootstrapService({
    policy: () => platform.kabiroAuth.policy,
    forgeOrigins: { browser: publicOrigin, transport: transportOrigin },
    modelAvailability: async () => {
      if (config.fallbackModelConfigured) return true;
      const [row] = await database.db
        .select({
          connectionID: modelSettings.connectionId,
          version: modelSettings.connectionVersion,
        })
        .from(modelSettings)
        .where(
          and(eq(modelSettings.scopeType, "role_connection"), eq(modelSettings.scopeKey, "build")),
        )
        .limit(1);
      return Boolean(row?.connectionID && row.version !== null);
    },
    readInitialPlanning: createInitialPlanningReader(planningService),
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
      planning: planningService,
      releases: runtime.releaseController,
      projects: projectService,
      delivery: createDeliveryService({ access: accessController, controller: deliveryController }),
      runtime: createRuntimeService({
        database,
        access: accessController,
        changes: changeController,
        runtime: runtime.runtimeController,
        previews: runtime.projectAppPreviews,
        closeBrowser: (id) => runtime.buildBrowserController.closeChange(id),
        cancelDelivery: (id) => deliveryController.cancel(id),
        revokeAttempt: (id) => runtime.runtimeAccess.revokeAttempt(id),
        suspendAttempt: (id) => runtime.runtimeHub.suspend(id),
      }),
      agent: createAgentService({ access: accessController, controller: agentController }),
      conversations: createConversationService({
        access: accessController,
        controller: projectAgentController,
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
      mcp: createMCPService(mcpConnections),
      monitoring: monitoringService,
      review: createReviewService({
        controller: runtime.visualReview,
        admit: (cid, uid, tx, text, cmd) => agentController.admitPromptIn(tx, cid, uid, text, cmd),
        dispatchPending: (cid) => agentController.dispatchPending(cid),
      }),
      attachments: runtime.attachmentStore,
      workspaces: createWorkspaceService({
        sources: runtime.workspaceSources,
        editors: runtime.developerEditors,
        personalCoding: runtime.personalCoding,
      }),
      knowledge: createKnowledgeService({
        controller: knowledgeController,
        access: accessController,
        observeRetry: (pid, uid, gid) => setupReadiness.observeWikiRetry(pid, uid, gid),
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
  const staticAssets = createStaticAssets(
    clientDir,
    async (req) =>
      compressResponse(
        req,
        await serverFunctions.default.fetch(req, {
          context: { kabiro: await buildKabiroContext(req) },
        }),
      ),
    { kabiroOrigin, pageHint: createPageHint(clientDir) },
  );

  return {
    ticketDocuments,
    changeController,
    agentController,
    deliveryController,
    ticketTrash,
    knowledgeController,
    projectAgentController,
    monitoringController,
    monitoringWorker,
    monitoringRoutes,
    wikiSourceUpdates,
    setupReadiness,
    setupInspection,
    projectSetup,
    projectService,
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
