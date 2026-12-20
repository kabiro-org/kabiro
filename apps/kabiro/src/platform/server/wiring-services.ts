import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { project as projectTable } from "#db/schema";
import { VERIFICATION_WORKFLOW_PATH } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { createAgentController } from "../../agents/agent/controller";
import { createAgentService } from "../../agents/agent/service";
import {
  createOrchestratorTriggerRouter,
  ORCHESTRATOR_FORGE_EVENTS,
} from "../../agents/agent/triggers";
import { readRoleConnectionReference } from "../../agents/models/api";
import { clarifyProjectInput } from "../../agents/orchestrator/api";
import { createProjectAgentController } from "../../agents/orchestrator/controller";
import { createConversationService } from "../../agents/orchestrator/service";
import {
  configureDefaultTurnMcpBinding,
  type TurnMcpBinding,
} from "../../agents/turn-authority/api";
import { createBootstrapService, createInitialPlanningReader } from "../../app/bootstrap/service";
import { createChangeController } from "../../coding/change/controller";
import { createTicketDocumentController } from "../../coding/change/document";
import { createTicketService } from "../../coding/change/service";
import { createTicketTrashController } from "../../coding/change/trash";
import { createDeliveryController } from "../../coding/delivery/controller";
import { createChangeIntegration } from "../../coding/delivery/integration";
import { createRuntimeService } from "../../coding/runtime/api";
import { createSystemTopologyController } from "../../coding/system-topology/controller";
import { createExternalKabiroMCP } from "../../integrations/mcp/external";
import { createMCPLibrary } from "../../integrations/mcp/library-service";
import { inputTicketAssignmentsIn } from "../../integrations/monitoring/authority";
import { createMonitoringController } from "../../integrations/monitoring/controller";
import { createMonitoringRoutes } from "../../integrations/monitoring/routes";
import { createMonitoringWorker } from "../../integrations/monitoring/worker";
import { createRepositoryMirrorController } from "../../integrations/repository-mirrors/controller";
import { createVoiceRoutes } from "../../integrations/voice/routes";
import { createPlanningService } from "../../planning/board/service";
import { createInboxService } from "../../planning/inbox/service";
import { createKnowledgeController } from "../../planning/knowledge/controller";
import { kabiroForgeSource } from "../../planning/knowledge/forge-source";
import { createWikiSourceUpdates } from "../../planning/knowledge/source-updates";
import { createProjectIn } from "../../planning/projects/creation";
import { CommandError } from "../../shared/command-error";
import {
  createKabiroContextBuilder,
  createServerFunctionEndpoint,
} from "../server-functions/endpoint";
import {
  scanRepositoryAdoption,
  validateAdoptionFiles,
  validateRepositoryActorTemplate,
} from "../setup/configuration";
import { createProjectSetupController } from "../setup/controller";
import { createSetupInspection } from "../setup/inspection";
import { createSetupReadiness } from "../setup/readiness";
import { kabiroBuildDirectory } from "./build-directory";
import { reportFailure } from "./failure-log";
import { isInstallationInMaintenance } from "./http";
import { createPageHint, createStaticAssets } from "./static-assets";
import type { PlatformSubsystem, RuntimeSubsystem, WiringBase } from "./wiring-runtime";

const turnMcpBinding: TurnMcpBinding = {
  admitMcpIn: (database, tx, turnId, projectId, userId, role, personal) =>
    createMCPLibrary(database).admitIn(tx, turnId, projectId, userId, role, personal),
  inputTicketAssignmentsIn,
};

