import { resolve } from "node:path";
import { z } from "zod";
import { createKabiroAuth } from "#auth/server";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { createDatabase } from "#db/client";
import { notifyPersonalWorkspaceInvalidation } from "#db/invalidation";
import { createForgejoClient } from "#forge/forge";
import { createForgejoReleases } from "#forge/releases";
import { createAttemptOpenCodeClient, createOpenCodeEvents } from "../../agents/agent/api";
import { createBuildBrowserController } from "../../agents/agent/browser-controller";
import { createBuildBrowserEndpoint } from "../../agents/agent/browser-endpoint";
import { createCandidateReviewController } from "../../agents/agent/candidate-review";
import { createAgentController } from "../../agents/agent/controller";
import { createAgentService } from "../../agents/agent/service";
import {
  createOrchestratorTriggerRouter,
  ORCHESTRATOR_FORGE_EVENTS,
} from "../../agents/agent/triggers";
import { createVerificationTools } from "../../agents/agent/verification-tools";
import { createOpenBaoModelSecrets, readRoleConnectionReference } from "../../agents/models/api";
import { createModelConnections } from "../../agents/models/connections";
import { createModelSettingsController } from "../../agents/models/controller";
import { createModelRelay } from "../../agents/models/relay";
import { clarifyProjectInput } from "../../agents/orchestrator/api";
import { createProjectAgentController } from "../../agents/orchestrator/controller";
import { createSkillController } from "../../agents/skills/controller";
import { createBootstrapService, createInitialPlanningReader } from "../../app/bootstrap/service";
import { createDeliveryController } from "../../coding/delivery/controller";
import { createChangeIntegration } from "../../coding/delivery/integration";
import { createEnvironmentController } from "../../coding/environments/controller";
import { createOpenBaoEnvironmentSecrets } from "../../coding/environments/openbao";
import { createReleaseController, createReleaseSecrets } from "../../coding/releases/controller";
import { createVisualReviewController } from "../../coding/review/controller";
import { createReviewMedia } from "../../coding/review/media";
import { createReviewMediaRoutes } from "../../coding/review/media-routes";
import {
  createProjectAppPreviews,
  createRuntimeBootstrapEndpoint,
  createSubstrateBrowsers,
} from "../../coding/runtime/api";
import { createRuntimeController } from "../../coding/runtime/controller";
import { createRuntimeDemand } from "../../coding/runtime/demand";
import { RuntimeHub } from "../../coding/runtime/hub";
import { createIdleCompute } from "../../coding/runtime/idle";
import { configuredSubstrateInstallation } from "../../coding/runtime/substrate-config";
import { createSystemTopologyController } from "../../coding/system-topology/controller";
import { createEnsureWorkspaceReady } from "../../coding/workspace/compute-access";
import { createDeveloperIDERuntime } from "../../coding/workspace/developer-ide-runtime";
import { createPersonalCoding } from "../../coding/workspace/personal-coding";
import { createPersonalGit } from "../../coding/workspace/personal-git";
import {
  createWorkspaceSourceController,
  createWorkspaceSourceProtocol,
} from "../../coding/workspace/source-controller";
import { createWorkspaceSSHGateway } from "../../coding/workspace/ssh-gateway";
import { createWorkspaceSubmission } from "../../coding/workspace/submission";
import {
  createMCPConnections,
  createMCPOAuthCallback,
  createMCPSecrets,
} from "../../integrations/mcp/connections";
import { createExternalKabiroMCP } from "../../integrations/mcp/external";
import { createMonitoringController } from "../../integrations/monitoring/controller";
import { createMonitoringRoutes } from "../../integrations/monitoring/routes";
import { createMonitoringWorker } from "../../integrations/monitoring/worker";
import { createRepositoryMirrorController } from "../../integrations/repository-mirrors/controller";
import { createVoiceRoutes } from "../../integrations/voice/routes";
import { createAttachmentRoutes } from "../../planning/attachments/routes";
import { createAttachmentStore } from "../../planning/attachments/store";
import { createAttachmentTools } from "../../planning/attachments/tools";
import { createPlanningService } from "../../planning/board/service";
import { createInboxService } from "../../planning/inbox/service";
import { createKnowledgeController } from "../../planning/knowledge/controller";
import { kabiroForgeSource } from "../../planning/knowledge/forge-source";
import { createWikiSourceUpdates } from "../../planning/knowledge/source-updates";
import { createProjectIn } from "../../planning/projects/creation";
import { createTicketService } from "../../planning/tickets/service";
import { createTicketTrashController } from "../../planning/tickets/trash";
import { CommandError } from "../../shared/command-error";
import { projectAuthorityIn } from "../access/authority";
import { createForgeAccessReconciliation } from "../access/forge";
import { createRuntimeAccess } from "../access/runtime";
import { createAccessRevocation, createAccessService } from "../access/service";
import { createUserSSHKeys } from "../access/ssh-keys";
import { kabiroProcedures } from "../rpc/procedures";
import { createRpcEndpoint } from "../rpc/server";
import { scanRepositoryAdoption, validateAdoptionFiles } from "../setup/configuration";
import { createProjectSetupController } from "../setup/controller";
import { createSetupReadiness } from "../setup/readiness";
import { createUsagePolicy } from "../usage/policy";
import { kabiroBuildDirectory } from "./build-directory";
import { readServerConfig } from "./config";
import { logFailure, reportFailure } from "./failure-log";
import { createReadInvalidationHub } from "./invalidation-hub";
import { createStaticAssets } from "./static-assets";

