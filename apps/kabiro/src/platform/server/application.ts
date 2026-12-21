import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { createKabiroAuth } from "#auth/server";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { createDatabase } from "#db/client";
import { notifyPersonalWorkspaceInvalidation } from "#db/invalidation";
import { project as projectTable, workspace } from "#db/schema";
import { createForgejoClient, VERIFICATION_WORKFLOW_PATH } from "#forge/forge";
import { createForgejoReleases } from "#forge/releases";
import { forgeRepositoryFromURL } from "#forge/repository";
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
import { projectResponseStream } from "../../agents/orchestrator/response-stream";
import { createSkillController } from "../../agents/skills/controller";
import { createBootstrapService, createInitialPlanningReader } from "../../app/bootstrap/service";
import { createDeliveryController } from "../../coding/delivery/controller";
import { createChangeIntegration } from "../../coding/delivery/integration";
import { createEnvironmentController } from "../../coding/environments/controller";
import { createOpenBaoEnvironmentSecrets } from "../../coding/environments/openbao";
import { createReleaseSecrets } from "../../coding/releases/access-grants";
import { createReleaseController } from "../../coding/releases/controller";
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
import { createWorkspaceCommands } from "../../coding/workspace/commands";
import { createEnsureWorkspaceReady } from "../../coding/workspace/compute-access";
import { createDeveloperIDEEdge } from "../../coding/workspace/developer-ide-edge";
import { createDeveloperIDERuntime } from "../../coding/workspace/developer-ide-runtime";
import { createPersonalCoding } from "../../coding/workspace/personal-coding";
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
import { createForgeAccessReconciliation } from "../access/forge";
import { projectAuthorityIn, requireSystemManagerIn } from "../access/authority";
import { createRuntimeAccess } from "../access/runtime";
import { createAccessRevocation, createAccessService } from "../access/service";
import { createUserSSHKeys } from "../access/ssh-keys";
import { kabiroProcedures } from "../rpc/procedures";
import { createRpcEndpoint } from "../rpc/server";
import {
  scanRepositoryAdoption,
  validateAdoptionFiles,
  validateRepositoryActorTemplate,
} from "../setup/configuration";
import { createProjectSetupController } from "../setup/controller";
import { createSetupInspection } from "../setup/inspection";
import { createSetupReadiness } from "../setup/readiness";
import { createUsagePolicy } from "../usage/policy";
import { kabiroBuildDirectory } from "./build-directory";
import { readServerConfig } from "./config";
import { logFailure, reportFailure } from "./failure-log";
import { createReadInvalidationHub } from "./invalidation-hub";
import { createStaticAssets } from "./static-assets";

type AgentCycleHandlers = {
  stopCoding: (changeID: string) => Promise<unknown>;
  onRuntimeActivity: () => void;
  onRuntimeReady: (attemptID: string) => Promise<void>;
};

function createWiringRefs() {
  let agent: AgentCycleHandlers | undefined;
  const invalidators: Array<() => Promise<void>> = [];
  return {
    bindAgent(handlers: AgentCycleHandlers) {
      if (agent) throw new Error('Kabiro wiring hook "agent" is already registered');
      agent = handlers;
    },
    onSessionInvalidation: (fn: () => Promise<void>) => void invalidators.push(fn),
    onRuntimeActivity: () => agent?.onRuntimeActivity(),
    onRuntimeReady: async (attemptID: string) => void (await agent?.onRuntimeReady(attemptID)),
    async stopCoding(changeID: string, optional = false) {
      if (agent) return agent.stopCoding(changeID);
      if (optional) return undefined;
      throw new CommandError("unavailable", "Coding Stop is not ready; compute was retained");
    },
    onSessionsInvalidated: async () =>
      void (await Promise.allSettled(invalidators.map((fn) => fn()))),
  };
}