export async function wireProductAndServices({
  config,
  database,
  runtimeSecret,
  platform,
  runtime,
  refs,
}: WiringBase & { platform: PlatformSubsystem; runtime: RuntimeSubsystem }) {
  const { kabiroOrigin, modelAllowedOrigins } = config;
  const { apiURL, owner, transportOrigin, publicOrigin } = config.forge;
  const { forgeClient, forgeAccess, mcpConnections, modelSettingsController, modelConnections } =
    platform;
  const {
    runtimeHub,
    runtimeController,
    buildBrowserController,
    runtimeAccess,
    workspaceSources,
    releaseController,
    visualReview,
  } = runtime;
  const modelOpts = {
    modelSettings: modelSettingsController,
    modelConnections,
    modelAllowedOrigins,
  };
  const protectChange = async (changeID: string, writers: readonly string[], msg: string) => {
    if (!forgeAccess) throw new CommandError("unavailable", msg);
    await forgeAccess.protectChange(changeID, writers);
  };

  configureDefaultTurnMcpBinding(turnMcpBinding);
  const agentController = createAgentController(
    database,
    runtimeHub,
    runtimeController,
    buildBrowserController,
    {
      settings: modelSettingsController,
      connections: modelConnections,
      allowedOrigins: modelAllowedOrigins,
    },
    turnMcpBinding,
  );

  const changeController = createChangeController(
    database,
    runtimeController,
    (id) => agentController.dispatchPending({ changeID: id }).then(() => {}),
    (id) => protectChange(id, [owner], "Forge protection is not configured"),
    forgeClient,
  );
  await Promise.all([
    changeController.recover(),
    buildBrowserController.recover(),
    agentController.recover(),
  ]);

  const deliveryController = createDeliveryController(
    database,
    runtimeController,
    agentController,
    (id) => protectChange(id, [], "Forge branch retirement is not configured"),
    { client: forgeClient, owner },
    createChangeIntegration(database, runtimeHub, agentController, runtimeController),
  );
  agentController.onCandidateCommitted(
    (changeID) => void deliveryController.reconcile(changeID).catch(() => {}),
  );
  runtime.workspaceSubmission.onCommitted(
    (changeID) => void deliveryController.reconcile(changeID).catch(() => {}),
  );
  refs.bindAgent({
    stopCoding: (changeID) => agentController.stop(changeID),
    onRuntimeActivity: () => agentController.runtimeActivityChanged(),
    onRuntimeReady: async (attemptID) => {
      await Promise.allSettled([
        agentController.dispatchPending({ attemptID }),
        deliveryController.reconcileAttempt(attemptID),
      ]);
    },
  });
  const ticketTrash = createTicketTrashController(
    database,
    runtimeController,
    agentController,
    deliveryController,
  );
  const knowledgeController = createKnowledgeController(database, forgeClient, undefined, {
    modelConnections,
  });
  await Promise.all([ticketTrash.recover(), knowledgeController.recover()]);

  const promptWorker = (cid: string, text: string, uid: string, cmd: string) =>
    agentController.prompt(cid, text, uid, cmd);
  const projectAgentController = createProjectAgentController(
    database,
    knowledgeController,
    mcpConnections,
    (cid, ctx) => agentController.retainedMessages(cid, ctx),
    {
      ...modelOpts,
      forge: forgeClient,
      forgeOrigin: { apiURL, publicURL: publicOrigin, owner },
      coordinator: { promptWorker, stopWorker: (cid) => agentController.stop(cid) },
    },
  );
  await projectAgentController.recover();

  let monitoringWorker: ReturnType<typeof createMonitoringWorker> | undefined;
  const monitoringController = createMonitoringController(
    database,
    runtimeSecret,
    kabiroOrigin,
    (id) => void monitoringWorker?.project(id).catch(reportFailure("Monitoring project run")),
  );
  monitoringWorker = createMonitoringWorker(database, {
    ...modelOpts,
    mcp: mcpConnections,
    code: knowledgeController,
    signingKey: runtimeSecret,
    prepare: clarifyProjectInput,
  });
  await monitoringWorker.recover();

  const systemTopologyController = createSystemTopologyController({
    database,
    forge: forgeClient,
    forgeOwner: owner,
    mcpConnections,
    runtimeHub,
  });
  const orchestratorTriggers = createOrchestratorTriggerRouter({
    database,
    forgeOwner: owner,
    promptWorker,
  });
  const wikiSourceUpdates = createWikiSourceUpdates({
    database,
    forge: forgeClient,
    apiURL,
    publicURL: publicOrigin,
    owner,
    receiverURL: config.wiki.receiverURL,
    signingKey: config.wiki.webhookSecret ?? runtimeSecret,
    reconcile: async (id) => {
      await Promise.allSettled([
        knowledgeController.reconcile(id),
        deliveryController.reconcileProject(id),
      ]);
    },
    hookEvents: ORCHESTRATOR_FORGE_EVENTS,
    onRepositoryEvent: async (event) => {
      if (event.event === "pull_request")
        void deliveryController
          .reconcileProject(event.projectID)
          .catch(reportFailure("Delivery webhook reconciliation"));
      return orchestratorTriggers.handleForgeEvent(event);
    },
  });

  const findProject = async (projectID: string) => {
    const [row] = await database.db
      .select({
        slug: projectTable.slug,
        url: projectTable.repositoryUrl,
        configuration: projectTable.actorTemplatePath,
        branch: projectTable.defaultBranch,
        knowledgeState: projectTable.knowledgeState,
        intentKind: sql<string | null>`${projectTable.setupState}->'repositoryIntent'->>'kind'`,
      })
      .from(projectTable)
      .where(eq(projectTable.id, projectID))
      .limit(1);
    return row;
  };
  const loadProject = async (projectID: string) => {
    const row = await findProject(projectID);
    if (!row) throw new Error("Project not found");
    return row;
  };

  const setupReadiness = createSetupReadiness({
    database,
    environments: platform.environmentController,
    signingKey: runtimeSecret,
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
      await forgeClient.protectBranch({
        repository: { owner, name: p.slug },
        branch: p.branch,
        protectedFiles: VERIFICATION_WORKFLOW_PATH,
      });
    },
    hook: async (projectID) => {
      await wikiSourceUpdates.ensure(projectID);
      const cur = (await loadProject(projectID)).knowledgeState?.["sourceUpdate"];
      const state =
        cur && typeof cur === "object" && !Array.isArray(cur)
          ? (cur as { state?: string }).state
          : undefined;
      if (state !== "ready") throw new Error("Repository hook needs retry");
    },
    wiki: async (projectID, userID, automatic) => {
      const gen = await knowledgeController.generate(projectID, userID, automatic);
      if (!gen) throw new Error("Wiki generation was not admitted");
      return z.uuid().parse(gen["id"]);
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
    forgeURL: apiURL,
    forgePublicURL: publicOrigin,
    forgeOwner: owner,
    resolveForgeSource: kabiroForgeSource,
    reconcileMainProtection: forgeAccess
      ? (pid, repo, branch, protectWorkflow) =>
          forgeAccess.protectMain(pid, repo, branch, protectWorkflow)
      : undefined,
    ready: (pid, uid) => setupReadiness.markConfigurationReady(pid, uid),
  });
  const projectSetup = createProjectSetupController({
    database,
    forge: forgeClient,
    forgeOwner: owner,
    forgeOrigin: transportOrigin,
    importOrigins: config.gitImportOrigins,
    createProjectIn,
    onCreated: async (projectID, userID) => {
      const kind = (await findProject(projectID))?.intentKind;
      void setupReadiness
        .start(projectID, userID, kind === "starter")
        .catch(reportFailure("Project preparation needs attention"));
      if (kind === "import")
        void setupInspection
          .start(projectID, userID, projectID)
          .catch(reportFailure("Project configuration inspection needs attention"));
    },
  });

  const ticketService = createTicketService({
    database,
    documents: createTicketDocumentController(database, (tx, input) =>
      projectAgentController.admitTechnicalIn(tx, input),
    ),
    trash: ticketTrash,
    changes: changeController,
    agent: agentController,
    planning: projectAgentController,
  });
  const planningService = createPlanningService(database);
  const buildDir = kabiroBuildDirectory();
  const serverFunctions: typeof import("../../start-server") = await import(
    pathToFileURL(resolve(buildDir, "server/entry.js")).href
  );
  const contextDeps = {
    session: platform.requireSession,
    services: {
      repositoryMirrors: createRepositoryMirrorController({
        database,
        forge: forgeClient,
        apiURL,
        publicURL: publicOrigin,
        owner,
        allowedOrigins: config.gitImportOrigins,
      }),
      learning: platform.learningService,
      inbox: createInboxService(database),
      planning: planningService,
      releases: releaseController,
      delivery: deliveryController,
      runtime: createRuntimeService({
        database,
        changes: changeController,
        runtime: runtimeController,
        previews: runtime.projectAppPreviews,
        closeBrowser: (id) => buildBrowserController.closeChange(id),
        cancelDelivery: (id) => deliveryController.cancel(id),
        revokeAttempt: (id) => runtimeAccess.revokeAttempt(id),
        suspendAttempt: (id) => runtimeHub.suspend(id),
      }),
      agent: createAgentService({ database, controller: agentController }),
      conversations: createConversationService({ database, controller: projectAgentController }),
      systemTopology: systemTopologyController,
      tickets: ticketService,
      usage: platform.usageService,
      models: platform.modelService,
      environments: platform.environmentController,
      access: runtime.accessService,
      sshKeys: runtime.userSSHKeys,
      sshGateway: runtime.workspaceSSHGateway,
      bootstrap: createBootstrapService({
        policy: () => platform.kabiroAuth.policy,
        forgeOrigins: { browser: publicOrigin, transport: transportOrigin },
        modelAvailability: async () =>
          config.fallbackModelConfigured ||
          Boolean(await readRoleConnectionReference(database.db, "build")),
        readInitialPlanning: createInitialPlanningReader(planningService),
      }),
      setup: { controller: projectSetup, inspection: setupInspection, readiness: setupReadiness },
      skills: platform.skillController,
      mcp: mcpConnections,
      monitoring: monitoringController,
      review: {
        get: visualReview.get,
        create: visualReview.create,
        update: visualReview.update,
        async send(
          userID: string,
          changeID: string,
          input: Parameters<typeof visualReview.dispatch>[2],
        ) {
          const result = await visualReview.dispatch(changeID, userID, input, (tx, t, c) =>
            agentController.admitPromptIn(tx, changeID, userID, t, c),
          );
          void agentController
            .dispatchPending({ changeID })
            .catch(reportFailure("Review correction dispatch needs reconciliation"));
          return result;
        },
      },
      attachments: runtime.attachmentStore,
      workspaces: { sources: workspaceSources, personalCoding: runtime.personalCoding },
      knowledge: knowledgeController,
    },
    maintenance: () => isInstallationInMaintenance(database, config.helmRelease),
  };
  const buildKabiroContext = createKabiroContextBuilder(contextDeps);
  const clientDir = resolve(buildDir, "client");

  return {
    changeController,
    agentController,
    deliveryController,
    knowledgeController,
    projectAgentController,
    monitoringWorker,
    monitoringRoutes: createMonitoringRoutes(monitoringController),
    wikiSourceUpdates,
    setupReadiness,
    externalMCP: createExternalKabiroMCP({
      database,
      kabiroAuth: platform.kabiroAuth,
      kabiroOrigin,
      workspaceSources,
      workspaceCommands: runtime.workspaceCommands,
      runtimeController,
      workspaceSubmission: runtime.workspaceSubmission,
      runtimeHub,
      planning: planningService,
      topology: systemTopologyController,
      monitoring: monitoringController,
      releases: releaseController,
      tickets: ticketService,
      setup: {
        readiness: (userID: string, projectID: string) => setupReadiness.status(projectID, userID),
        scanAdoption: scanRepositoryAdoption,
        validateFiles: validateAdoptionFiles,
        async listRepoPaths(_userID: string, projectID: string): Promise<string[]> {
          const url = (await findProject(projectID))?.url;
          const repository = url ? forgeRepositoryFromURL(url) : null;
          if (!repository) return [];
          const branch = await forgeClient.getDefaultBranch(repository);
          return (await forgeClient.listFiles(repository, branch.headSha)).map((e) => e.path);
        },
      },
    }),
    serverFunctionEndpoint: createServerFunctionEndpoint({
      origin: kabiroOrigin,
      ...contextDeps,
      handle: async (req, opts) => serverFunctions.default.fetch(req, opts),
      functionIDs: serverFunctions.functionIDs,
    }),
    staticAssets: createStaticAssets(
      clientDir,
      async (req) =>
        serverFunctions.default.fetch(req, { context: { kabiro: await buildKabiroContext(req) } }),
      { kabiroOrigin, pageHint: createPageHint(clientDir) },
    ),
    voiceRoutes: createVoiceRoutes({ config: config.voiceTranscription }),
  };
}
