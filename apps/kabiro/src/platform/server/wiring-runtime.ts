import { eq } from "drizzle-orm";
import { z } from "zod";
import { hasActivePolicySession } from "#auth/session-access";
import type { createDatabase } from "#db/client";
import { notifyPersonalWorkspaceInvalidation } from "#db/invalidation";
import { runtimeAttempt } from "#db/schema";
import { createForgejoAccess } from "#forge/access";
import { createForgejoClient } from "#forge/forge";
import { createForgejoReleases } from "#forge/releases";
import { createBuildBrowserController } from "../../agents/agent/browser-controller";
import { createBuildBrowserEndpoint } from "../../agents/agent/browser-endpoint";
import { createCandidateReviewController } from "../../agents/agent/candidate-review";
import { createOpenCodeClient } from "../../agents/agent/opencode-adapter";
import { createVerificationTools } from "../../agents/agent/verification-tools";
import {
  createLearningMcpEndpoint,
  createOpenCodeLearningRunner,
} from "../../agents/learning/runner";
import { createLearningService } from "../../agents/learning/service";
import { createLearningWorker } from "../../agents/learning/worker";
import { createModelConnections, createModelService } from "../../agents/models/connections";
import { createModelSettingsController } from "../../agents/models/controller";
import { createModelRelay } from "../../agents/models/relay";
import { createOpenBaoModelSecrets } from "../../agents/models/secrets";
import { projectResearchTools } from "../../agents/orchestrator/research-service";
import { createSkillController, createSkillService } from "../../agents/skills/controller";
import { createAgentTurnAuthority } from "../../agents/turn-authority/api";
import { createEnvironmentController } from "../../coding/environments/controller";
import { createOpenBaoEnvironmentSecrets } from "../../coding/environments/openbao";
import { createRuntimeEnvironmentByActorEndpoint } from "../../coding/environments/runtime";
import { createReleaseSecrets } from "../../coding/releases/access-grants";
import { createReleaseController } from "../../coding/releases/controller";
import { createVisualReviewController } from "../../coding/review/controller";
import { createReviewMedia } from "../../coding/review/media";
import { createReviewMediaRoutes } from "../../coding/review/media-routes";
import {
  createDesktopVncHandler,
  createRuntimeBootstrapEndpoint,
  createSubstrateBrowsers,
} from "../../coding/runtime/api";
import { createRuntimeController } from "../../coding/runtime/controller";
import { createRuntimeDemand } from "../../coding/runtime/demand";
import { RuntimeHub } from "../../coding/runtime/hub";
import { createIdleCompute } from "../../coding/runtime/idle";
import type { SubstrateInstallationConfiguration } from "../../coding/runtime/substrate-workspaces";
import { createWorkspaceCommands } from "../../coding/workspace/commands";
import { createWorkspaceComputeAccess } from "../../coding/workspace/compute-access";
import { createWorkspaceContainerFiles } from "../../coding/workspace/container-files";
import { createDeveloperIDEController } from "../../coding/workspace/developer-ide-controller";
import { createDeveloperIDEEdge } from "../../coding/workspace/developer-ide-edge";
import { createDeveloperIDERuntime } from "../../coding/workspace/developer-ide-runtime";
import { createPersonalCoding } from "../../coding/workspace/personal-coding";
import { createWorkspaceSourceController } from "../../coding/workspace/source-controller";
import { createWorkspaceSourceProtocol } from "../../coding/workspace/source-protocol";
import { createWorkspaceSSHGateway } from "../../coding/workspace/ssh-gateway";
import { createWorkspaceSubmission } from "../../coding/workspace/submission";
import { createWorkspaceTransferRoutes } from "../../coding/workspace/transfer-routes";
import { createMCPConnections } from "../../integrations/mcp/connections";
import { createMCPOAuthCallback } from "../../integrations/mcp/oauth-callback";
import { createMCPSecrets } from "../../integrations/mcp/secrets";
import { createMCPSourceEndpoint } from "../../integrations/mcp/sources";
import { createAttachmentRoutes } from "../../planning/attachments/routes";
import { createAttachmentStore } from "../../planning/attachments/store";
import { createAttachmentTools } from "../../planning/attachments/tools";
import { CommandError } from "../../shared/command-error";
import { createAccessController } from "../access/controller";
import { createForgeAccessReconciliation, createForgeIdentityRoutes } from "../access/forge";
import { createIdentityConfiguration } from "../access/identity-configuration";
import { createAccessRevocation, createAccountRevocation } from "../access/revocation";
import { createProjectAppPreviews, createRuntimeAccess } from "../access/runtime";
import { createAccessService } from "../access/service";
import { createUserSSHKeys } from "../access/ssh-keys";
import { wireMaintenanceInvalidation } from "../installation/maintenance";
import { createRecordedOpenCodeUsage } from "../usage/record-opencode";
import { createUsageService } from "../usage/service";
import type { ServerConfig } from "./config";
import { logFailure, reportFailure } from "./failure-log";
import { kabiroRequestURL } from "./http";
import { getReadInvalidationHub } from "./invalidation-hub";

