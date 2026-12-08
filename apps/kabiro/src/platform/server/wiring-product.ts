import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DatabaseTransaction } from "#db/client";
import { operation, project as projectTable } from "#db/schema";
import { createAgentController } from "../../agents/agent/controller";
import { createAgentService } from "../../agents/agent/service";
import {
  createOrchestratorTriggerRouter,
  ORCHESTRATOR_FORGE_EVENTS,
} from "../../agents/agent/triggers";
import { createBroadcastPhraser } from "../../agents/conversations/api";
import { installationPlanningConnection } from "../../agents/models/resolver";
import { createProjectAgentController } from "../../agents/orchestrator/controller";
import { createConversationService } from "../../agents/orchestrator/service";
import { createProjectAgentsController } from "../../agents/studio/controller";
import { createProjectAgentRoutes } from "../../agents/studio/routes";
import { createBootstrapService } from "../../app/bootstrap/service";
import { createChangeController } from "../../coding/change/controller";
import { createTicketDocumentController } from "../../coding/change/document";
import { createTicketService } from "../../coding/change/service";
import { createTicketTrashController } from "../../coding/change/trash";
import { createDeliveryController } from "../../coding/delivery/controller";
import { createChangeIntegration } from "../../coding/delivery/integration";
import { createDeliveryService } from "../../coding/delivery/service";
import { createDeployTargetsController } from "../../coding/deploy-targets/controller";
import { createKabiroDeployOidcIssuer } from "../../coding/deploy-targets/oidc";
import { createOpenBaoDeployOidcKeyStore } from "../../coding/deploy-targets/openbao";
import { createReviewService } from "../../coding/review/service";
import { createRuntimeService } from "../../coding/runtime/service";
import { createSystemTopologyController } from "../../coding/system-topology/controller";
import { createWorkspaceService } from "../../coding/workspace/service";
import { createChangeWriterController } from "../../coding/writer/writer-controller";
import { createWriterService } from "../../coding/writer/writer-service";
import { createExternalKabiroMCP } from "../../integrations/mcp/external";
import { createMCPService } from "../../integrations/mcp/service";
import { createMonitoringController } from "../../integrations/monitoring/controller";
import { createMonitoringRoutes } from "../../integrations/monitoring/routes";
import { createInputService } from "../../integrations/monitoring/service";
import { createMonitoringWorker } from "../../integrations/monitoring/worker";
import { createRepositoryMirrorController } from "../../integrations/repository-mirrors/controller";
import { createVoiceRoutes } from "../../integrations/voice/routes";
import { createVoiceStreamHandler } from "../../integrations/voice/stream";
import { convertAttachment } from "../../planning/attachments/conversion";
import { createPlanningService } from "../../planning/board/service";
import { createInboxService } from "../../planning/inbox/service";
import { createKnowledgeController } from "../../planning/knowledge/controller";
import { createKnowledgeService } from "../../planning/knowledge/service";
import { createWikiSourceUpdates } from "../../planning/knowledge/source-updates";
import { createProjectService } from "../../planning/projects/service";
import { CommandError } from "../../shared/command-error";
import { installationInMaintenance } from "../installation/maintenance";
import { createServerFunctionEndpoint } from "../server-functions/endpoint";
import { createProjectSetupController } from "../setup/controller";
import { createSetupInspection } from "../setup/inspection";
import { createSetupReadiness } from "../setup/readiness";
import { createImportSecrets } from "../setup/secrets";
import { createSetupService } from "../setup/service";
import { kabiroBuildDirectory } from "./build-directory";
import type { ServerConfig } from "./config";
import { reportFailure } from "./failure-log";
import { createPageHint } from "./page-hints";
import { createStaticAssets } from "./static-assets";
import type { WiringHooks } from "./wiring-hooks";
import type { PlatformSubsystem, RuntimeSubsystem } from "./wiring-runtime";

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
  const { kabiroOrigin } = config;
  const {
    apiURL: forgeAPIURL,
    owner: forgeOwner,
    transportOrigin: forgeTransportOrigin,
    publicOrigin: forgePublicOrigin,
  } = config.forge;
  const {
    accessController,
    forgeClient,
    forgeAccess,
    modelSettingsController,
    modelConnections,
    environmentController,
    mcpConnections,
  } = platform;
  const {
    runtimeHub,
    runtimeController,
    buildBrowserController,
    workspaceSources,
    accessRevocation,
  } = runtime;

  const protectChange = async (
    changeID: string,
    writers: readonly string[],
    unavailableMessage: string,
  ) => {
    if (!forgeAccess) throw new CommandError("unavailable", unavailableMessage);
    await forgeAccess.protectChange(changeID, writers);
  };

  const resolvePlanningModelRefIn = async (
    projectID: string,
    userID: string,
    tx: DatabaseTransaction,
  ) => {
    const modelID = await modelSettingsController.resolve("planning", tx, { projectID, userID });
    const reference = await modelConnections.reference("planning", tx);
    return {
      modelID,
      connectionID: reference?.connectionID ?? null,
      connectionVersion: reference?.version ?? null,
    };
  };

  const resolvePlanningConnection = (reference: {
    connectionID: string | null;
    connectionVersion: number | null;
  }) =>
    reference.connectionID && reference.connectionVersion
      ? modelConnections.resolve(reference.connectionID, reference.connectionVersion)
      : installationPlanningConnection();

  const broadcastPhraser = createBroadcastPhraser({
    database,
    resolveModel: async (projectID, userID) => {
      const model = await database.client.begin((tx) =>
        resolvePlanningModelRefIn(projectID, userID, tx),
      );
      const connection = await resolvePlanningConnection(model);
      if (!connection || !model.modelID) return undefined;
      return { modelID: model.modelID, connection };
    },
  });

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

  const agentController = createAgentController(
    database,
    runtimeHub,
    runtimeController,
    buildBrowserController,
    changeWriters,
    {
      settings: modelSettingsController,
      connections: modelConnections,
      allowedOrigins: config.modelAllowedOrigins,
      broadcastPhraser,
    },
  );
  hooks.registerAgent({
    stopCoding: (changeID, handoff) => agentController.stop(changeID, handoff),
    onRuntimeActivity: () => agentController.runtimeActivityChanged(),
    onRuntimeReady: async (attemptID) => {
      await agentController.recoverRuntimeWork(attemptID);
      await agentController.dispatchRuntimePending(attemptID);
    },
    dispatchPendingCoding: (changeID) => agentController.dispatchPending(changeID),
  });
  await agentController.recover();

  const deliveryController = createDeliveryController(
    database,
    runtimeController,
    agentController,
    (changeID) => protectChange(changeID, [], "Forge branch retirement is not configured"),
    { client: forgeClient, owner: forgeOwner },
    createChangeIntegration(database, runtimeHub, agentController, runtimeController),
    { access: accessController, broadcastPhraser },
  );
  const ticketTrash = createTicketTrashController(
    database,
    runtimeController,
    agentController,
    deliveryController,
  );
  const knowledgeController = createKnowledgeController(database, forgeClient, undefined, {
    access: accessController,
    forgeOrigin: { apiURL: forgeAPIURL, publicURL: forgePublicOrigin, owner: forgeOwner },
  });
  await Promise.all([
    ticketTrash.recover(),
    deliveryController.recover(),
    knowledgeController.recover(),
  ]);

  const projectAgentController = createProjectAgentController(
    database,
    knowledgeController,
    mcpConnections,
    (conversationID, contextID) => agentController.retainedMessages(conversationID, contextID),
    {
      access: accessController,
      modelSettings: modelSettingsController,
      modelConnections,
      modelAllowedOrigins: config.modelAllowedOrigins,
      broadcastPhraser,
      coordinator: {
        promptWorker: (changeID, text, userID, commandID) =>
          agentController.prompt(changeID, text, userID, commandID),
        stopWorker: (changeID) => agentController.stop(changeID),
      },
    },
  );
  hooks.registerAdmitTechnical((tx, input) => projectAgentController.admitTechnicalIn(tx, input));
  await projectAgentController.recover();

  const monitoringController = createMonitoringController(
    database,
    runtimeSecret,
    kabiroOrigin,
    (projectID) => hooks.onMonitoringTrigger(projectID),
  );
  const monitoringWorker = createMonitoringWorker(database, {
    mcp: mcpConnections,
    code: knowledgeController,
    changes: changeController,
    agent: agentController,
    delivery: deliveryController,
    signingKey: runtimeSecret,
    modelSettings: modelSettingsController,
    modelConnections,
    modelAllowedOrigins: config.modelAllowedOrigins,
    broadcastPhraser,
  });
  hooks.registerMonitoringTrigger((projectID) => {
    void monitoringWorker.project(projectID).catch(reportFailure("Monitoring project run"));
  });
  const monitoringRoutes = createMonitoringRoutes(monitoringController);
  await Promise.all([monitoringWorker.recover(), accessRevocation.start()]);

  const orchestratorTriggers = createOrchestratorTriggerRouter({
    database,
    forgeOwner,
    promptWorker: (changeID, text, userID, commandID) =>
      agentController.prompt(changeID, text, userID, commandID),
    broadcastPhraser,
  });
  const wikiSourceUpdates = createWikiSourceUpdates({
    database,
    forge: forgeClient,
    apiURL: forgeAPIURL,
    publicURL: forgePublicOrigin,
    owner: forgeOwner,
    receiverURL: config.wiki.receiverURL,
    signingKey: config.wiki.webhookSecret ?? runtimeSecret,
    reconcile: (projectID) => knowledgeController.reconcile(projectID),
    hookEvents: ORCHESTRATOR_FORGE_EVENTS,
    onRepositoryEvent: (event) => orchestratorTriggers.handleForgeEvent(event),
  });

  const setupReadiness = createSetupReadiness({
    database,
    environments: environmentController,
    signingKey: runtimeSecret,
    access: accessController,
    requiredVariables: async (projectID) => {
      const [project] = await database.db
        .select({ slug: projectTable.slug, configuration: projectTable.actorTemplatePath })
        .from(projectTable)
        .where(eq(projectTable.id, projectID));
      if (!project) throw new Error("Project not found");
      const repository = { owner: forgeOwner, name: project.slug };
      const head = await forgeClient.getDefaultBranch(repository);
      const { readRequiredEnvironmentVariables } = await import("../setup/configuration");
      return readRequiredEnvironmentVariables(project.configuration, (path) =>
        forgeClient.getFile(repository, path, head.headSha),
      );
    },
    protection: async (projectID) => {
      const [project] = await database.db
        .select({ slug: projectTable.slug, branch: projectTable.defaultBranch })
        .from(projectTable)
        .where(eq(projectTable.id, projectID));
      if (!project) throw new Error("Project not found");
      await forgeClient.ensureDefaultBranchProtection(
        { owner: forgeOwner, name: project.slug },
        project.branch,
      );
      await forgeClient.protectSetupWorkflow(
        { owner: forgeOwner, name: project.slug },
        project.branch,
      );
    },
    hook: async (projectID) => {
      await wikiSourceUpdates.ensure(projectID);
      const [hook] = await database.db
        .select({ state: operation.state })
        .from(operation)
        .where(
          and(
            eq(operation.kind, "knowledge.source_update"),
            eq(operation.scopeType, "project"),
            eq(operation.idempotencyKey, `knowledge.source_update:${projectID}`),
          ),
        );
      if (hook?.state !== "ready") throw new Error("Repository hook needs retry");
    },
    wiki: async (projectID, userID, automatic) => {
      const generation = await knowledgeController.generate(projectID, userID, automatic);
      if (!generation) throw new Error("Wiki generation was not admitted");
      return z.uuid().parse(generation["id"]);
    },
    preview: async (projectID, userID) => {
      const attempt = await runtimeController.ensureStaging(projectID, userID);
      if (!attempt) throw new Error("Main-Preview was not admitted");
      return attempt.id;
    },
  });

  const setupInspection = createSetupInspection({
    database,
    forge: forgeClient,
    forgeURL: forgeAPIURL,
    forgePublicURL: forgePublicOrigin,
    forgeOwner: forgeOwner,
    access: accessController,
    model: resolvePlanningModelRefIn,
    connection: async (reference) => resolvePlanningConnection(reference),
    ready: async (projectID, userID) => {
      const now = new Date().toISOString();
      const freshEntry = {
        id: crypto.randomUUID(),
        state: "ready",
        payload: { task: "configuration", commandId: crypto.randomUUID() },
        result: null,
        error: null,
        createdBy: userID,
        createdAt: now,
        updatedAt: now,
        completedAt: now,
      };
      await database.db
        .update(projectTable)
        .set({
          setupReadiness: sql`jsonb_set(
            ${projectTable.setupReadiness},
            '{configuration}',
            CASE
              WHEN (${projectTable.setupReadiness}->'configuration') IS NOT NULL
              THEN (${projectTable.setupReadiness}->'configuration') || jsonb_build_object(
                'state', 'ready',
                'error', NULL,
                'completedAt', COALESCE(${projectTable.setupReadiness}->'configuration'->>'completedAt', now()::text),
                'updatedAt', now()::text
              )
              ELSE ${JSON.stringify(freshEntry)}::jsonb
            END
          )`,
        })
        .where(eq(projectTable.id, projectID));
      void setupReadiness
        .start(projectID, userID, false)
        .catch(reportFailure("Confirmed Project preparation needs attention"));
    },
  });

  hooks.registerProjectRegistered(async (projectID, userID, recovering) => {
    await setupReadiness.start(projectID, userID, false, recovering);
    await setupInspection.start(projectID, userID, projectID);
  });

  const projectSetup = createProjectSetupController({
    database,
    forge: forgeClient,
    forgeOwner: forgeOwner,
    forgeOrigin: forgeTransportOrigin,
    secrets: createImportSecrets(),
    signingKey: runtimeSecret,
    importOrigins: config.gitImportOrigins,
    access: accessController,
    onCreated: async (projectID, userID) => {
      // Configuration confirmation owns runtime readiness. Creation itself keeps
      // planning available without starting arbitrary imported Project code.
      const [intent] = await database.db
        .select({ kind: sql<string>`${operation.payload}->>'kind'` })
        .from(operation)
        .where(
          and(
            eq(operation.kind, "projects.repository_intent"),
            eq(operation.scopeType, "project"),
            eq(operation.idempotencyKey, `projects.repository_intent:${projectID}`),
          ),
        );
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
    localRepositoryOrigin: forgeTransportOrigin,
    publicRepositoryOrigin: forgePublicOrigin,
    readDefaultBranch: async (repository) => (await forgeClient.getDefaultBranch(repository)).name,
    onRegistered: (projectID, userID, recovering) =>
      hooks.onProjectRegistered(projectID, userID, recovering),
    forgeOwner: forgeOwner,
  });

  await Promise.all([
    setupInspection.recover().catch(reportFailure("Project inspection recovery is unavailable")),
    projectSetup.recover().catch(reportFailure("Project setup recovery is unavailable")),
    setupReadiness.recover().catch(reportFailure("Project preparation recovery is unavailable")),
    projectService.recover().catch(reportFailure("Registered Project recovery is unavailable")),
  ]);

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
};

