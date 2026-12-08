import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import { createForgejoAccess } from "#forge/access";
import { createForgejoClient } from "#forge/forge";
import { createForgejoReleases } from "#forge/releases";
import { createAccountRevocation } from "../access/account-revocation";
import { createAccessController } from "../access/controller";
import { createForgeAccessReconciliation } from "../access/forge";
import { createForgeIdentityRoutes } from "../access/forge-routes";
import { createIdentityConfiguration } from "../access/identity-configuration";
import { createProjectAppPreviews } from "../access/previews";
import { createAccessRevocation } from "../access/revocation";
import { createRuntimeAccess } from "../access/runtime";
import { createAccessService } from "../access/service";
import { createUserSSHKeys } from "../access/ssh-keys";
import { createBuildBrowserController } from "../agent/browser-controller";
import { createBuildBrowserEndpoint } from "../agent/browser-endpoint";
import { createCandidateReviewController } from "../agent/candidate-review";
import { createOpenCodeClient } from "../agent/opencode-adapter";
import { createReviewExecutionReader } from "../agent/review-execution";
import { createVerificationTools } from "../agent/verification-tools";
import { createAttachmentRoutes } from "../attachments/routes";
import { createAttachmentStore } from "../attachments/store";
import { createAttachmentTools } from "../attachments/tools";
import { CommandError } from "../command-error";
import { createEnvironmentController } from "../environments/controller";
import { createOpenBaoEnvironmentSecrets } from "../environments/openbao";
import { createRuntimeEnvironmentEndpoint } from "../environments/runtime";
import { logFailure, reportFailure } from "../failure-log";
import { createLearningService } from "../learning/service";
import { createLearningWorker } from "../learning/worker";
import { createMCPConnections } from "../mcp/connections";
import { createMCPOAuthCallback } from "../mcp/oauth-callback";
import { createMCPSecrets } from "../mcp/secrets";
import { createMCPSourceEndpoint } from "../mcp/sources";
import { createModelConnections } from "../models/connections";
import { createModelSettingsController } from "../models/controller";
import { createModelRelay } from "../models/relay";
import { createOpenBaoModelSecrets } from "../models/secrets";
import { createModelService } from "../models/service";
import { createUIPreferenceController } from "../preferences/controller";
import { createDesktopStateController } from "../preferences/desktop-state";
import { projectResearchTools } from "../project-agent/research-service";
import { createReleaseController } from "../releases/controller";
import { createReleaseSecrets } from "../releases/secrets";
import { kabiroRequestURL } from "../request-origin";
import { createVisualReviewController } from "../review/controller";
import { createReviewMedia } from "../review/media";
import { createReviewMediaRoutes } from "../review/media-routes";
import { createDesktopVncHandler, createSubstrateBrowsers } from "../runtime/api";
import { createRuntimeController } from "../runtime/controller";
import { createRuntimeDemand } from "../runtime/demand";
import { RuntimeHub } from "../runtime/hub";
import { createIdleCompute } from "../runtime/idle";
import type { SubstrateInstallationConfiguration } from "../runtime/substrate-workspaces";
import { createSkillController } from "../skills/controller";
import { createSkillService } from "../skills/service";
import { createRecordedOpenCodeUsage } from "../usage/record-opencode";
import { createUsageService } from "../usage/service";
import { createWorkspaceCollaboration } from "../workspace/collaboration";
import { createWorkspaceCommands } from "../workspace/commands";
import { createWorkspaceComputeAccess } from "../workspace/compute-access";
import { createWorkspaceContainerFiles } from "../workspace/container-files";
import { createDeveloperIDEController } from "../workspace/developer-ide-controller";
import { createDeveloperIDEEdge } from "../workspace/developer-ide-edge";
import { createDeveloperIDERuntime } from "../workspace/developer-ide-runtime";
import { createPersonalCoding } from "../workspace/personal-coding";
import { createWorkspaceSharing } from "../workspace/sharing";
import { createWorkspaceSourceController } from "../workspace/source-controller";
import { createWorkspaceSourceProtocol } from "../workspace/source-protocol";
import { createWorkspaceSSHGateway } from "../workspace/ssh-gateway";
import { createWorkspaceSubmission } from "../workspace/submission";
import { createSubstrateSources } from "../workspace/substrate-source";
import { createWorkspaceTransferRoutes } from "../workspace/transfer-routes";
import type { ServerConfig } from "./config";
import type { WiringHooks } from "./wiring-hooks";

