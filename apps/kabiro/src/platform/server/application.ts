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
import { createReviewMedia, createReviewMediaRoutes } from "../../coding/review/media";
import {
  createProjectAppPreviews,
  createRequestScopedActorLister,
  createRuntimeAssignmentResolver,
  createSubstrateBrowsers,
} from "../../coding/runtime/api";
import { createRuntimeController } from "../../coding/runtime/controller";
import { createEnsureWorkspaceReady, createRuntimeDemand } from "../../coding/runtime/demand";
import { RuntimeHub } from "../../coding/runtime/hub";
import { createIdleCompute } from "../../coding/runtime/idle";
import { configuredSubstrateInstallation } from "../../coding/runtime/substrate-config";
import { createWorkImageExecutor } from "../../coding/runtime/api";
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
import { createPushNotificationService } from "../notifications/service";
import { kabiroProcedures } from "../rpc/procedures";
import { createRpcEndpoint } from "../rpc/server";
import { scanRepositoryAdoption, validateAdoptionFiles } from "../setup/configuration";
import { createProjectSetupController } from "../setup/controller";
import { createWebLookupLimiter, webSearchEnabled } from "../setup/web-tools";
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
  const runtimeSecret = kabiroSigningSecret();
  const pushNotifications = createPushNotificationService(database, {
    signingSecret: runtimeSecret,
    kabiroOrigin,
  });
  const readInvalidationHub = createReadInvalidationHub(database, {
    onPush: (event) => pushNotifications.dispatchInboxPush(event),
  });

  // 1. Construct services. Constructor callbacks stay dormant until recovery starts.
  const runtimeHub = new RuntimeHub(async (attemptID, phase) => {
    await runtimeController.status(attemptID);
    try {
      if (phase === "ready" || phase === "failed" || phase === "stopped")
        await Promise.all([
          deliveryController.reconcileAttempt(attemptID),
          releaseController.reconcileAttempt(attemptID),
        ]);
      if (phase === "ready") await buildBrowserController.recover(attemptID);
    } catch (cause) {
      logFailure("Runtime work reconciliation needs another observation", cause, {
        component: "runtime-hub",
        attemptId: attemptID,
      });
    }
  });
  runtimeHub.onConnectivityChange((workspaceID, event) => {
    if (event === "disconnected") {
      relayModel.revokeWorkspace(workspaceID);
      void buildBrowserController
        .revokeWorkspace(workspaceID)
        .catch(reportFailure("Browser runtime revocation failed"));
    }
    if (
      (event !== "connected" && event !== "disconnected") ||
      !z.uuid().safeParse(workspaceID).success
    )
      return;
    void notifyPersonalWorkspaceInvalidation(database.db, { workspaceId: workspaceID }).catch(
      reportFailure("Runtime connectivity SSE invalidation failed", {
        component: "runtime-hub",
        workspaceId: workspaceID,
      }),
    );
  });
  runtimeHub.onChannelsChange((workspaceID) => {
    if (!z.uuid().safeParse(workspaceID).success) return;
    void database.db
      .select({ projectID: workspace.projectId })
      .from(workspace)
      .where(eq(workspace.id, workspaceID))
      .limit(1)
      .then(
        ([row]) =>
          row &&
          notifyInvalidation(database.db, [
            { projectId: row.projectID, scope: "workspace", resourceId: workspaceID },
            { projectId: row.projectID, scope: "lifecycle" },
          ]),
      )
      .catch(
        reportFailure("Runtime channel SSE invalidation failed", {
          component: "runtime-hub",
          workspaceId: workspaceID,
        }),
      );
  });

  const runtimeAccess = createRuntimeAccess(database, (m) => runtimeHub.revokeAccess(m));
  const revokeUserSessions = (uid: string) => {
    relayModel.revokeUser(uid);
    void buildBrowserController
      .revokeUser(uid)
      .catch(reportFailure("Browser user revocation failed"));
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
  const models = createModelsController(database, { allowedOrigins: modelAllowedOrigins });
  const environmentSecrets = createOpenBaoEnvironmentSecrets();
  const environmentController = createEnvironmentController(database, environmentSecrets, {
    onMainPreviewUpdated: (pid, uid) =>
      runtimeController
        .refreshActiveStaging(pid, uid)
        .catch(reportFailure("Staging environment refresh failed")),
  });
  const reviewMedia = createReviewMedia(database);
  const attachmentStore = createAttachmentStore(database);
  const visualReview = createVisualReviewController(database);
  const substrateBrowsers = createSubstrateBrowsers(
    database,
    runtimeHub,
    runtimeSecret,
    nativeSetup,
  );
  const buildBrowserController = createBuildBrowserController(
    database,
    runtimeSecret,
    substrateBrowsers,
  );
  const runtimeController = createRuntimeController(database, runtimeHub, runtimeSecret, {
    configuration: nativeSetup,
    stopCoding: async (changeID) => void (await agentController.stop(changeID)),
    onBeforeRebuildWorkspace: (wsID) => services.workspaces.personalCoding.archiveWorkspace(wsID),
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
    stopAgent: (cid) => agentController.stop(cid),
    revokeConversations: (uid, allowed) => projectAgentController.revokeUser(uid, allowed),
  });
  const workspaceSubmission = createWorkspaceSubmission(database, runtimeHub, forgeClient, {
    username: owner,
    password: token,
  });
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
  const openCodeSessions = createOpenCodeSessions((id) =>
    createAttemptOpenCodeClient(runtimeHub, id),
  );
  const relayModel = createModelRelay(
    database,
    runtimeSecret,
    undefined,
    models,
    openCodeSessions,
    (id) => runtimeHub.hasAuthority(id),
  );
  const agentController = createAgentController(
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
  const deliveryController = createDeliveryController(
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
      onDelivered: (pid, tid, uid) => epicRunController.onTicketDelivered(pid, tid, uid),
    },
  );
  const reconcileDelivery = (id: string) => void deliveryController.reconcile(id).catch(() => {});

  const ticketTrash = createTicketTrashController(
    database,
    runtimeController,
    agentController,
    deliveryController,
  );
  const knowledgeController = createKnowledgeController(database, forgeClient);
  const promptWorker = (cid: string, text: string, uid: string, cmd: string) =>
    agentController.prompt(cid, text, uid, cmd);
  const projectAgentController = createProjectAgentController(database, knowledgeController, {
    listRepoPaths: (uid, pid) => projectSetup.listRepoPaths(uid, pid),
    models,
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
    onRetireTicketWorkspace: runtimeController.retireTicketWorkspaceByTicket,
  });
  const webLookups = createWebLookupLimiter();
  const workImageExecutor = createWorkImageExecutor(runtimeSecret);
  const projectSetup = createProjectSetupController({
    database,
    forge: forgeClient,
    forgeOwner: owner,
    forgeOrigin: transportOrigin,
    forgePublicURL: publicOrigin,
    forgeActorURL: process.env["KABIRO_FORGEJO_ACTOR_URL"]?.trim() || undefined,
    runtimeSecret,
    readWorkspaceFile: async (workspaceID, path, maxBytes) => {
      if (!runtimeHub.sourceConnected(workspaceID)) return null;
      const res = await runtimeHub
        .request(
          workspaceID,
          "source",
          new Request("http://kabiro/source", {
            method: "POST",
            headers: { "x-kabiro-source-path": encodeURIComponent(path) },
          }),
          `/v1/workspaces/${workspaceID}/read`,
        )
        .catch(() => null);
      if (!res?.ok) return null;
      const declared = Number(res.headers.get("content-length") ?? "NaN");
      if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel().catch(() => {});
        throw new CommandError(
          "conflict",
          "Work-image workspace build context exceeds 8 MiB limit.",
        );
      }
      const reader = res.body?.getReader();
      if (!reader) return new Uint8Array(0);
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new CommandError(
            "conflict",
            "Work-image workspace build context exceeds 8 MiB limit.",
          );
        }
        chunks.push(value);
      }
      const out = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
      }
      return out;
    },
    importOrigins: config.gitImportOrigins,
    environments: environmentController,
    environmentSecrets,
    destroyProjectWorkspaces: runtimeController.destroyProjectWorkspaces,
    publication: forgePublication,
    kanikoImage: process.env["KABIRO_KANIKO_IMAGE"]?.trim() || undefined,
    executeWorkImageBuild: workImageExecutor.execute,
    signingKey: runtimeSecret,
    ensureHook: (pid) => wikiSourceUpdates.ensure(pid),
    ensurePreview: (pid, uid) => runtimeController.ensureStaging(pid, uid),
    // Background onboarding setup never inherits personal model/skill configuration.
    startSetupTicket: (uid, tid) => ticketService.implement(uid, tid, { personal: false }),
  });
  const epicRunController = createEpicRunController({
    database,
    // Background Epic Run waves never inherit personal model/skill configuration.
    implementTicket: (uid, tid) => ticketService.implement(uid, tid, { personal: false }),
  });
  const planningService = createPlanningService(database, {
    onRetireTicketWorkspace: runtimeController.retireTicketWorkspaceByTicket,
  });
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
    models: {
      ...models,
      async setProject(...args: Parameters<typeof models.setProject>) {
        const result = await models.setProject(...args);
        relayModel.revokeProject(args[0]);
        return result;
      },
    },
    environments: environmentController,
    access: createAccessService({
      database,
      identity: kabiroAuth,
      async revokeMember(projectID, userID) {
        relayModel.revokeProjectUser(projectID, userID);
        await buildBrowserController.revokeProjectUser(projectID, userID);
        await runtimeAccess.revokeMember(projectID, userID);
        runtimeHub.revokeSession({ projectID, userID });
        await workspaceSources.revokeMember(projectID, userID);
      },
      revokeAccount: accessRevocation.revokeAccount,
    }),
    sshKeys: userSSHKeys,
    sshGateway: workspaceSSHGateway,
    pushNotifications,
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
    setupMcp: {
      scanAdoption: scanRepositoryAdoption,
      validateFiles: validateAdoptionFiles,
      listRepoPaths: projectSetup.listRepoPaths,
      buildWorkspaceWorkImage: projectSetup.buildWorkspaceWorkImage,
      ...(webSearchEnabled()
        ? {
            webSearch: (q: string, n?: number, userID?: string) =>
              webLookups.searchWeb(q, { numResults: n, userID }),
          }
        : {}),
      resolveImageDigest: (imageRef: string, userID?: string) =>
        webLookups.resolveImageDigest(imageRef, { userID }),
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
        relayModel,
      ),
    },
    knowledge: knowledgeController,
  };

  // 2. Attach cross-service callbacks before any recovered work can run.
  runtimeHub.configureAssigner(
    createRuntimeAssignmentResolver(database, environmentSecrets, runtimeSecret, undefined, models),
  );
  agentController.onCandidateCommitted(reconcileDelivery);
  workspaceSubmission.onCommitted(reconcileDelivery);

  // 3. Recover producers only after the complete service graph is wired.
  const observeRecoveredRuntimes = await runtimeController.recover();
  await agentController.recover();
  await Promise.all([buildBrowserController.recover(), ticketTrash.recover()]);
  await epicRunController.recover();
  await services.workspaces.personalCoding.recover();
  return {
    kabiroAuth,
    runtimeSecret,
    environmentSecrets,
    runtimeHub,
    relayModel,
    reviewMedia,
    reviewMediaRoutes: createReviewMediaRoutes(reviewMedia),
    attachmentRoutes: createAttachmentRoutes(attachmentStore),
    buildBrowserController,
    substrateBrowsers,
    buildBrowserEndpoint: createBuildBrowserEndpoint(
      buildBrowserController,
      createCandidateReviewController(database, {
        media: reviewMedia,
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
        buildWorkspaceWorkImage: projectSetup.buildWorkspaceWorkImage,
        ...(webSearchEnabled()
          ? {
              webSearch: (q: string, n?: number, userID?: string) =>
                webLookups.searchWeb(q, { numResults: n, userID }),
            }
          : {}),
        resolveImageDigest: (imageRef: string, userID?: string) =>
          webLookups.resolveImageDigest(imageRef, { userID }),
      },
    }),
    services,
    workImageExecutor,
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