export type Database = ReturnType<typeof createDatabase>;

export type AgentCycleHandlers = {
  stopCoding: (changeID: string) => Promise<unknown>;
  onRuntimeActivity: () => void;
  onRuntimeReady: (attemptID: string) => Promise<void>;
};

export function createWiringRefs() {
  let agent: AgentCycleHandlers | undefined;
  let revokeVoice: ((userID: string) => void) | undefined;
  const sessionInvalidators: Array<() => Promise<void>> = [];
  return {
    bindAgent(handlers: AgentCycleHandlers) {
      if (agent) throw new Error('Kabiro wiring hook "agent" is already registered');
      agent = handlers;
    },
    bindVoiceRevocation(fn: (userID: string) => void) {
      if (revokeVoice)
        throw new Error('Kabiro wiring hook "revokeVoiceUser" is already registered');
      revokeVoice = fn;
    },
    onSessionInvalidation: (fn: () => Promise<void>) => void sessionInvalidators.push(fn),
    onRuntimeActivity: () => agent?.onRuntimeActivity(),
    onRuntimeReady: async (attemptID: string) => void (await agent?.onRuntimeReady(attemptID)),
    async stopCoding(changeID: string, optional = false) {
      if (!agent) {
        if (optional) return undefined;
        throw new CommandError("unavailable", "Coding Stop is not ready; compute was retained");
      }
      return agent.stopCoding(changeID);
    },
    revokeVoiceUser: (userID: string) => revokeVoice?.(userID),
    onSessionsInvalidated: async () =>
      void (await Promise.allSettled(sessionInvalidators.map((fn) => fn()))),
  };
}
export type WiringRefs = ReturnType<typeof createWiringRefs>;

export async function wirePlatform({
  config,
  database,
  runtimeSecret,
  refs,
}: {
  config: ServerConfig;
  database: Database;
  runtimeSecret: string;
  refs?: WiringRefs;
}) {
  const { apiURL, owner, token, adminToken, transportOrigin, publicOrigin } = config.forge;
  const forgeClient = createForgejoClient({ apiURL, token });
  const invalidationHub = getReadInvalidationHub(database);
  const kabiroAuth = createIdentityConfiguration(
    database,
    runtimeSecret,
    undefined,
    [...config.identityAllowedOrigins],
    {
      onSessionsInvalidated: () => refs?.onSessionsInvalidated(),
      ...(invalidationHub ? { isCacheBacked: () => invalidationHub.isListening() } : {}),
    },
  );
  if (invalidationHub) {
    invalidationHub.onSettingChange("identity_configuration", () => kabiroAuth.invalidate());
    invalidationHub.onListenReconnect(() => kabiroAuth.invalidate());
    wireMaintenanceInvalidation(database, invalidationHub);
  }
  await kabiroAuth.bootstrap();

  const accessController = createAccessController(database);
  const forgeAccess = adminToken
    ? createForgeAccessReconciliation({
        database,
        forge: createForgejoAccess({ apiURL, token: adminToken }),
        owner,
        origin: transportOrigin,
        publicOrigin,
      })
    : undefined;

  const modelSettingsController = createModelSettingsController(database);
  const modelConnections = createModelConnections(
    database,
    createOpenBaoModelSecrets(),
    runtimeSecret,
    [...config.modelAllowedOrigins],
  );
  const modelService = createModelService({
    settings: modelSettingsController,
    connections: modelConnections,
    access: accessController,
    signingKey: runtimeSecret,
  });
  const environmentSecrets = createOpenBaoEnvironmentSecrets();
  const environmentController = createEnvironmentController(
    database,
    environmentSecrets,
    runtimeSecret,
  );
  const skillService = createSkillService(createSkillController(database), accessController);
  const mcpConnections = createMCPConnections(
    database,
    createMCPSecrets(),
    runtimeSecret,
    config.kabiroOrigin,
  );
  const mcpOAuthCallback = createMCPOAuthCallback(mcpConnections);
  await modelConnections
    .recover()
    .catch(reportFailure("Model connection save recovery is unavailable"));

  return {
    kabiroAuth,
    requireSession: (request: Request) => kabiroAuth.session(request),
    accessController,
    forgeClient,
    forgeAccess,
    modelSettingsController,
    modelConnections,
    modelService,
    environmentSecrets,
    environmentController,
    skillService,
    mcpConnections,
    mcpOAuthCallback,
    usageService: createUsageService(database),
    learningService: createLearningService(database, accessController),
  };
}
export type PlatformSubsystem = Awaited<ReturnType<typeof wirePlatform>>;