async function createKabiroCore() {
  const config = readServerConfig();
  const nativeSetup = configuredSubstrateInstallation();
  if (!nativeSetup) throw new Error("Kabiro requires its Substrate installation configuration");

  const { kabiroOrigin, modelAllowedOrigins, forge } = config;
  const { apiURL, owner, token, adminToken, transportOrigin, publicOrigin } = forge;
  const database = createDatabase();
  const readInvalidationHub = createReadInvalidationHub(database);
  const runtimeSecret = kabiroSigningSecret();
  const refs = createWiringRefs();

  // Platform & secrets
  const kabiroAuth = createKabiroAuth(database, undefined, {
    onSessionsInvalidated: () => refs.onSessionsInvalidated(),
  });
  await kabiroAuth.bootstrap();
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
  const modelSettings = createModelSettingsController(database);
  const modelConnections = createModelConnections(database, createOpenBaoModelSecrets(), [
    ...modelAllowedOrigins,
  ]);
  const modelOpts = { modelSettings, modelConnections, modelAllowedOrigins };
  const environmentSecrets = createOpenBaoEnvironmentSecrets();
  const environmentController = createEnvironmentController(database, environmentSecrets);
  const mcpConnections = createMCPConnections(database, createMCPSecrets(), kabiroOrigin);
  const policy = () => kabiroAuth.policy;

  // Runtime & workspaces
  let runtimeControllerRef: ReturnType<typeof createRuntimeController> | undefined;
  let browserRef: ReturnType<typeof createBuildBrowserController> | undefined;
  const runtimeHub = new RuntimeHub(async (attemptID, phase, error) => {
    if (!runtimeControllerRef)
      throw new Error("Kabiro runtime controller was invoked before wiring completed");
    await runtimeControllerRef.status(attemptID, phase, error);
    try {
      refs.onRuntimeActivity();
      if (phase === "ready" || phase === "failed" || phase === "stopped")
        await refs.onRuntimeReady(attemptID);
      if (phase === "ready") await browserRef?.recover(attemptID);
    } catch (cause) {
      logFailure("Runtime work reconciliation needs another observation", cause, {
        component: "runtime-hub",
        attemptId: attemptID,
      });
    }
  });
  runtimeHub.onConnectivityChange((attemptID, event) => {
    if (
      (event !== "connected" && event !== "disconnected") ||
      !z.uuid().safeParse(attemptID).success
    )
      return;
    void notifyPersonalWorkspaceInvalidation(database.db, { attemptId: attemptID }).catch((cause) =>
      logFailure("Runtime connectivity SSE invalidation failed", cause, {
        component: "runtime-hub",
        attemptId: attemptID,
      }),
    );
  });

  const reviewMedia = createReviewMedia(database);
  const attachmentStore = createAttachmentStore(database);
  const visualReview = createVisualReviewController(database, reviewMedia.bytes);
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
  browserRef = buildBrowserController;
  const runtimeAccess = createRuntimeAccess(database, (m) => runtimeHub.revokeAccess(m));
  const runtimeController = createRuntimeController(database, runtimeHub, runtimeSecret, {
    configuration: nativeSetup,
    stopCoding: async (changeID) => void (await refs.stopCoding(changeID)),
    forge: forgeClient,
    forgeConfig: { apiURL, publicURL: publicOrigin, owner },
  });
  runtimeControllerRef = runtimeController;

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
  const developerIDEEdge = createDeveloperIDEEdge(
    database,
    config.developerIDEDir,
    workspaceSources,
    kabiroOrigin,
    createDeveloperIDERuntime(database, runtimeController, runtimeHub, runtimeAccess),
    { policy },
  );
  refs.onSessionInvalidation(async () => {
    runtimeAccess.revokeAll();
    await developerIDEEdge.sweep();
  });
  const accessRevocation = createAccessRevocation({
    database,
    revokeRuntime: (uid) => runtimeAccess.revokeUser(uid),
    reconcileEditor: (uid) => developerIDEEdge.sweep(uid),
    reconcileSources: (uid) => workspaceSources.reconcileUserAccess(uid),
    stopRuntime: (aid) => runtimeController.stop(aid),
    stopAgent: (cid) => refs.stopCoding(cid, true),
  });
  const workspaceCommands = createWorkspaceCommands(
    database,
    runtimeHub,
    runtimeController,
    ensureWorkspaceReady,
  );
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

  // Agents, delivery, knowledge, monitoring, setup
  const agentController = createAgentController(
    database,
    runtimeHub,
    runtimeController,
    buildBrowserController,
    {
      settings: modelSettings,
      connections: modelConnections,
      allowedOrigins: modelAllowedOrigins,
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
      onReady: (id) => agentController.dispatchPending({ changeID: id }).then(() => {}),
      protectNewBranch: (id) => protectChange(id, [owner], "Forge protection is not configured"),
    },
  );
  const reconcileDelivery = (id: string) => void deliveryController.reconcile(id).catch(() => {});
  agentController.onCandidateCommitted(reconcileDelivery);
  workspaceSubmission.onCommitted(reconcileDelivery);
  refs.bindAgent({
    stopCoding: (id) => agentController.stop(id),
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
      forge: forgeClient,
      forgeOrigin: { apiURL, publicURL: publicOrigin, owner },
      coordinator: { promptWorker, stopWorker: (cid) => agentController.stop(cid) },
    },
  );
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

  const findProject = async (projectID: string) =>
    (
      await database.db
        .select({
          slug: projectTable.slug,
          url: projectTable.repositoryUrl,
          configuration: projectTable.actorTemplatePath,
          branch: projectTable.defaultBranch,
          wikiHookState: projectTable.wikiHookState,
          intentKind: projectTable.repositoryKind,
        })
        .from(projectTable)
        .where(eq(projectTable.id, projectID))
        .limit(1)
    )[0];
  const loadProject = async (pid: string) => {
    const row = await findProject(pid);
    if (!row) throw new Error("Project not found");
    return row;
  };
  const setupReadiness = createSetupReadiness({
    database,
    environments: environmentController,
    signingKey: runtimeSecret,
    validateActorTemplate: async (pid) => {
      const p = await loadProject(pid);
      const repo = { owner, name: p.slug };
      const head = await forgeClient.getDefaultBranch(repo);
      await validateRepositoryActorTemplate(p.configuration, (path) =>
        forgeClient.getFile(repo, path, head.headSha),
      );
    },
    protection: async (pid) => {
      const p = await loadProject(pid);
      await forgeClient.protectBranch({
        repository: { owner, name: p.slug },
        branch: p.branch,
        protectedFiles: VERIFICATION_WORKFLOW_PATH,
      });
    },
    hook: async (pid) => {
      await wikiSourceUpdates.ensure(pid);
      if ((await loadProject(pid)).wikiHookState !== "ready")
        throw new Error("Repository hook needs retry");
    },
    wiki: async (pid, uid, auto) => {
      const gen = await knowledgeController.generate(pid, uid, auto);
      if (!gen) throw new Error("Wiki generation was not admitted");
      return z.uuid().parse(gen["id"]);
    },
    preview: async (pid, uid) => {
      const attempt = await runtimeController.ensureStaging(pid, uid);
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
    trash: ticketTrash,
    delivery: deliveryController,
    agent: agentController,
    continuePlanning: (tx, input) => projectAgentController.admitTechnicalIn(tx, input),
    planning: projectAgentController,
  });
  const planningService = createPlanningService(database);
  const requireSession = (request: Request) => kabiroAuth.session(request);
  const buildDir = kabiroBuildDirectory();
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
  const requireConversation = <T>(value: T | null): T => {
    if (!value)
      throw new CommandError(
        "unavailable",
        "Conversation response is unconfirmed. Refresh its saved history before retrying.",
      );
    return value;
  };
  const streamConversation = async (
    userId: string,
    projectId: string,
    signal: AbortSignal,
    run: (
      observer: Parameters<typeof projectAgentController.observe>[0]["observer"],
    ) => Promise<Awaited<ReturnType<typeof projectAgentController.get>> | null>,
  ) => {
    await projectAuthorityIn(database.db, userId, projectId);
    return projectResponseStream(
      async (observer) => requireConversation(await run(observer)),
      signal,
    );
  };
  const contextDeps = {
    session: requireSession,
    services: {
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
      runtime: {
        startPersonal: async (userID: string, projectID: string) => {
          const attempt = await runtimeController.start(projectID, userID);
          if (!attempt)
            throw new CommandError(
              "unavailable",
              "Runtime response is unconfirmed. Observe this same runtime before retrying.",
            );
          return attempt;
        },
        ensureStaging: async (userID: string, projectID: string) => {
          const attempt = await runtimeController.ensureStaging(projectID, userID);
          if (!attempt)
            throw new CommandError(
              "unavailable",
              "Runtime response is unconfirmed. Observe this same runtime before retrying.",
            );
          return attempt;
        },
        startTicket: (userID: string, ticketID: string) =>
          runtimeController.startTicket(userID, ticketID),
        async projectLifecycle(userID: string, projectID: string) {
          await projectAuthorityIn(database.db, userID, projectID);
          const [changes, attempts, previewList] = await Promise.all([
            deliveryController.listLifecycle(projectID),
            runtimeController.list(projectID, userID),
            previews(projectID, userID),
          ]);
          return { changes, attempts, previews: previewList };
        },
      },
      agent: createAgentService({ database, controller: agentController }),
      conversations: {
        get: (
          userId: string,
          projectId: string,
          input: { ticketId?: string | undefined; space?: "project" | "system" | undefined },
        ) => projectAgentController.get(projectId, input.ticketId, userId, input.space),
        message: (
          userId: string,
          projectId: string,
          input: Omit<
            Parameters<typeof projectAgentController.message>[0],
            "projectId" | "userId" | "observer"
          >,
          signal: AbortSignal,
        ) =>
          streamConversation(userId, projectId, signal, (observer) =>
            projectAgentController.message({ ...input, projectId, userId, observer }),
          ),
        observe: (
          userId: string,
          projectId: string,
          input: Omit<
            Parameters<typeof projectAgentController.observe>[0],
            "projectId" | "userId" | "observer" | "signal"
          >,
          signal: AbortSignal,
        ) =>
          streamConversation(userId, projectId, signal, (observer) =>
            projectAgentController.observe({ ...input, projectId, userId, observer, signal }),
          ),
        answer: async (
          userId: string,
          projectId: string,
          input: Omit<Parameters<typeof projectAgentController.answer>[0], "projectId" | "userId">,
        ) =>
          requireConversation(await projectAgentController.answer({ ...input, projectId, userId })),
        confirmEpic: (
          userId: string,
          projectId: string,
          entryId: string,
          input: Parameters<typeof projectAgentController.confirmEpic>[3],
        ) => projectAgentController.confirmEpic(projectId, entryId, userId, input),
        stop: async (
          userId: string,
          projectId: string,
          input: Omit<Parameters<typeof projectAgentController.stop>[0], "projectId" | "userId">,
        ) =>
          requireConversation(await projectAgentController.stop({ ...input, projectId, userId })),
      },
      systemTopology: systemTopologyController,
      tickets: ticketService,
      usage: createUsagePolicy(database),
      models: {
        get: async (userID: string) => {
          await requireSystemManagerIn(database.db, userID);
          return modelSettings.get();
        },
        inherited: (userID: string, projectID: string) =>
          modelSettings.getInherited(projectID, userID),
        setProject: (
          userID: string,
          projectID: string,
          input: Parameters<typeof modelSettings.setProject>[2],
        ) => modelSettings.setProject(projectID, userID, input),
        setPersonal: (
          userID: string,
          projectID: string,
          input: Parameters<typeof modelSettings.setPersonal>[2],
        ) => modelSettings.setPersonal(projectID, userID, input),
        catalogue: (userID: string) => modelConnections.catalogue(userID),
        saveConnection: modelConnections.save,
        selectRole: modelConnections.selectRole,
      },
      environments: environmentController,
      access: createAccessService({
        database,
        identity: kabiroAuth,
        async revokeMember(projectID, userID) {
          await runtimeAccess.revokeMember(projectID, userID);
          await workspaceSources.revokeMember(projectID, userID);
          await developerIDEEdge.revokeUser(userID);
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
      setup: { controller: projectSetup, inspection: setupInspection, readiness: setupReadiness },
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
          const result = await visualReview.dispatch(changeID, userID, input, (tx, t, c) =>
            agentController.admitPromptIn(tx, changeID, userID, t, c),
          );
          void agentController
            .dispatchPending({ changeID })
            .catch(reportFailure("Review correction dispatch needs reconciliation"));
          return result;
        },
      },
      attachments: attachmentStore,
      workspaces: {
        sources: workspaceSources,
        personalCoding: createPersonalCoding(database, runtimeHub, {
          modelSettings,
        }),
      },
      knowledge: knowledgeController,
    },
  };

  return {
    kabiroAuth,
    requireSession,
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
    attachmentStore,
    attachmentRoutes: createAttachmentRoutes(attachmentStore),
    buildBrowserController,
    substrateBrowsers,
    buildBrowserEndpoint: createBuildBrowserEndpoint(
      buildBrowserController,
      createCandidateReviewController(database, forgeClient),
      visualReview,
      createAttachmentTools(database, attachmentStore),
      createVerificationTools(database, forgeClient),
      { database, connections: mcpConnections },
    ),
    runtimeAccess,
    workspaceSources,
    workspaceCommands,
    workspaceSubmission,
    workspaceSSHGateway,
    releaseController,
    sourceProtocol: createWorkspaceSourceProtocol(workspaceSources),
    idleCompute: createIdleCompute(database, runtimeHub, runtimeController),
    developerIDEEdge,
    observeRecoveredRuntimes,
    async runtimeReady(attemptID: string) {
      const [ws] = await database.db
        .select({ state: workspace.state })
        .from(workspace)
        .where(eq(workspace.id, attemptID));
      return ws?.state === "ready";
    },
    demandRuntime: createRuntimeDemand(runtimeController, runtimeHub),
    runtimeController,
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
      kabiroAuth,
      kabiroOrigin,
      workspaceSources,
      workspaceCommands,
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
        async listRepoPaths(_uid: string, pid: string): Promise<string[]> {
          const url = (await findProject(pid))?.url;
          const repository = url ? forgeRepositoryFromURL(url) : null;
          if (!repository) return [];
          const branch = await forgeClient.getDefaultBranch(repository);
          return (await forgeClient.listFiles(repository, branch.headSha)).map((e) => e.path);
        },
      },
    }),
    services: contextDeps.services,
    staticAssets: createStaticAssets(resolve(buildDir, "client"), { kabiroOrigin }),
    voiceRoutes: createVoiceRoutes({ config: config.voiceTranscription }),
    database,
    readInvalidationHub,
    readInvalidationRoutes: readInvalidationHub.handleRoute,
    kabiroHost: config.kabiroHost,
    kabiroPort: config.kabiroPort,
    kabiroOrigin,
    startupID: config.startupID,
    forgeConfig: { apiURL, token, owner, publicURL: publicOrigin },
    ...(config.helmRelease ? { helmRelease: config.helmRelease } : {}),
  };
}

export type KabiroServices = Awaited<ReturnType<typeof createKabiroCore>>["services"];

export async function createKabiroApplication() {
  const core = await createKabiroCore();
  return {
    ...core,
    rpcEndpoint: createRpcEndpoint({
      origin: core.kabiroOrigin,
      session: core.requireSession,
      services: core.services,
      procedures: kabiroProcedures,
    }),
  };
}
export type KabiroApplication = Awaited<ReturnType<typeof createKabiroApplication>>;
