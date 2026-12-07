import { closePersistentSubstrateBridges } from "#runtime-kubernetes/substrate-control";
import { pruneCompletedOperations } from "../installation/retention";
import { pruneMastraStorage, shutdownMastraRuntime } from "../mastra/api";
import { drainNativeOperations } from "../runtime/native-lock";
import type { KabiroApplication } from "./application";
import { createBackgroundJobs } from "./background-jobs";

type LifecycleServices = Pick<
  KabiroApplication,
  | "database"
  | "agentController"
  | "attachmentStore"
  | "buildBrowserController"
  | "developerIDEEdge"
  | "deliveryController"
  | "environmentController"
  | "environmentSecrets"
  | "idleCompute"
  | "implementationOrders"
  | "knowledgeController"
  | "learningWorker"
  | "mcpConnections"
  | "monitoringWorker"
  | "observeRecoveredRuntimes"
  | "projectAgentController"
  | "projectSetup"
  | "setupReadiness"
  | "releaseController"
  | "reviewMedia"
  | "runtimeAccess"
  | "runtimeController"
  | "wikiSourceUpdates"
  | "accessRevocation"
  | "workspaceCommands"
  | "workspaceFiles"
  | "workspaceCollaboration"
  | "workspaceSubmission"
> &
  Partial<
    Pick<
      KabiroApplication,
      | "workspaceSources"
      | "workspaceSSHGateway"
      | "developerEditors"
      | "deployTargetsController"
      | "readInvalidationHub"
    >
  >;

export function startKabiroLifecycle(
  application: LifecycleServices,
  dispatchReady: () => Promise<boolean> = async () => true,
) {
  const {
    agentController,
    attachmentStore,
    buildBrowserController,
    developerIDEEdge,
    deliveryController,
    environmentController,
    environmentSecrets,
    idleCompute,
    implementationOrders,
    knowledgeController,
    learningWorker,
    mcpConnections,
    monitoringWorker,
    observeRecoveredRuntimes,
    projectAgentController,
    projectSetup,
    releaseController,
    reviewMedia,
    runtimeAccess,
    runtimeController,
    wikiSourceUpdates,
  } = application;
  let stopping = false;
  let activated = false;
  const jobs = createBackgroundJobs(async () => {
    if (stopping || !(await dispatchReady()) || stopping) return false;
    if (!activated) {
      activated = true;
      observeRecoveredRuntimes();
      idleCompute.start();
    }
    return true;
  });
  // Consolidate periodic work into 4 non-overlapping lanes instead of spawning
  // dozens of independent timers competing for the PostgreSQL pool.
  jobs.lane(
    5_000,
    [
      { failure: "Delivery observation failed", run: () => deliveryController.sweep() },
      {
        failure: "Deploy promotion observation is unavailable",
        run: async () => application.deployTargetsController?.recover(),
      },
      {
        failure: "Retained Build admission failed",
        run: async () => agentController?.dispatchReadyPending(),
      },
      {
        failure: "Retained Stop settlement is unavailable",
        run: async () => agentController?.recoverRetainedStops(),
      },
      {
        failure: "Implementation order observation failed",
        run: () => implementationOrders.reconcile(),
      },
    ],
    true,
  );
  jobs.lane(
    10_000,
    [
      { failure: "Input observation failed", run: () => monitoringWorker.sweep() },
      {
        failure: "Browser cleanup observation is unavailable",
        run: () => buildBrowserController.reconcileCleanup(),
      },
      { failure: "Wiki event admission failed", run: () => wikiSourceUpdates.drain() },
      {
        failure: "Recorded runtime Stop cleanup is unavailable",
        run: () => runtimeController.reconcileStops(),
        everyMs: 15_000,
      },
      {
        failure: "Release observation is unavailable",
        run: () => releaseController.recover(),
        everyMs: 15_000,
      },
      // Observe admitted creates. Never repeat an unconfirmed external repository write.
      {
        failure: "Project setup observation is unavailable",
        run: () => projectSetup.recover(),
        everyMs: 15_000,
      },
      {
        failure: "Shared submission observation is unavailable",
        run: () => application.workspaceSubmission.recover(),
        everyMs: 15_000,
      },
    ],
    true,
  );
  jobs.lane(
    30_000,
    [
      {
        failure: "Native worker capacity admission is unavailable",
        run: () => runtimeController.admitNativeCapacity(),
      },
      { failure: "Editor access refresh failed", run: () => developerIDEEdge.sweep() },
      {
        failure: "Editor recovery observation is unavailable",
        run: async () => application.developerEditors?.recover(),
      },
      {
        failure: "Project preparation recovery is unavailable",
        run: async () => application.setupReadiness.recover?.(),
      },
      {
        failure: "MCP credential recovery is unavailable",
        run: () => mcpConnections.recover(),
      },
      {
        failure: "Runtime access refresh failed",
        run: () => runtimeAccess.sweep(),
        everyMs: 60_000,
      },
      {
        failure: "Work review is unavailable",
        run: () => learningWorker.sweep(),
        everyMs: 60_000,
      },
      {
        failure: "Review media retention is unavailable",
        run: () => reviewMedia.sweep(),
        everyMs: 60_000,
      },
      {
        failure: "Attachment cleanup is unavailable",
        run: () => attachmentStore.sweep(),
        everyMs: 60_000,
      },
      {
        failure: "Worker watchdog check failed",
        run: async () => {
          await agentController?.sweepWatchdog?.();
        },
        everyMs: 2 * 60_000,
      },
    ],
    true,
  );
  jobs.lane(
    15 * 60_000,
    [
      { failure: "Wiki reconciliation failed", run: () => knowledgeController.reconcile() },
      { failure: "Wiki hook reconciliation failed", run: () => wikiSourceUpdates.repair() },
      {
        failure: "Environment secret store renewal failed",
        run: async () => environmentSecrets.renew?.(),
        everyMs: 60 * 60_000,
      },
      {
        failure: "Environment save recovery failed",
        run: () => environmentController.recover(),
        everyMs: 60 * 60_000,
      },
      {
        failure: "Mastra storage retention failed",
        run: () => pruneMastraStorage(),
        everyMs: 6 * 60 * 60_000,
      },
      {
        failure: "Completed operation retention failed",
        run: async () => {
          await pruneCompletedOperations(application.database);
        },
        everyMs: 6 * 60 * 60_000,
      },
    ],
    true,
  );
  let closing: Promise<void> | undefined;
  return () => {
    stopping = true;
    closing ??= (async () => {
      // Stop admitting ticks synchronously, then abort and join owned work.
      // An irreversible Delivery already in flight is observed, never replayed.
      await Promise.all([
        // A restart during Pause or Resume leaves that outcome unconfirmed; wait for it first.
        drainNativeOperations(100_000),
        jobs.close(),
        application.workspaceCommands.close(),
        application.workspaceFiles.close(),
        application.workspaceSSHGateway?.close(),
        application.workspaceCollaboration.close(),
        application.workspaceSubmission.close(),
        monitoringWorker.close(),
        deliveryController.close(),
        learningWorker.close(),
        projectAgentController.shutdown(),
        knowledgeController.close(),
        application.setupReadiness.close(),
      ]);
      await Promise.all([
        idleCompute.close(),
        application.readInvalidationHub?.close(),
        application.accessRevocation.close(),
        application.workspaceSources?.close(),
        application.developerEditors?.close(),
        agentController?.shutdown(),
        shutdownMastraRuntime(),
      ]);
      closePersistentSubstrateBridges();
    })();
    return closing;
  };
}
