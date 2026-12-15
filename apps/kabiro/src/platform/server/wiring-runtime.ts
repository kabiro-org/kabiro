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
import { createRecordedOpenCodeUsage } from "../usage/record-opencode";
import { createUsageService } from "../usage/service";
import type { ServerConfig } from "./config";
import { logFailure, reportFailure } from "./failure-log";
import { kabiroRequestURL } from "./http";
import type { WiringHooks } from "./wiring-hooks";

export type PlatformWiringInput = {
  config: ServerConfig;
  database: ReturnType<typeof createDatabase>;
  runtimeSecret: string;
  hooks?: WiringHooks;
};

/**
 * Wires foundational platform services: identity, access control, Forgejo
 * reconciliation, models, environments, skills, MCP, usage
 * and learning, running their startup bootstrap and recovery hooks in order.
 */
export async function wirePlatform({
  config,
  database,
  runtimeSecret,
  hooks,
}: PlatformWiringInput) {
  const { kabiroOrigin } = config;
  const {
    apiURL: forgeAPIURL,
    owner: forgeOwner,
    token: forgeToken,
    adminToken: forgeAdminToken,
    transportOrigin: forgeTransportOrigin,
    publicOrigin: forgePublicOrigin,
  } = config.forge;

  const forgeClient = createForgejoClient({ apiURL: forgeAPIURL, token: forgeToken });

  const kabiroAuth = createIdentityConfiguration(
    database,
    runtimeSecret,
    undefined,
    [...config.identityAllowedOrigins],
    {
      onSessionsInvalidated: () => hooks?.onSessionsInvalidated(),
    },
  );
  await kabiroAuth.bootstrap();

  const accessController = createAccessController(database);
  const forgeAccess = forgeAdminToken
    ? createForgeAccessReconciliation({
        database,
        forge: createForgejoAccess({
          apiURL: forgeAPIURL,
          token: forgeAdminToken,
        }),
        owner: forgeOwner,
        origin: forgeTransportOrigin,
        publicOrigin: forgePublicOrigin,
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
    kabiroOrigin,
  );
  const mcpOAuthCallback = createMCPOAuthCallback(mcpConnections);
  await modelConnections
    .recover()
    .catch(reportFailure("Model connection save recovery is unavailable"));

  const usageService = createUsageService(database);
  const learningService = createLearningService(database, accessController);

  async function requireSession(request: Request) {
    return kabiroAuth.session(request);
  }

  return {
    kabiroAuth,
    requireSession,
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
    usageService,
    learningService,
  };
}

export type PlatformSubsystem = Awaited<ReturnType<typeof wirePlatform>>;

export type RuntimeWiringInput = {
  config: ServerConfig;
  database: ReturnType<typeof createDatabase>;
  runtimeSecret: string;
  nativeSetup: SubstrateInstallationConfiguration;
  platform: PlatformSubsystem;
  hooks: WiringHooks;
};

/**
 * Wires native Substrate runtime hub, workspaces, sources, developer IDE,
 * build browser, media/attachments, releases and access revocation.
 */
export async function wireRuntime({
  config,
  database,
  runtimeSecret,
  nativeSetup,
  platform,
  hooks,
}: RuntimeWiringInput) {
  const { kabiroOrigin } = config;
  const {
    apiURL: forgeAPIURL,
    owner: forgeOwner,
    token: forgeToken,
    adminToken: forgeAdminToken,
    publicOrigin: forgePublicOrigin,
    discoveryURL: forgeDiscoveryURL,
  } = config.forge;
  const {
    kabiroAuth,
    accessController,
    forgeClient,
    forgeAccess,
    modelConnections,
    environmentSecrets,
    mcpConnections,
  } = platform;

  let runtimeControllerRef: ReturnType<typeof createRuntimeController> | undefined;
  let buildBrowserControllerRef: ReturnType<typeof createBuildBrowserController> | undefined;

  const runtimeHub = new RuntimeHub(async (attemptID, phase, error) => {
    if (!runtimeControllerRef) {
      throw new Error("Kabiro runtime controller was invoked before wiring completed");
    }
    await runtimeControllerRef.status(attemptID, phase, error);
    try {
      hooks.onRuntimeActivity();
      if (phase === "ready") {
        await hooks.onRuntimeReady(attemptID);
        await buildBrowserControllerRef?.recover(attemptID);
      }
    } catch (cause) {
      // Persistence succeeded. Dependent recovery must not reject that status
      // and interrupt healthy compute. Pending admissions have their own drain.
      logFailure("Runtime work reconciliation needs another observation", cause, {
        component: "runtime-hub",
        attemptId: attemptID,
      });
    }
  });

  // Bridge WebSocket connectivity transitions to SSE read invalidation so personal-coding
  // panels wake immediately even when the DB attempt row was already 'ready' before the WS connected.
  runtimeHub.onConnectivityChange((attemptID, event) => {
    if (event !== "connected" && event !== "disconnected") return;
    if (!z.uuid().safeParse(attemptID).success) return;
    void notifyPersonalWorkspaceInvalidation(database.client, { attemptId: attemptID }).catch(
      (cause) => {
        logFailure("Runtime connectivity SSE invalidation failed", cause, {
          component: "runtime-hub",
          attemptId: attemptID,
        });
      },
    );
  });

  const runtimeBootstrapEndpoint = createRuntimeBootstrapEndpoint(database, runtimeSecret);
  const runtimeEnvironmentByActorEndpoint = createRuntimeEnvironmentByActorEndpoint(
    database,
    environmentSecrets,
    runtimeSecret,
    runtimeHub,
  );
  const recordedOpenCodeUsage = createRecordedOpenCodeUsage(database);
  const relayUsageDrainInFlight = new Set<string>();
  const relayModel = createModelRelay(
    database,
    runtimeSecret,
    undefined,
    async (turnID, attemptID, sessionID) => {
      if (relayUsageDrainInFlight.has(turnID)) return;
      relayUsageDrainInFlight.add(turnID);
      void recordedOpenCodeUsage
        .drain(
          turnID,
          createOpenCodeClient((request, path) =>
            runtimeHub.request(attemptID, "agent", request, path),
          ),
          sessionID,
        )
        .catch((cause) => {
          logFailure("Background OpenCode usage drain failed", cause, {
            component: "model-relay",
            turnId: turnID,
            attemptId: attemptID,
          });
        })
        .finally(() => {
          relayUsageDrainInFlight.delete(turnID);
        });
    },
    modelConnections,
  );

  const reviewMedia = createReviewMedia(database);
  const reviewMediaRoutes = createReviewMediaRoutes(reviewMedia);
  const attachmentStore = createAttachmentStore(database);
  const attachmentRoutes = createAttachmentRoutes(attachmentStore);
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
    mcpConnections,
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
  const runtimeAccess = createRuntimeAccess(database, (token) => runtimeHub.revokeAccess(token), {
    policy: identityPolicy,
  });
  const workspaceSources = createWorkspaceSourceController(database, runtimeHub, {
    wakeForAccess: (workspaceID, userID, signal, write = true) => {
      if (!runtimeControllerRef) {
        throw new Error("Kabiro runtime controller was invoked before wiring completed");
      }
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
    stopCoding: async (changeID) => {
      await hooks.stopCoding(changeID);
    },
    onAttemptDeactivated: cleanupAttemptDesktop,
    forge: forgeClient,
    forgeConfig: {
      apiURL: forgeAPIURL,
      publicURL: forgePublicOrigin,
      owner: forgeOwner,
    },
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
  const personalCoding = createPersonalCoding(database, runtimeHub);
  const workspaceSubmission = createWorkspaceSubmission(
    database,
    runtimeHub,
    forgeClient,
    { username: forgeOwner, password: forgeToken },
    {
      protect: async (changeID, writers) => {
        if (!forgeAccess)
          throw new CommandError("unavailable", "Forge writing authority is not configured");
        await forgeAccess.protectChange(changeID, writers);
      },
    },
  );
  const workspaceTransferRoutes = createWorkspaceTransferRoutes({
    identity: kabiroAuth,
    files: workspaceFiles,
    origin: kabiroOrigin,
  });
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
      apiURL: forgeAPIURL,
      token: forgeToken,
      ...(forgeAdminToken ? { adminToken: forgeAdminToken } : {}),
    }),
    apiURL: forgeAPIURL,
    publicURL: forgePublicOrigin,
    owner: forgeOwner,
    access: accessController,
  });

  const sourceProtocol = createWorkspaceSourceProtocol(workspaceSources);
  const projectAppPreviews = createProjectAppPreviews(
    database,
    (id) => runtimeHub.appChannels(id),
    (id, channel) => {
      const process = runtimeHub.processes(id).find((candidate) => candidate.name === channel);
      return process
        ? {
            state: process.state,
            ...(process.exitCode === undefined ? {} : { exitCode: process.exitCode }),
          }
        : undefined;
    },
    { forge: forgeClient },
  );
  const idleCompute = createIdleCompute(
    database,
    runtimeHub,
    runtimeController,
    undefined,
    undefined,
    undefined,
    () => substrateBrowsers.reconcilePreviewDesktops(),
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

  async function isActiveSessionAuthorized(
    userID: string,
    sessionID: string | undefined,
  ): Promise<boolean> {
    if (!sessionID) return false;
    return hasActivePolicySession(database.db, {
      userId: userID,
      sessionId: sessionID,
      policy: await identityPolicy(),
      requireAccountActive: true,
    });
  }

  async function sweepDesktopVnc(): Promise<boolean> {
    let checked = 0;
    await desktopVncHandler.sweep(async (data) => {
      checked++;
      if (!(await isActiveSessionAuthorized(data.userID, data.sessionID))) return false;
      try {
        if (data.attemptID) {
          await accessController.requireRuntime(data.userID, data.attemptID, "app");
        }
        return true;
      } catch (cause) {
        if (cause instanceof CommandError) return false;
        throw cause;
      }
    });
    return checked > 0;
  }

  hooks.registerSessionInvalidation(async () => {
    await Promise.allSettled([runtimeAccess.sweep(), developerIDEEdge.sweep(), sweepDesktopVnc()]);
  });

  const revokeAccountAccess = createAccountRevocation({
    database,
    sweepRuntime: () => runtimeAccess.sweep(),
    reconcileEditor: (userID) => developerIDEEdge.sweep(userID),
    reconcileSources: (userID) => workspaceSources.reconcileUserAccess(userID),
    revokeRealtime: (userID) => {
      desktopVncHandler.revokeUser(userID);
      // Revokes both voiceStreamHandler and agentVoiceLiveHandler via wiring-services.
      hooks.revokeVoiceUser(userID);
    },
    stopRuntime: async (attemptID) => {
      await cleanupAttemptDesktop(attemptID);
      return runtimeController.stop(attemptID);
    },
    stopAgent: (changeID) => hooks.stopCoding(changeID, true),
    reconcileForge: async (userID) => forgeAccess?.reconcile(userID),
  });
  const accessRevocation = createAccessRevocation(database, revokeAccountAccess);
  const forgeIdentityRoutes = createForgeIdentityRoutes({
    database,
    identity: kabiroAuth,
    forgeOrigin: forgePublicOrigin,
    discoveryURL: forgeDiscoveryURL,
    reconcile: async () => {
      await accessRevocation.drain();
    },
  });
  const accessService = createAccessService({
    database,
    identity: kabiroAuth,
    async revokeMember(projectID, userID) {
      await runtimeAccess.revokeMember(projectID, userID);
      await workspaceSources.revokeMember(projectID, userID);
      await developerIDEEdge.revokeUser(userID);
      hooks.revokeVoiceUser(userID);
      await sweepDesktopVnc();
    },
    revokeAccount: revokeAccountAccess,
    onRevocationEnqueued: (userID) =>
      userID ? accessRevocation.drainUser(userID) : accessRevocation.wake(),
    forgeOrigin: forgeAccess ? forgePublicOrigin : undefined,
    mcpAuthorization: kabiroAuth,
  });

  const [observeRecoveredRuntimes] = await Promise.all([
    runtimeController.recover(),
    substrateBrowsers
      .reconcilePreviewDesktops()
      .catch(reportFailure("Preview desktop cleanup recovery is unavailable")),
  ]);

  function sameRuntimeOrigin(request: Request) {
    const origin = request.headers.get("origin");
    if (origin === null) return false;
    try {
      return new URL(origin).origin === kabiroRequestURL(request, kabiroOrigin).origin;
    } catch {
      return false;
    }
  }

  async function runtimeReady(attemptID: string) {
    const [attempt] = await database.db
      .select({ state: runtimeAttempt.state })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, attemptID));
    return attempt?.state === "ready";
  }

  const demandRuntime = createRuntimeDemand(runtimeController, runtimeHub);

  return {
    runtimeHub,
    runtimeBootstrapEndpoint,
    runtimeEnvironmentByActorEndpoint,
    relayModel,
    reviewMedia,
    reviewMediaRoutes,
    attachmentStore,
    attachmentRoutes,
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
    personalCoding,
    workspaceSubmission,
    workspaceTransferRoutes,
    userSSHKeys,
    workspaceSSHGateway,
    releaseController,
    sourceProtocol,
    projectAppPreviews,
    idleCompute,
    developerEditors,
    developerIDEEdge,
    accessRevocation,
    forgeIdentityRoutes,
    accessService,
    observeRecoveredRuntimes,
    sameRuntimeOrigin,
    runtimeReady,
    demandRuntime,
  };
}

export type RuntimeSubsystem = Awaited<ReturnType<typeof wireRuntime>>;