/**
 * Wires external-facing service surfaces: bootstrap, external Kabiro MCP,
 * compiled server-function RPC endpoint, and static client assets.
 */
export async function wireServices({
  config,
  database,
  runtimeSecret,
  planningCacheEpoch,
  platform,
  runtime,
  product,
}: ServicesWiringInput) {
  const { kabiroOrigin } = config;
  const {
    apiURL: forgeAPIURL,
    owner: forgeOwner,
    transportOrigin: forgeTransportOrigin,
    publicOrigin: forgePublicOrigin,
  } = config.forge;

  const voiceRoutes = createVoiceRoutes({ config: config.voiceTranscription });
  const voiceStreamHandler = createVoiceStreamHandler({ config: config.voiceTranscription });
  const projectAgentsController = createProjectAgentsController({
    database,
    forge: platform.forgeClient,
    forgeOwner,
    modelSettings: platform.modelSettingsController,
    modelConnections: platform.modelConnections,
    mcpConnections: platform.mcpConnections,
    convertDocument: convertAttachment,
    workspaceCommands: runtime.workspaceCommands,
    runtimeHub: runtime.runtimeHub,
  });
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
    ensureDefaultOtelHook: (projectID, userID) =>
      product.monitoringController.ensureDefaultOtelHook(projectID, userID),
    resolveRegistryPullCredential: (projectID, userID) =>
      runtime.releaseController.resolvePackagePullCredential(projectID, userID),
  });
  const projectAgentRoutes = createProjectAgentRoutes(projectAgentsController);
  const buildDirectory = kabiroBuildDirectory();
  const externalMCP = createExternalKabiroMCP({
    database,
    kabiroAuth: platform.kabiroAuth,
    kabiroOrigin,
    workspaceSources: runtime.workspaceSources,
    workspaceSharing: runtime.workspaceSharing,
    workspaceCommands: runtime.workspaceCommands,
    workspaceFiles: runtime.workspaceFiles,
    runtimeController: runtime.runtimeController,
    workspaceCollaboration: runtime.workspaceCollaboration,
    runtimeAccess: runtime.runtimeAccess,
    workspaceSubmission: runtime.workspaceSubmission,
    runtimeHub: runtime.runtimeHub,
    projects: product.projectService,
    writers: product.changeWriters,
  });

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
      repositoryMirrors: createRepositoryMirrorController({
        database,
        forge: platform.forgeClient,
        apiURL: forgeAPIURL,
        publicURL: forgePublicOrigin,
        owner: forgeOwner,
        signingKey: runtimeSecret,
        allowedOrigins: config.gitImportOrigins,
        access: platform.accessController,
      }),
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
      tickets: createTicketService({
        database,
        access: platform.accessController,
        documents: product.ticketDocuments,
        trash: product.ticketTrash,
        changes: product.changeController,
        agent: product.agentController,
        planning: product.projectAgentController,
      }),
      usage: platform.usageService,
      models: platform.modelService,
      environments: platform.environmentController,
      access: runtime.accessService,
      sshKeys: runtime.userSSHKeys,
      sshGateway: runtime.workspaceSSHGateway,
      bootstrap: bootstrapService,
      desktopState: platform.desktopStateController,
      setup: createSetupService({
        database,
        drafts: product.projectSetup,
        inspection: product.setupInspection,
        readiness: product.setupReadiness,
        access: platform.accessController,
      }),
      skills: platform.skillService,
      mcp: createMCPService(platform.mcpConnections),
      inputs: createInputService(product.monitoringController, platform.accessController),
      writer: createWriterService(product.changeWriters, platform.accessController),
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
        sharing: runtime.workspaceSharing,
        collaboration: runtime.workspaceCollaboration,
        submission: runtime.workspaceSubmission,
        personalCoding: runtime.personalCoding,
        database,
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
    response.headers.set("cache-control", "no-store");
    response.headers.set("x-content-type-options", "nosniff");
    if (pageHint) response.headers.append("link", pageHint);
    return response;
  });

  return {
    deployOidcIssuer,
    deployTargetsController,
    externalMCP,
    projectAgentRoutes,
    serverFunctionEndpoint,
    staticAssets,
    startFetch: serverFunctions.default.fetch,
    voiceRoutes,
    voiceStreamHandler,
  };
}