export type PlatformWiringInput = {
  config: ServerConfig;
  database: ReturnType<typeof createDatabase>;
  runtimeSecret: string;
};

/**
 * Wires foundational platform services: identity, access control, Forgejo
 * reconciliation, UI preferences, models, environments, skills, MCP, usage
 * and learning, running their startup bootstrap and recovery hooks in order.
 */
export async function wirePlatform({ config, database, runtimeSecret }: PlatformWiringInput) {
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

  const kabiroAuth = createIdentityConfiguration(database, runtimeSecret, undefined, [
    ...config.identityAllowedOrigins,
  ]);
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

  const uiPreferenceController = createUIPreferenceController(database);
  const desktopStateController = createDesktopStateController(database, accessController);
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
  await Promise.all([
    modelConnections
      .recover()
      .catch(reportFailure("Model connection save recovery is unavailable")),
    environmentController
      .recover()
      .catch(reportFailure("Environment save recovery is unavailable")),
    mcpConnections.recover().catch(reportFailure("MCP credential recovery is unavailable")),
  ]);

  const usageService = createUsageService(database, accessController);
  const learningService = createLearningService(database, accessController);
  const learningWorker = createLearningWorker(database, { signingKey: runtimeSecret });

  async function requireSession(request: Request) {
    return kabiroAuth.session(request);
  }

  return {
    kabiroAuth,
    requireSession,
    accessController,
    forgeClient,
    forgeAccess,
    uiPreferenceController,
    desktopStateController,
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
    learningWorker,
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

  const runtimeHub = new RuntimeHub(async (attemptID, phase, error) => {
    await hooks.runtimeStatus(attemptID, phase, error);
    try {
      hooks.onRuntimeActivity();
      if (phase === "ready") {
        await hooks.onRuntimeReady(attemptID);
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

  const runtimeEnvironmentEndpoint = createRuntimeEnvironmentEndpoint(
    database,
    environmentSecrets,
    runtimeSecret,
    runtimeHub,
  );
  const relayModel = createModelRelay(
    database,
    runtimeSecret,
    undefined,
    (turnID, attemptID, sessionID) =>
      createRecordedOpenCodeUsage(database).drain(
        turnID,
        createOpenCodeClient((request, path) =>
          runtimeHub.request(attemptID, "agent", request, path),
        ),
        sessionID,
      ),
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
  hooks.registerBuildBrowserReady((attemptID) => buildBrowserController.recover(attemptID));

  const mcpSourceEndpoint = createMCPSourceEndpoint(
    database,
    mcpConnections,
    buildBrowserController,
    projectResearchTools,
  );
  const buildBrowserEndpoint = createBuildBrowserEndpoint(
    buildBrowserController,
    createCandidateReviewController(
      database,
      forgeClient,
      createReviewExecutionReader(database, runtimeHub, environmentSecrets),
    ),
    visualReview,
    createAttachmentTools(database, attachmentStore),
    createVerificationTools(database, forgeClient),
  );

  const runtimeAccess = createRuntimeAccess(database, (token) => runtimeHub.revokeAccess(token));
  const nativeSources = createSubstrateSources(database, runtimeHub);
  const workspaceSources = createWorkspaceSourceController(database, runtimeHub, nativeSources, {
    supportsInitialRole: (attemptID, sql) => hooks.supportsInitialSourceRole(attemptID, sql),
    wakeForAccess: (workspaceID, userID, signal, write = true) =>
      hooks.wakeForAccess(workspaceID, userID, signal, write),
  });
  const workspaceCollaboration = createWorkspaceCollaboration(database, workspaceSources);
  const workspaceSharing = createWorkspaceSharing(database, async (workspaceID, userID) => {
    workspaceCollaboration.revoke(workspaceID, userID);
    workspaceSources.revokeSharedMember(workspaceID, userID);
    await runtimeAccess.revokeWorkspaceMember(workspaceID, userID);
  });
  await workspaceSharing.recover().catch(reportFailure("Workspace access recovery is unavailable"));

  const runtimeController = createRuntimeController(database, runtimeHub, runtimeSecret, {
    configuration: nativeSetup,
    stopCoding: (changeID, handoff) => hooks.stopCoding(changeID, handoff),
    onAttemptDeactivated: cleanupAttemptDesktop,
    sources: nativeSources,
    forge: forgeClient,
    forgeConfig: {
      apiURL: forgeAPIURL,
      publicURL: forgePublicOrigin,
      owner: forgeOwner,
    },
    access: accessController,
  });
  hooks.registerRuntime({
    runtimeStatus: (attemptID, phase, error) => runtimeController.status(attemptID, phase, error),
    supportsInitialSourceRole: (attemptID, sql) =>
      runtimeController.supportsInitialSourceRole(attemptID, sql),
    wakeForAccess: async (workspaceID, userID, signal, write = true) => {
      await createWorkspaceComputeAccess(
        database,
        runtimeHub,
        runtimeController,
        () => signal?.aborted ?? false,
      )(workspaceID, userID, write, undefined, signal, true);
    },
  });

  const workspaceCommands = createWorkspaceCommands(
    database,
    runtimeHub,
    runtimeController,
    runtimeSecret,
  );
  const workspaceFiles = createWorkspaceContainerFiles(
    database,
    runtimeHub,
    runtimeController,
    runtimeSecret,
  );
  const personalCoding = createPersonalCoding(database, runtimeHub);
  const workspaceSubmission = createWorkspaceSubmission(
    database,
    runtimeHub,
    workspaceCollaboration,
    forgeClient,
    { username: forgeOwner, password: forgeToken },
    {
      fenceSource: workspaceSources.fenceChange,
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

  const developerEditors = createDeveloperIDEController(database);
  const developerIDEEdge = createDeveloperIDEEdge(
    database,
    developerEditors,
    workspaceSources,
    kabiroOrigin,
    createDeveloperIDERuntime(
      database,
      runtimeController,
      runtimeHub,
      runtimeAccess,
      hooks.writerAccess,
    ),
    workspaceCollaboration,
  );

  const revokeAccountAccess = createAccountRevocation({
    database,
    sweepRuntime: () => runtimeAccess.sweep(),
    reconcileEditor: (userID) => developerIDEEdge.sweep(userID),
    reconcileSources: (userID) => workspaceSources.reconcileUserAccess(userID),
    stopRuntime: async (attemptID) => {
      await cleanupAttemptDesktop(attemptID);
      return runtimeController.stop(attemptID);
    },
    stopAgent: (changeID) => hooks.tryStopCoding(changeID),
    reconcileForge: async (userID) => forgeAccess?.reconcile(userID),
  });
  const accessRevocation = createAccessRevocation(database, revokeAccountAccess);
  const forgeIdentityRoutes = createForgeIdentityRoutes({
    database,
    identity: kabiroAuth,
    forgeOrigin: forgePublicOrigin,
    discoveryURL: forgeDiscoveryURL,
    reconcile: accessRevocation.drain,
  });
  const accessService = createAccessService({
    database,
    identity: kabiroAuth,
    async revokeMember(projectID, userID) {
      await runtimeAccess.revokeMember(projectID, userID);
      await workspaceSources.revokeMember(projectID, userID);
      await developerEditors.revokeMember(projectID, userID);
      await developerIDEEdge.revokeUser(userID);
    },
    revokeAccount: revokeAccountAccess,
    forgeOrigin: forgeAccess ? forgePublicOrigin : undefined,
    mcpAuthorization: kabiroAuth,
  });

  const [observeRecoveredRuntimes] = await Promise.all([
    runtimeController.recover(),
    workspaceSources.recover(),
    developerEditors.recover(),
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
    runtimeEnvironmentEndpoint,
    relayModel,
    reviewMedia,
    reviewMediaRoutes,
    attachmentStore,
    attachmentRoutes,
    visualReview,
    desktopVncHandler,
    buildBrowserController,
    mcpSourceEndpoint,
    buildBrowserEndpoint,
    runtimeAccess,
    workspaceSources,
    workspaceCollaboration,
    workspaceSharing,
    runtimeController,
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
