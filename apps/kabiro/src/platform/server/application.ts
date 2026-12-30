import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { createKabiroAuth } from "#auth/server";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { createDatabase } from "#db/client";
import { notifyInvalidation, notifyPersonalWorkspaceInvalidation } from "#db/invalidation";
import { workspace } from "#db/schema";
import { createForgejoClient } from "#forge/forge";
import { createForgejoReleases } from "#forge/releases";
import { createAttemptOpenCodeClient, createOpenCodeSessions } from "../../agents/agent/api";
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
import { createModelsController } from "../../agents/models/api";
import { createModelRelay } from "../../agents/models/relay";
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
  createRequestScopedActorLister,
  createRuntimeBootstrapEndpoint,
  createSubstrateBrowsers,
} from "../../coding/runtime/api";
import { createRuntimeController } from "../../coding/runtime/controller";
import { executeKanikoWorkImageBuild } from "../../coding/runtime/work-image-executor";
import { createEnsureWorkspaceReady, createRuntimeDemand } from "../../coding/runtime/demand";
import { RuntimeHub } from "../../coding/runtime/hub";
import { createIdleCompute } from "../../coding/runtime/idle";
import { configuredSubstrateInstallation } from "../../coding/runtime/substrate-config";
import { createSystemTopologyController } from "../../coding/system-topology/controller";
import { createDeveloperIDERuntime } from "../../coding/workspace/developer-ide-runtime";
import { createPersonalCoding } from "../../coding/workspace/personal-coding";
import { createPersonalGit } from "../../coding/workspace/personal-git";
import {
  createWorkspaceSourceController,
  createWorkspaceSourceProtocol,
} from "../../coding/workspace/source-controller";
import { createWorkspaceSSHGateway } from "../../coding/workspace/ssh-gateway";
import { createWorkspaceSubmission } from "../../coding/workspace/submission";
import { createMCPController } from "../../integrations/mcp/controller";
import { createExternalKabiroMCP } from "../../integrations/mcp/external";
import { createMonitoringController } from "../../integrations/monitoring/controller";
import { createMonitoringRoutes } from "../../integrations/monitoring/routes";
import { createRepositoryMirrorController } from "../../integrations/repository-mirrors/controller";
import { createVoiceRoutes } from "../../integrations/voice/routes";
import { createAttachmentRoutes } from "../../planning/attachments/routes";
import { createAttachmentStore } from "../../planning/attachments/store";
import { createAttachmentTools } from "../../planning/attachments/tools";
import { createPlanningService } from "../../planning/board/service";
import { createInboxService } from "../../planning/inbox/service";
import { createKnowledgeController } from "../../planning/knowledge/controller";
import { createWikiSourceUpdates } from "../../planning/knowledge/source-updates";
import { createEpicRunController } from "../../planning/tickets/epic-run";
import { createTicketService } from "../../planning/tickets/service";
import { createTicketTrashController } from "../../planning/tickets/trash";
import { CommandError } from "../../shared/command-error";
import { projectAccessIn } from "../access/authority";
import { createForgeAccessReconciliation } from "../access/forge";
import { createRuntimeAccess } from "../access/runtime";
import { createAccessRevocation, createAccessService } from "../access/service";
import { createUserSSHKeys } from "../access/ssh-keys";
import { kabiroProcedures } from "../rpc/procedures";
import { createRpcEndpoint } from "../rpc/server";
import { scanRepositoryAdoption, validateAdoptionFiles } from "../setup/configuration";
import { createProjectSetupController } from "../setup/controller";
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
  let epicRunController: ReturnType<typeof createEpicRunController> | undefined;

  const runtimeHub = new RuntimeHub(async (attemptID, phase, error) => {
    if (!runtimeController)
      throw new Error("Kabiro runtime controller was invoked before wiring completed");
    await runtimeController.status(attemptID, phase, error);
    try {
      if (phase === "ready" || phase === "failed" || phase === "stopped")
        await deliveryController?.reconcileAttempt(attemptID);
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
  runtimeHub.onChannelsChange((workspaceID) => {
    if (!z.uuid().safeParse(workspaceID).success) return;
    void (async () => {
      const [row] = await database.db
        .select({ projectID: workspace.projectId })
        .from(workspace)
        .where(eq(workspace.id, workspaceID))
        .limit(1);
      if (row)
        await notifyInvalidation(database.db, { projectId: row.projectID, scope: "lifecycle" });
    })().catch((cause) =>
      logFailure("Runtime channel SSE invalidation failed", cause, {
        component: "runtime-hub",
        workspaceId: workspaceID,
      }),
    );
  });

  const runtimeAccess = createRuntimeAccess(database, (m) => runtimeHub.revokeAccess(m));
  const revokeUserSessions = (uid: string) => {
    runtimeAccess.revokeUser(uid);
    runtimeHub.revokeSession({ userID: uid });
    void notifyInvalidation(database.db, { kind: "auth", userId: uid }).catch(() => {});
  };
  const kabiroAuth = createKabiroAuth(database, undefined, {
    onSessionsInvalidated: (uid) => {
      if (uid) revokeUserSessions(uid);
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

  const models = createModelsController(database, { allowedOrigins: modelAllowedOrigins });
  const modelOpts = { models };
  const environmentSecrets = createOpenBaoEnvironmentSecrets();
  const environmentController = createEnvironmentController(database, environmentSecrets);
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
  });

  const ensureWorkspaceReady = createEnsureWorkspaceReady(database, runtimeHub, runtimeController);
  const workspaceSources = createWorkspaceSourceController(
    database,
    runtimeHub,
    ensureWorkspaceReady,
  );
  const userSSHKeys = createUserSSHKeys(database, {
    onKeyRemoved: (keyID) => runtimeAccess.revokeSSHKey(keyID),
  });
  const personalGit = createPersonalGit(database, runtimeHub);
  const developerIDERuntime = createDeveloperIDERuntime(
    database,
    runtimeController,
    runtimeHub,
    personalGit,
  );
  const accessRevocation = createAccessRevocation({
    database,
    revokeRuntime: revokeUserSessions,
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
  const forgePublication = createForgejoReleases({
    apiURL,
    token,
    ...(adminToken ? { adminToken } : {}),
  });
  const releaseController = createReleaseController({
    database,
    signingKey: runtimeSecret,
    secrets: createReleaseSecrets(),
    runtime: runtimeController,
    forge: forgeClient,
    publication: forgePublication,
    publicURL: publicOrigin,
  });
  const observeRecoveredRuntimes = await runtimeController.recover();

  const openCodeSessions = createOpenCodeSessions((id) =>
    createAttemptOpenCodeClient(runtimeHub, id),
  );
  agentController = createAgentController(
    database,
    runtimeHub,
    runtimeController,
    buildBrowserController,
    {
      controller: models,
      sessions: openCodeSessions,
      forge: forgeClient,
      onControlChanged: (workspaceID, allowedUserID) => {
        runtimeAccess.revokeWorkspaceSSH(workspaceID, allowedUserID ?? undefined);
        runtimeHub.revokeWorkspaceSockets(workspaceID, allowedUserID ?? undefined);
      },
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
      protectNewBranch: (id) => protectChange(id, [owner], "Forge protection is not configured"),
      onDelivered: (pid, tid, uid) =>
        epicRunController?.onTicketDelivered(pid, tid, uid) ?? Promise.resolve(),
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
  const knowledgeController = createKnowledgeController(database, forgeClient);
  await agentController.recover();
  await Promise.all([
    deliveryController.sweep(),
    buildBrowserController.recover(),
    ticketTrash.recover(),
  ]);

  const promptWorker = (cid: string, text: string, uid: string, cmd: string) =>
    agentController.prompt(cid, text, uid, cmd);
  const projectAgentController = createProjectAgentController(database, knowledgeController, {
    listRepoPaths: (uid, pid) => projectSetup.listRepoPaths(uid, pid),
    ...modelOpts,
    coordinator: {
      promptWorker,
      stopWorker: (cid) => agentController.stop(cid),
      readChecks: (id) => deliveryController.get(id),
    },
  });
  const monitoringController = createMonitoringController(database, kabiroOrigin);

  const systemTopologyController = createSystemTopologyController({
    database,
    forge: forgeClient,
    forgeOwner: owner,
  });
  const orchestratorTriggers = createOrchestratorTriggerRouter({
    database,
    forgeOwner: owner,
    promptWorker: (cid, text, uid, cmd) =>
      agentController.prompt(cid, text, uid, cmd, false, false),
  });
  const wikiSourceUpdates = createWikiSourceUpdates({
    database,
    forge: forgeClient,
    receiverURL: config.wiki.receiverURL,
    signingKey: config.wiki.webhookSecret ?? runtimeSecret,
    reconcile: async (id) => {
      await deliveryController.reconcileProject(id);
      void projectSetup
        .reconcileWorkImage(id)
        .catch(reportFailure("Automatic work-image reconciliation"));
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

  const ticketService = createTicketService({
    database,
    trash: ticketTrash,
    delivery: deliveryController,
    agent: agentController,
  });
  const projectSetup = createProjectSetupController({
    database,
    forge: forgeClient,
    forgeOwner: owner,
    forgeOrigin: transportOrigin,
    forgePublicURL: publicOrigin,
    forgeActorURL: process.env["KABIRO_FORGEJO_ACTOR_URL"]?.trim() || undefined,
    importOrigins: config.gitImportOrigins,
    environments: environmentController,
    publication: forgePublication,
    kanikoImage: process.env["KABIRO_KANIKO_IMAGE"]?.trim() || undefined,
    executeWorkImageBuild: executeKanikoWorkImageBuild,
    signingKey: runtimeSecret,
    ensureHook: (pid) => wikiSourceUpdates.ensure(pid),
    ensurePreview: (pid, uid) => runtimeController.ensureStaging(pid, uid),
    // Background onboarding setup never inherits personal model/skill configuration.
    startSetupTicket: (uid, tid) => ticketService.implement(uid, tid, { personal: false }),
  });
  epicRunController = createEpicRunController({
    database,
    // Background Epic Run waves never inherit personal model/skill configuration.
    implementTicket: (uid, tid) => ticketService.implement(uid, tid, { personal: false }),
  });
  await epicRunController.recover();
  const planningService = createPlanningService(database);
  const previews = createProjectAppPreviews(
    database,
    forgeClient,
    (id, ch) => {
      const p = runtimeHub.processes(id).find((c) => c.name === ch);
      return p
        ? { state: p.state, ...(p.exitCode === undefined ? {} : { exitCode: p.exitCode }) }
        : undefined;
    },
    runtimeHub.adHocPorts,
  );

  const services = {
    repositoryMirrors: createRepositoryMirrorController({
      database,
      forge: forgeClient,
      apiURL,
      publicURL: publicOrigin,
      owner,
      allowedOrigins: config.gitImportOrigins,
      resolveAllowedOrigins: () => projectSetup.resolveImportOrigins(),
    }),
    inbox: createInboxService(database),
    planning: planningService,
    epicRun: epicRunController,
    releases: releaseController,
    delivery: deliveryController,
    runtime: runtimeController,
    async projectLifecycle(userID: string, projectID: string) {
      const access = await projectAccessIn(database.db, userID, projectID);
      const actorControl = createRequestScopedActorLister();
      const [changes, attempts, previewList] = await Promise.all([
        deliveryController.listLifecycle(projectID, actorControl),
        runtimeController.list(projectID, userID, actorControl, { trustedProjectAccess: true }),
        previews(projectID, userID, actorControl, {
          trustedProjectAccess: true,
          canDevelop: access.develop,
        }).catch(() => []),
      ]);
      return { changes, attempts, previews: previewList };
    },
    agent: createAgentService({ database, controller: agentController }),
    conversations: projectAgentController,
    systemTopology: systemTopologyController,
    tickets: ticketService,
    usage: createUsagePolicy(database),
    models,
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
        Boolean((await models.resolveRole("build", database.db)).modelConnection),
      personalSandboxEnabled: () => projectSetup.isPersonalSandboxEnabled(),
      readInitialPlanning: createInitialPlanningReader(planningService),
    }),
    setup: {
      controller: projectSetup,
    },
    skills: createSkillController(database),
    mcp: createMCPController(database),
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
      submission: workspaceSubmission,
      personalCoding: createPersonalCoding(
        database,
        runtimeHub,
        models,
        personalGit,
        openCodeSessions,
        reconcileDelivery,
        buildBrowserController,
      ),
    },
    knowledge: knowledgeController,
  };

  await services.workspaces.personalCoding.recover();
  return {
    kabiroAuth,
    runtimeSecret,
    environmentSecrets,
    runtimeHub,
    runtimeBootstrapEndpoint: createRuntimeBootstrapEndpoint(
      database,
      environmentSecrets,
      runtimeSecret,
      undefined,
      models,
    ),
    relayModel: createModelRelay(database, runtimeSecret, undefined, models, openCodeSessions),
    reviewMedia,
    reviewMediaRoutes: createReviewMediaRoutes(reviewMedia),
    attachmentRoutes: createAttachmentRoutes(attachmentStore),
    buildBrowserController,
    substrateBrowsers,
    buildBrowserEndpoint: createBuildBrowserEndpoint(
      buildBrowserController,
      createCandidateReviewController(database, {
        media: reviewMedia,
        runProbe: async ({ attemptID, commitSha, command }) => {
          const op = await runtimeHub.parentOperation(attemptID, {
            operationId: crypto.randomUUID(),
            action: "review-probe",
            data: JSON.stringify({ command, commitSha }),
          });
          const parsed = op.data
            ? (JSON.parse(op.data) as { exitCode?: unknown; output?: unknown })
            : {};
          return {
            exitCode: typeof parsed.exitCode === "number" ? parsed.exitCode : 1,
            output: typeof parsed.output === "string" ? parsed.output : "",
          };
        },
      }),
      createAttachmentTools(database, attachmentStore),
      createVerificationTools(database, forgeClient),
      { database },
    ),
    runtimeAccess,
    workspaceSubmission,
    sourceProtocol: createWorkspaceSourceProtocol(workspaceSources),
    idleCompute: createIdleCompute(database, runtimeHub, runtimeController),
    developerIDERuntime,
    observeRecoveredRuntimes,
    openCodeSessions,
    demandRuntime: createRuntimeDemand(runtimeController, runtimeHub),
    agentController,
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
        scanAdoption: scanRepositoryAdoption,
        validateFiles: validateAdoptionFiles,
        listRepoPaths: projectSetup.listRepoPaths,
      },
    }),
    services,
    staticAssets: createStaticAssets(resolve(kabiroBuildDirectory(), "client"), { kabiroOrigin }),
    voiceRoutes: createVoiceRoutes({ url: config.voiceTranscriptionURL }),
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