async function createKabiroCore() {
  const config = readServerConfig();
  const nativeSetup = configuredSubstrateInstallation();
  if (!nativeSetup) throw new Error("Kabiro requires its Substrate installation configuration");

  const { kabiroOrigin, modelAllowedOrigins, forge } = config;
  const { apiURL, owner, token, adminToken, transportOrigin, publicOrigin } = forge;
  const database = createDatabase();
  const readInvalidationHub = createReadInvalidationHub(database);
  const runtimeSecret = kabiroSigningSecret();

  let runtimeController: ReturnType<typeof createRuntimeController> | undefined;
  let buildBrowserController: ReturnType<typeof createBuildBrowserController> | undefined;
  let agentController: ReturnType<typeof createAgentController> | undefined;
  let deliveryController: ReturnType<typeof createDeliveryController> | undefined;

  const runtimeHub = new RuntimeHub(async (attemptID, phase, error) => {
    if (!runtimeController)
      throw new Error("Kabiro runtime controller was invoked before wiring completed");
    await runtimeController.status(attemptID, phase, error);
    try {
      agentController?.runtimeActivityChanged();
      if (phase === "ready" || phase === "failed" || phase === "stopped")
        await Promise.allSettled([
          agentController?.dispatchPending({ attemptID }),
          deliveryController?.reconcileAttempt(attemptID),
        ]);
      if (phase === "ready") await buildBrowserController?.recover(attemptID);
    } catch (cause) {
      logFailure("Runtime work reconciliation needs another observation", cause, {
        component: "runtime-hub",
        attemptId: attemptID,
      });
    }
  });
  runtimeHub.onConnectivityChange((workspaceID, event) => {
    if (
      (event !== "connected" && event !== "disconnected") ||
      !z.uuid().safeParse(workspaceID).success
    )
      return;
    void notifyPersonalWorkspaceInvalidation(database.db, { workspaceId: workspaceID }).catch(
      (cause) =>
        logFailure("Runtime connectivity SSE invalidation failed", cause, {
          component: "runtime-hub",
          workspaceId: workspaceID,
        }),
    );
  });

  const runtimeAccess = createRuntimeAccess(database, (m) => runtimeHub.revokeAccess(m));
  const kabiroAuth = createKabiroAuth(database, undefined, {
    onSessionsInvalidated: () => {
      runtimeAccess.revokeAll();
      runtimeHub.revokeSession();
    },
  });
  await kabiroAuth.bootstrap();
  const policy = () => kabiroAuth.policy;

  const forgeClient = createForgejoClient({ apiURL, token });
  const forgeAccess = adminToken
    ? createForgeAccessReconciliation({
        database,
        forge: createForgejoClient({ apiURL, token: adminToken }),
        owner,
      })
    : undefined;
  const protectChange = async (changeID: string, writers: readonly string[], msg: string) => {
    if (!forgeAccess) throw new CommandError("unavailable", msg);
    await forgeAccess.protectChange(changeID, writers);
  };
  const stopCoding = (changeID: string, optional = false) => {
    if (agentController) return agentController.stop(changeID);
    if (optional) return Promise.resolve();
    throw new CommandError("unavailable", "Coding Stop is not ready; compute was retained");
  };

  const modelSettings = createModelSettingsController(database);
  const modelConnections = createModelConnections(database, createOpenBaoModelSecrets(), [
    ...modelAllowedOrigins,
  ]);
  const modelOpts = { modelSettings, modelConnections, modelAllowedOrigins };
  const environmentSecrets = createOpenBaoEnvironmentSecrets();
  const environmentController = createEnvironmentController(database, environmentSecrets);
  const mcpConnections = createMCPConnections(database, createMCPSecrets(), kabiroOrigin);
  const reviewMedia = createReviewMedia(database);
  const attachmentStore = createAttachmentStore(database);
  const visualReview = createVisualReviewController(database);
  const substrateBrowsers = createSubstrateBrowsers(
    database,
    runtimeHub,
    runtimeSecret,
    nativeSetup,
  );
  buildBrowserController = createBuildBrowserController(database, runtimeSecret, substrateBrowsers);
  runtimeController = createRuntimeController(database, runtimeHub, runtimeSecret, {
    configuration: nativeSetup,
    stopCoding: async (changeID) => void (await stopCoding(changeID)),
    forge: forgeClient,
    forgeConfig: { apiURL, publicURL: publicOrigin, owner },
  });

  const ensureWorkspaceReady = createEnsureWorkspaceReady(database, runtimeHub, runtimeController);
  const workspaceSources = createWorkspaceSourceController(database, runtimeHub, {
    wakeForAccess: (workspaceID, userID, signal, write = true, authorized) =>
      ensureWorkspaceReady(workspaceID, userID, {
        write,
        sourceOnly: true,
        ...(signal ? { signal } : {}),
        ...(authorized ? { authorized } : {}),
      }),
  });
  const userSSHKeys = createUserSSHKeys(database);
  const personalGit = createPersonalGit(database, runtimeHub);
  const developerIDERuntime = createDeveloperIDERuntime(
    database,
    runtimeController,
    runtimeHub,
    personalGit,
  );
  const accessRevocation = createAccessRevocation({
    database,
    revokeRuntime: (uid) => {
      runtimeAccess.revokeUser(uid);
      runtimeHub.revokeSession({ userID: uid });
    },
    reconcileSources: (uid) => workspaceSources.reconcileUserAccess(uid),
    stopRuntime: (aid) => runtimeController.stop(aid),
    stopAgent: (cid) => stopCoding(cid, true),
  });
  const workspaceSubmission = createWorkspaceSubmission(
    database,
    runtimeHub,
    forgeClient,
    { username: owner, password: token },
    {
      protect: (id, writers) =>
        protectChange(id, writers, "Forge writing authority is not configured"),
    },
  );
  const workspaceSSHGateway = createWorkspaceSSHGateway({
    database,
    sshKeys: userSSHKeys,
    runtimeHub,
    runtimeController,
    ensureReady: ensureWorkspaceReady,
    runtimeAccess,
    kabiroOrigin,
    policy,
    hostKeySecret: runtimeSecret,
  });
  const releaseController = createReleaseController({
    database,
    signingKey: runtimeSecret,
    secrets: createReleaseSecrets(),
    runtime: runtimeController,
    forge: forgeClient,
    publication: createForgejoReleases({ apiURL, token, ...(adminToken ? { adminToken } : {}) }),
    publicURL: publicOrigin,
  });
  const observeRecoveredRuntimes = await runtimeController.recover();

  const openCodeEvents = createOpenCodeEvents((id) => createAttemptOpenCodeClient(runtimeHub, id));
  agentController = createAgentController(
    database,
    runtimeHub,
    runtimeController,
    buildBrowserController,
    {
      settings: modelSettings,
      connections: modelConnections,
      allowedOrigins: modelAllowedOrigins,
      events: openCodeEvents,
    },
  );
  deliveryController = createDeliveryController(
    database,
    runtimeController,
    agentController,
    (id) => protectChange(id, [], "Forge branch retirement is not configured"),
    { client: forgeClient, owner },
    {
      integration: createChangeIntegration(
        database,
        runtimeHub,
        agentController,
        runtimeController,
      ),
      onReady: (id) => agentController.dispatchPending({ changeID: id }).then(() => {}),
      protectNewBranch: (id) => protectChange(id, [owner], "Forge protection is not configured"),
    },
  );
  const reconcileDelivery = (id: string) => void deliveryController.reconcile(id).catch(() => {});
  agentController.onCandidateCommitted(reconcileDelivery);
  workspaceSubmission.onCommitted(reconcileDelivery);

  const ticketTrash = createTicketTrashController(
    database,
    runtimeController,
    agentController,
    deliveryController,
  );
  const knowledgeController = createKnowledgeController(database, forgeClient, undefined, {
    modelConnections,
  });
  await Promise.all([
    deliveryController.recover(),
    buildBrowserController.recover(),
    agentController.recover(),
    ticketTrash.recover(),
    knowledgeController.recover(),
  ]);

  const promptWorker = (cid: string, text: string, uid: string, cmd: string) =>
    agentController.prompt(cid, text, uid, cmd);
  const projectAgentController = createProjectAgentController(
    database,
    knowledgeController,
    mcpConnections,
    {
      ...modelOpts,
      coordinator: { promptWorker, stopWorker: (cid) => agentController.stop(cid) },
    },
  );
  const monitoringWorker = createMonitoringWorker(database, {
    ...modelOpts,
    mcp: mcpConnections,
    code: knowledgeController,
    prepare: clarifyProjectInput,
  });
  const monitoringController = createMonitoringController(
    database,
    kabiroOrigin,
    (id) => void monitoringWorker.project(id).catch(reportFailure("Monitoring project run")),
  );
  await monitoringWorker.recover();

  const systemTopologyController = createSystemTopologyController({
    database,
    forge: forgeClient,
    forgeOwner: owner,
    mcpConnections,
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

  const setupReadiness = createSetupReadiness({
    database,
    environments: environmentController,
    signingKey: runtimeSecret,
    forge: forgeClient,
    forgeURL: apiURL,
    forgePublicURL: publicOrigin,
    forgeOwner: owner,
    resolveForgeSource: kabiroForgeSource,
    ensureHook: (pid) => wikiSourceUpdates.ensure(pid),
    generateWiki: (pid, uid, auto) => knowledgeController.generate(pid, uid, auto),
    ensurePreview: (pid, uid) => runtimeController.ensureStaging(pid, uid),
  });
  const projectSetup = createProjectSetupController({
    database,
    forge: forgeClient,
    forgeOwner: owner,
    forgeOrigin: transportOrigin,
    importOrigins: config.gitImportOrigins,
    createProjectIn,
    onCreated: setupReadiness.onCreated,
  });

  const ticketService = createTicketService({
    database,
    trash: ticketTrash,
    delivery: deliveryController,
    agent: agentController,
  });
  const planningService = createPlanningService(database);
  const previews = createProjectAppPreviews(
    database,
    forgeClient,
    (id) => runtimeHub.appChannels(id),
    (id, ch) => {
      const p = runtimeHub.processes(id).find((c) => c.name === ch);
      return p
        ? { state: p.state, ...(p.exitCode === undefined ? {} : { exitCode: p.exitCode }) }
        : undefined;
    },
  );

  const services = {
    repositoryMirrors: createRepositoryMirrorController({
      database,
      forge: forgeClient,
      apiURL,
      publicURL: publicOrigin,
      owner,
      allowedOrigins: config.gitImportOrigins,
    }),
    inbox: createInboxService(database),
    planning: planningService,
    releases: releaseController,
    delivery: deliveryController,
    runtime: runtimeController,
    async projectLifecycle(userID: string, projectID: string) {
      await projectAuthorityIn(database.db, userID, projectID);
      const [changes, attempts, previewList] = await Promise.all([
        deliveryController.listLifecycle(projectID),
        runtimeController.list(projectID, userID),
        previews(projectID, userID),
      ]);
      return { changes, attempts, previews: previewList };
    },
    agent: createAgentService({ database, controller: agentController }),
    conversations: projectAgentController,
    systemTopology: systemTopologyController,
    tickets: ticketService,
    usage: createUsagePolicy(database),
    modelSettings,
    modelConnections,
    environments: environmentController,
    access: createAccessService({
      database,
      identity: kabiroAuth,
      async revokeMember(projectID, userID) {
        await runtimeAccess.revokeMember(projectID, userID);
        runtimeHub.revokeSession({ projectID, userID });
        await workspaceSources.revokeMember(projectID, userID);
      },
      revokeAccount: accessRevocation.revokeAccount,
    }),
    sshKeys: userSSHKeys,
    sshGateway: workspaceSSHGateway,
    bootstrap: createBootstrapService({
      policy,
      forgeOrigins: { browser: publicOrigin, transport: transportOrigin },
      modelAvailability: async () =>
        config.fallbackModelConfigured ||
        Boolean(await readRoleConnectionReference(database.db, "build")),
      readInitialPlanning: createInitialPlanningReader(planningService),
    }),
    setup: {
      controller: projectSetup,
      inspection: setupReadiness.inspection,
      readiness: setupReadiness,
    },
    skills: createSkillController(database),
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
        return visualReview.dispatch(changeID, userID, input, (tx, t, c) =>
          agentController.admitPromptIn(tx, changeID, userID, t, c),
        );
      },
    },
    attachments: attachmentStore,
    workspaces: {
      sources: workspaceSources,
      personalCoding: createPersonalCoding(
        database,
        runtimeHub,
        modelSettings,
        personalGit,
        openCodeEvents,
      ),
    },
    knowledge: knowledgeController,
  };

  return {
    kabiroAuth,
    environmentSecrets,
    mcpOAuthCallback: createMCPOAuthCallback(mcpConnections),
    runtimeHub,
    runtimeBootstrapEndpoint: createRuntimeBootstrapEndpoint(
      database,
      environmentSecrets,
      runtimeSecret,
    ),
    relayModel: createModelRelay(database, runtimeSecret, undefined, modelConnections),
    reviewMedia,
    reviewMediaRoutes: createReviewMediaRoutes(reviewMedia),
    attachmentRoutes: createAttachmentRoutes(attachmentStore),
    buildBrowserController,
    substrateBrowsers,
    buildBrowserEndpoint: createBuildBrowserEndpoint(
      buildBrowserController,
      createCandidateReviewController(database),
      createAttachmentTools(database, attachmentStore),
      createVerificationTools(database, forgeClient),
      { database, connections: mcpConnections },
    ),
    runtimeAccess,
    workspaceSubmission,
    sourceProtocol: createWorkspaceSourceProtocol(workspaceSources),
    idleCompute: createIdleCompute(database, runtimeHub, runtimeController),
    developerIDERuntime,
    observeRecoveredRuntimes,
    openCodeEvents,
    demandRuntime: createRuntimeDemand(runtimeController, runtimeHub),
    agentController,
    monitoringWorker,
    monitoringRoutes: createMonitoringRoutes(monitoringController),
    wikiSourceUpdates,
    externalMCP: createExternalKabiroMCP({
      database,
      kabiroAuth,
      kabiroOrigin,
      workspaceSources,
      runtimeController,
      workspaceSubmission,
      runtimeHub,
      planning: planningService,
      topology: systemTopologyController,
      monitoring: monitoringController,
      releases: releaseController,
      tickets: ticketService,
      delivery: deliveryController,
      review: visualReview,
      setup: {
        readiness: (uid: string, pid: string) => setupReadiness.status(pid, uid),
        scanAdoption: scanRepositoryAdoption,
        validateFiles: validateAdoptionFiles,
        listRepoPaths: setupReadiness.listRepoPaths,
      },
    }),
    services,
    staticAssets: createStaticAssets(resolve(kabiroBuildDirectory(), "client"), { kabiroOrigin }),
    voiceRoutes: createVoiceRoutes({ config: config.voiceTranscription }),
    database,
    readInvalidationHub,
    kabiroHost: config.kabiroHost,
    kabiroPort: config.kabiroPort,
    kabiroOrigin,
    startupID: config.startupID,
    forgeConfig: { apiURL, token, owner, publicURL: publicOrigin },
  };
}

export type KabiroServices = Awaited<ReturnType<typeof createKabiroCore>>["services"];

export async function createKabiroApplication() {
  const core = await createKabiroCore();
  return {
    ...core,
    rpcEndpoint: createRpcEndpoint({
      origin: core.kabiroOrigin,
      session: (request) => core.kabiroAuth.session(request),
      services: core.services,
      procedures: kabiroProcedures,
    }),
  };
}
export type KabiroApplication = Awaited<ReturnType<typeof createKabiroApplication>>;