export async function wireRuntime({
  config,
  database,
  runtimeSecret,
  nativeSetup,
  platform,
  refs,
}: {
  config: ServerConfig;
  database: Database;
  runtimeSecret: string;
  nativeSetup: SubstrateInstallationConfiguration;
  platform: PlatformSubsystem;
  refs: WiringRefs;
}) {
  const { kabiroOrigin } = config;
  const { apiURL, owner, token, adminToken, publicOrigin, discoveryURL } = config.forge;
  const { kabiroAuth, accessController, forgeClient, forgeAccess, modelConnections } = platform;

  let runtimeControllerRef: ReturnType<typeof createRuntimeController> | undefined;
  let buildBrowserControllerRef: ReturnType<typeof createBuildBrowserController> | undefined;
  const runtimeHub = new RuntimeHub(async (attemptID, phase, error) => {
    if (!runtimeControllerRef)
      throw new Error("Kabiro runtime controller was invoked before wiring completed");
    await runtimeControllerRef.status(attemptID, phase, error);
    try {
      refs.onRuntimeActivity();
      if (phase === "ready") {
        await refs.onRuntimeReady(attemptID);
        await buildBrowserControllerRef?.recover(attemptID);
      }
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
    void notifyPersonalWorkspaceInvalidation(database.client, { attemptId: attemptID }).catch(
      (cause) =>
        logFailure("Runtime connectivity SSE invalidation failed", cause, {
          component: "runtime-hub",
          attemptId: attemptID,
        }),
    );
  });

  const runtimeBootstrapEndpoint = createRuntimeBootstrapEndpoint(database, runtimeSecret);
  const runtimeEnvironmentByActorEndpoint = createRuntimeEnvironmentByActorEndpoint(
    database,
    platform.environmentSecrets,
    runtimeSecret,
    runtimeHub,
  );
  const recordedOpenCodeUsage = createRecordedOpenCodeUsage(database);
  const relayDrain = new Set<string>();
  const relayModel = createModelRelay(
    database,
    runtimeSecret,
    undefined,
    async (turnID, attemptID, sessionID) => {
      if (relayDrain.has(turnID)) return;
      relayDrain.add(turnID);
      void recordedOpenCodeUsage
        .drain(
          turnID,
          createOpenCodeClient((req, path) => runtimeHub.request(attemptID, "agent", req, path)),
          sessionID,
        )
        .catch((cause) =>
          logFailure("Background OpenCode usage drain failed", cause, {
            component: "model-relay",
            turnId: turnID,
            attemptId: attemptID,
          }),
        )
        .finally(() => relayDrain.delete(turnID));
    },
    modelConnections,
  );

  const reviewMedia = createReviewMedia(database);
  const attachmentStore = createAttachmentStore(database);
  const visualReview = createVisualReviewController(database, reviewMedia.bytes);
  const substrateBrowsers = createSubstrateBrowsers(
    database,
    runtimeHub,
    runtimeSecret,
    nativeSetup,
  );
  const desktopVncHandler = createDesktopVncHandler(substrateBrowsers, {
    ensurePreviewSession: (attemptID, userID) =>
      substrateBrowsers.ensurePreviewDesktop(attemptID, userID),
    onPreviewIdle: (attemptID) => substrateBrowsers.closePreviewDesktop(attemptID),
  });
  const cleanupAttemptDesktop = async (attemptID: string) => {
    desktopVncHandler.cleanupAttempt(attemptID);
    await substrateBrowsers.closePreviewDesktop(attemptID).catch(() => {});
  };
  const buildBrowserController = createBuildBrowserController(
    database,
    runtimeSecret,
    substrateBrowsers,
  );
  buildBrowserControllerRef = buildBrowserController;
  const mcpSourceEndpoint = createMCPSourceEndpoint(
    database,
    platform.mcpConnections,
    buildBrowserController,
    projectResearchTools,
  );
  const buildBrowserEndpoint = createBuildBrowserEndpoint(
    buildBrowserController,
    createCandidateReviewController(database, forgeClient),
    visualReview,
    createAttachmentTools(database, createAgentTurnAuthority(database), attachmentStore),
    createVerificationTools(database, forgeClient),
  );

  const identityPolicy = () => kabiroAuth.currentPolicy();
  const runtimeAccess = createRuntimeAccess(database, (t) => runtimeHub.revokeAccess(t), {
    policy: identityPolicy,
  });
  const workspaceSources = createWorkspaceSourceController(database, runtimeHub, {
    wakeForAccess: (workspaceID, userID, signal, write = true) => {
      if (!runtimeControllerRef)
        throw new Error("Kabiro runtime controller was invoked before wiring completed");
      return createWorkspaceComputeAccess(
        database,
        runtimeHub,
        runtimeControllerRef,
        () => signal?.aborted ?? false,
      )(workspaceID, userID, write, undefined, signal, true);
    },
  });
  const runtimeController = createRuntimeController(database, runtimeHub, runtimeSecret, {
    configuration: nativeSetup,
    stopCoding: async (changeID) => void (await refs.stopCoding(changeID)),
    onAttemptDeactivated: cleanupAttemptDesktop,
    forge: forgeClient,
    forgeConfig: { apiURL, publicURL: publicOrigin, owner },
    access: accessController,
  });
  runtimeControllerRef = runtimeController;

  const learningMcpEndpoint = createLearningMcpEndpoint(runtimeSecret);
  const learningWorker = createLearningWorker(database, {
    signingKey: runtimeSecret,
    forge: forgeClient,
    runLearning: createOpenCodeLearningRunner({
      database,
      runtime: runtimeController,
      hub: runtimeHub,
      mcp: learningMcpEndpoint,
      usage: recordedOpenCodeUsage,
      signingKey: runtimeSecret,
      connectorURL: nativeSetup.connectorURL,
    }),
  });
  const workspaceCommands = createWorkspaceCommands(database, runtimeHub, runtimeController);
  const workspaceFiles = createWorkspaceContainerFiles(database, runtimeHub, runtimeController);
  const workspaceSubmission = createWorkspaceSubmission(
    database,
    runtimeHub,
    forgeClient,
    { username: owner, password: token },
    {
      protect: async (changeID, writers) => {
        if (!forgeAccess)
          throw new CommandError("unavailable", "Forge writing authority is not configured");
        await forgeAccess.protectChange(changeID, writers);
      },
    },
  );
  const userSSHKeys = createUserSSHKeys(database);
  const workspaceSSHGateway = createWorkspaceSSHGateway({
    database,
    sshKeys: userSSHKeys,
    runtimeHub,
    runtimeController,
    runtimeAccess,
    kabiroOrigin,
    policy: identityPolicy,
    hostKeySecret: runtimeSecret,
  });
  const releaseController = createReleaseController({
    database,
    signingKey: runtimeSecret,
    secrets: createReleaseSecrets(),
    runtime: runtimeController,
    forge: forgeClient,
    publication: createForgejoReleases({
      apiURL,
      token,
      ...(adminToken ? { adminToken } : {}),
    }),
    apiURL,
    publicURL: publicOrigin,
    owner,
    access: accessController,
  });
  const projectAppPreviews = createProjectAppPreviews(
    database,
    (id) => runtimeHub.appChannels(id),
    (id, channel) => {
      const p = runtimeHub.processes(id).find((c) => c.name === channel);
      return p
        ? { state: p.state, ...(p.exitCode === undefined ? {} : { exitCode: p.exitCode }) }
        : undefined;
    },
    { forge: forgeClient },
  );
  const developerEditors = createDeveloperIDEController(database, config.developerIDEURL);
  const developerIDEEdge = createDeveloperIDEEdge(
    database,
    developerEditors,
    workspaceSources,
    kabiroOrigin,
    createDeveloperIDERuntime(database, runtimeController, runtimeHub, runtimeAccess),
    { policy: identityPolicy },
  );

  const isActiveSessionAuthorized = async (userID: string, sessionID: string | undefined) =>
    sessionID
      ? hasActivePolicySession(database.db, {
          userId: userID,
          sessionId: sessionID,
          policy: await identityPolicy(),
          requireAccountActive: true,
        })
      : false;

  const sweepDesktopVnc = async (): Promise<boolean> => {
    let checked = 0;
    await desktopVncHandler.sweep(async (data) => {
      checked++;
      if (!(await isActiveSessionAuthorized(data.userID, data.sessionID))) return false;
      try {
        if (data.attemptID)
          await accessController.requireRuntime(data.userID, data.attemptID, "app");
        return true;
      } catch (cause) {
        if (cause instanceof CommandError) return false;
        throw cause;
      }
    });
    return checked > 0;
  };

  refs.onSessionInvalidation(async () => {
    await Promise.allSettled([runtimeAccess.sweep(), developerIDEEdge.sweep(), sweepDesktopVnc()]);
  });
  getReadInvalidationHub(database)?.onSettingChange("identity_configuration", () => {
    runtimeAccess.invalidateVerification();
    developerIDEEdge.invalidateVerification();
  });

  const revokeAccountAccess = createAccountRevocation({
    database,
    sweepRuntime: () => runtimeAccess.sweep(),
    reconcileEditor: (userID) => developerIDEEdge.sweep(userID),
    reconcileSources: (userID) => workspaceSources.reconcileUserAccess(userID),
    revokeRealtime: (userID) => {
      desktopVncHandler.revokeUser(userID);
      refs.revokeVoiceUser(userID);
    },
    stopRuntime: async (attemptID) => {
      await cleanupAttemptDesktop(attemptID);
      return runtimeController.stop(attemptID);
    },
    stopAgent: (changeID) => refs.stopCoding(changeID, true),
    reconcileForge: async (userID) => forgeAccess?.reconcile(userID),
  });
  const accessRevocation = createAccessRevocation(database, revokeAccountAccess);
  const accessService = createAccessService({
    database,
    identity: kabiroAuth,
    async revokeMember(projectID, userID) {
      await runtimeAccess.revokeMember(projectID, userID);
      await workspaceSources.revokeMember(projectID, userID);
      await developerIDEEdge.revokeUser(userID);
      refs.revokeVoiceUser(userID);
      await sweepDesktopVnc();
    },
    revokeAccount: revokeAccountAccess,
    onRevocationEnqueued: (userID) =>
      userID ? accessRevocation.drainUser(userID) : accessRevocation.wake(),
    forgeOrigin: forgeAccess ? publicOrigin : undefined,
    mcpAuthorization: kabiroAuth,
  });

  const [observeRecoveredRuntimes] = await Promise.all([
    runtimeController.recover(),
    substrateBrowsers
      .reconcilePreviewDesktops()
      .catch(reportFailure("Preview desktop cleanup recovery is unavailable")),
  ]);

  return {
    runtimeHub,
    runtimeBootstrapEndpoint,
    runtimeEnvironmentByActorEndpoint,
    relayModel,
    reviewMedia,
    reviewMediaRoutes: createReviewMediaRoutes(reviewMedia),
    attachmentStore,
    attachmentRoutes: createAttachmentRoutes(attachmentStore),
    visualReview,
    desktopVncHandler,
    isActiveSessionAuthorized,
    sweepDesktopVnc,
    buildBrowserController,
    mcpSourceEndpoint,
    buildBrowserEndpoint,
    runtimeAccess,
    workspaceSources,
    runtimeController,
    learningMcpEndpoint,
    learningWorker,
    workspaceCommands,
    workspaceFiles,
    personalCoding: createPersonalCoding(database, runtimeHub),
    workspaceSubmission,
    workspaceTransferRoutes: createWorkspaceTransferRoutes({
      identity: kabiroAuth,
      files: workspaceFiles,
      origin: kabiroOrigin,
    }),
    userSSHKeys,
    workspaceSSHGateway,
    releaseController,
    sourceProtocol: createWorkspaceSourceProtocol(workspaceSources),
    projectAppPreviews,
    idleCompute: createIdleCompute(
      database,
      runtimeHub,
      runtimeController,
      undefined,
      undefined,
      undefined,
      () => substrateBrowsers.reconcilePreviewDesktops(),
    ),
    developerEditors,
    developerIDEEdge,
    accessRevocation,
    forgeIdentityRoutes: createForgeIdentityRoutes({
      database,
      identity: kabiroAuth,
      forgeOrigin: publicOrigin,
      discoveryURL,
      reconcile: async () => void (await accessRevocation.drain()),
    }),
    accessService,
    observeRecoveredRuntimes,
    sameRuntimeOrigin(request: Request) {
      const origin = request.headers.get("origin");
      if (origin === null) return false;
      try {
        return new URL(origin).origin === kabiroRequestURL(request, kabiroOrigin).origin;
      } catch {
        return false;
      }
    },
    async runtimeReady(attemptID: string) {
      const [attempt] = await database.db
        .select({ state: runtimeAttempt.state })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, attemptID));
      return attempt?.state === "ready";
    },
    demandRuntime: createRuntimeDemand(runtimeController, runtimeHub),
  };
}
export type RuntimeSubsystem = Awaited<ReturnType<typeof wireRuntime>>;
