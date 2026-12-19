import type { createDatabase, DbExecutor } from "#db/client";
import type { createForgejoClient } from "#forge/forge";
import type { SubstrateCall, SubstrateControl } from "#runtime-kubernetes/substrate-control";
import { createChangeAgentStop, createCodingRuntimeShutdown } from "../../agents/agent/api";
import { createAccessController, type createProjectAppPreviews } from "../../platform/access/api";
import { projectAuthorityIn, requireSetupReady } from "../../platform/access/authority";
import { hasActiveCodingTurnIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { createChangeController } from "../change/api";
import { changeSchema, changesResponseSchema } from "../change/contracts";
import { appPreviewsSchema, attemptsResponseSchema, runtimeAttemptSchema } from "./contracts";
import {
  closeWorkspaceTerminal,
  createProjectRepositoryReader,
  createStatusObserver,
  getRecordedRuntimeAttempt,
  getRuntimeAttempt,
  listRuntimeAttempts,
  readProcessOutput,
  resolveVerificationJobHandle,
  runProcessAction,
} from "./controller-views";
import type { RuntimeHub } from "./hub";
import { type IdlePreemptHandler, preemptIdleAttemptForCapacity } from "./idle";
import { createSubstrateLifecycle } from "./substrate";
import {
  configuredSubstrateInstallation,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
} from "./substrate-config";
import { createSubstrateProvisioner } from "./substrate-provision";

type Database = ReturnType<typeof createDatabase>;

type RuntimeControllerOptions = {
  configuration?: SubstrateInstallationConfiguration;
  call?: SubstrateCall | SubstrateControl;
  provisionerCall?: SubstrateCall | SubstrateControl;
  stopCoding?: (changeID: string) => Promise<unknown>;
  onAttemptDeactivated?: (attemptID: string) => void | Promise<void>;
  forge: ReturnType<typeof createForgejoClient>;
  forgeConfig?: { apiURL: string; publicURL?: string; owner: string };
  access?: Pick<ReturnType<typeof createAccessController>, "requireRuntime" | "requireDevelopment">;
};

export function createRuntimeController(
  database: Database,
  hub: RuntimeHub,
  connectorSecret: string,
  options: RuntimeControllerOptions,
) {
  const selected = options.configuration ?? configuredSubstrateInstallation();
  if (!selected) throw new Error("Kabiro requires its Substrate installation configuration");
  const installation = options.configuration
    ? substrateInstallationConfiguration(selected)
    : selected;
  const forgeAPIURL = options.forgeConfig?.apiURL ?? process.env["KABIRO_FORGEJO_API_URL"];
  const forgePublicURL = options.forgeConfig?.publicURL ?? process.env["KABIRO_FORGEJO_PUBLIC_URL"];
  const forgeOwner = options.forgeConfig?.owner ?? process.env["KABIRO_FORGEJO_OWNER"];
  if (!forgeAPIURL || !forgeOwner) throw new Error("Forgejo configuration is required");
  const forgeBinding = { apiURL: forgeAPIURL, publicURL: forgePublicURL, owner: forgeOwner };
  const access = options.access ?? createAccessController(database);
  const repository = createProjectRepositoryReader(options.forge, forgeOwner);
  const shutdownCoding = createCodingRuntimeShutdown(database, hub);
  const preemptIdle: IdlePreemptHandler = (excludeAttemptID) =>
    preemptIdleAttemptForCapacity(database, controller, excludeAttemptID, { hub });

  const lifecycle = createSubstrateLifecycle({
    database,
    hub,
    secret: connectorSecret,
    installation,
    editor: options.call,
    owner: options.provisionerCall,
    shutdownCoding,
    preemptIdle,
  });
  const provisioner = createSubstrateProvisioner({
    database,
    secret: connectorSecret,
    installation,
    lifecycle,
    readConfiguration: repository.readWorkspaceConfiguration,
    readContract: repository.readContract,
  });

  const recordedAttempt = (attemptID: string) =>
    getRecordedRuntimeAttempt(database, attemptID, (id) => lifecycle.get(id));

  const startInProject = async (
    rows: Promise<{ projectID: string }[]>,
    label: string,
    run: (projectID: string) => Promise<string>,
  ) => {
    const projectID = (await rows)[0]?.projectID;
    if (!projectID) throw new CommandError("not-found", `${label} not found`);
    return recordedAttempt(await run(projectID));
  };

  const controller = {
    recoverAttempt: (attemptID: string) => lifecycle.recoverAttempt(attemptID),
    async recover() {
      let observing = false;
      return () => {
        if (observing) return;
        observing = true;
        void provisioner
          .recoverAll()
          .catch(reportFailure("Native runtime observation is unavailable"));
      };
    },
    async start(
      projectID: string,
      userID: string,
      selectedWorkspaceID?: string,
      recordStart?: (tx: DbExecutor, workspaceID: string) => Promise<void>,
    ) {
      await access.requireDevelopment(userID, projectID);
      return recordedAttempt(
        await provisioner.startWorkspace({
          projectID,
          userID,
          selectedWorkspaceID,
          recordStart,
        }),
      );
    },
    startPersisted: (changeID: string, userID: string, startOptions?: { sourceOnly?: boolean }) =>
      startInProject(
        database.client<{ projectID: string }[]>`
          SELECT project_id AS "projectID" FROM kabiro.change WHERE id=${changeID}`,
        "Change",
        (projectID) =>
          provisioner.startWorkspace({
            projectID,
            userID,
            changeID,
            sourceOnly: startOptions?.sourceOnly,
          }),
      ),
    async ensureStaging(projectID: string, userID: string) {
      await requireSetupReady(database.db, projectID);
      return recordedAttempt(await provisioner.startStaging(projectID, userID));
    },
    async startVerification(verificationID: string, userID: string) {
      const [row] = await database.client<{ projectID: string }[]>`
        SELECT c.project_id AS "projectID" FROM kabiro.verification v JOIN kabiro.change c ON c.id=v.change_id WHERE v.id=${verificationID}`;
      if (!row) return null;
      await database.db.transaction((tx) => projectAuthorityIn(tx, userID, row.projectID));
      await resolveVerificationJobHandle(database, options.forge, forgeBinding, verificationID);
      return recordedAttempt(
        await provisioner.startVerification(row.projectID, verificationID, userID),
      );
    },
    startPublication: (publicationID: string, userID: string) =>
      startInProject(
        database.client<{ projectID: string }[]>`
          SELECT project_id AS "projectID" FROM kabiro.project_release
          WHERE attempt_id IS NOT NULL AND (id=${publicationID} OR attempt_id=${publicationID})`,
        "Publication",
        (projectID) => provisioner.startPublication(projectID, publicationID, userID),
      ),
    startStagingReplacement: (promotionID: string, userID: string) =>
      startInProject(
        database.client<{ projectID: string }[]>`
          SELECT project_id AS "projectID" FROM kabiro.change WHERE staging_promotion->>'id'=${promotionID} LIMIT 1`,
        "Promotion",
        (projectID) => provisioner.startStaging(projectID, userID, promotionID),
      ),
    async resumeForApp(attemptID: string, userID: string) {
      await access.requireRuntime(userID, attemptID, "app");
      const observed = await lifecycle.resume(attemptID);
      return getRuntimeAttempt(database, async () => observed, attemptID);
    },
    async resumeForSource(attemptID: string, userID: string) {
      const observed = await provisioner.resumeForSource(attemptID, userID);
      return getRuntimeAttempt(database, async () => observed, attemptID);
    },
    async pause(attemptID: string, pauseOptions?: { fast?: boolean }) {
      await options.onAttemptDeactivated?.(attemptID);
      await lifecycle.suspend(attemptID, pauseOptions);
      return recordedAttempt(attemptID);
    },
    async stop(attemptID: string) {
      await options.onAttemptDeactivated?.(attemptID);
      const [coding] = await database.client<{ changeID: string }[]>`
        SELECT c.id AS "changeID" FROM kabiro.runtime_attempt a
        JOIN kabiro.change c ON c.id=a.change_id AND c.runtime_attempt_id=a.id
        WHERE a.id=${attemptID}
          AND ((c.session_runtime_attempt_id=a.id AND c.session_state NOT IN ('committed','stopped'))
            OR EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=c.id AND t.state IN ('pending','dispatching','running')))`;
      const codingStop = coding ? createChangeAgentStop(database, hub) : undefined;
      if (coding && codingStop) {
        if (options.stopCoding) await options.stopCoding(coding.changeID);
        else {
          await codingStop.persist(coding.changeID);
          await codingStop.confirm(coding.changeID);
        }
      }
      await lifecycle.stop(attemptID);
      if (coding && codingStop) await codingStop.confirm(coding.changeID);
      return recordedAttempt(attemptID);
    },
    get: (attemptID: string) => getRuntimeAttempt(database, (id) => lifecycle.get(id), attemptID),
    list: (projectID: string | undefined, userID: string) =>
      listRuntimeAttempts(database, projectID, userID),
    processOutput: (attemptID: string) => readProcessOutput(database, hub, attemptID),
    processAction: (
      attemptID: string,
      process: string,
      action: "start" | "stop" | "restart",
      actionOptions?: { waitForReady?: boolean; signal?: AbortSignal },
    ) => runProcessAction(database, hub, attemptID, process, action, actionOptions),
    closeTerminal: (attemptID: string, terminalID: string) =>
      closeWorkspaceTerminal(database, hub, attemptID, terminalID),
    status: createStatusObserver(database, hub, (id) => lifecycle.recoverAttempt(id)),
  };
  return controller;
}

const isoTime = (v: unknown) => (v instanceof Date ? v.toISOString() : v);
const withIsoDates = <T extends { createdAt: unknown; updatedAt: unknown; readyAt?: unknown }>(
  row: T,
) => ({
  ...row,
  createdAt: isoTime(row.createdAt),
  updatedAt: isoTime(row.updatedAt),
  ...("readyAt" in row ? { readyAt: isoTime(row.readyAt) } : {}),
});

export function createRuntimeService(options: {
  database: Database;
  access: Pick<
    ReturnType<typeof createAccessController>,
    "requireProject" | "requireChange" | "requireRuntime" | "requireDevelopment"
  >;
  changes: Pick<ReturnType<typeof createChangeController>, "list" | "cancel" | "get">;
  runtime: Pick<
    ReturnType<typeof createRuntimeController>,
    "list" | "ensureStaging" | "start" | "startPersisted" | "stop"
  >;
  previews: ReturnType<typeof createProjectAppPreviews>;
  closeBrowser(changeID: string): Promise<unknown>;
  cancelDelivery(changeID: string): Promise<unknown>;
  revokeAttempt(attemptID: string): void;
  suspendAttempt(attemptID: string): void;
}) {
  const { access, changes, runtime, previews } = options;
  const parseAttempt = (row: Awaited<ReturnType<typeof runtime.ensureStaging>>) => {
    if (!row)
      throw new CommandError(
        "unavailable",
        "Runtime response is unconfirmed. Observe this same runtime before retrying.",
      );
    return runtimeAttemptSchema.parse(withIsoDates(row));
  };
  const parseChanges = (rows: Awaited<ReturnType<typeof changes.list>>) =>
    changesResponseSchema.parse({
      changes: rows.map((r) => ({ ...r, deliveryApprovedAt: isoTime(r.deliveryApprovedAt) })),
    });
  const parseAttempts = (rows: Awaited<ReturnType<typeof runtime.list>>) =>
    attemptsResponseSchema.parse({ attempts: rows.map(withIsoDates) });
  return {
    startPersonal: async (userID: string, projectID: string) =>
      parseAttempt(await runtime.start(projectID, userID)),
    async startTicket(userID: string, changeID: string) {
      const [row] = await options.database.client<
        { projectID: string; workspaceID: string | null }[]
      >`SELECT c.project_id AS "projectID", w.id AS "workspaceID"
        FROM kabiro.change c LEFT JOIN kabiro.development_workspace w ON w.change_id=c.id WHERE c.id=${changeID}`;
      if (!row) throw new CommandError("not-found", "Change not found");
      await access.requireDevelopment(userID, row.projectID);
      if (!row.workspaceID)
        throw new CommandError("conflict", "Prepare workspace source before starting compute");
      if (await hasActiveCodingTurnIn(options.database.db, changeID))
        throw new CommandError(
          "conflict",
          "Coding agent is working on this Ticket. Stop Coding before editing.",
        );
      return parseAttempt(await runtime.startPersisted(changeID, userID));
    },
    async stop(userID: string, attemptID: string) {
      await access.requireRuntime(userID, attemptID, "ide");
      const [ws] = await options.database.client<{ id: string | null }[]>`
        SELECT workspace_id AS id FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
      if (ws?.id)
        throw new CommandError(
          "conflict",
          "Use Pause compute for this Workspace. Stop is reserved for isolated execution.",
        );
      try {
        return parseAttempt(await runtime.stop(attemptID));
      } finally {
        options.revokeAttempt(attemptID);
        options.suspendAttempt(attemptID);
      }
    },
    async cancelChange(userID: string, changeID: string) {
      await access.requireDevelopment(userID, await access.requireChange(userID, changeID));
      await changes.cancel(changeID);
      await options.closeBrowser(changeID);
      await options.cancelDelivery(changeID);
      const cancelled = await changes.get(changeID);
      return changeSchema.parse(
        cancelled
          ? { ...cancelled, deliveryApprovedAt: isoTime(cancelled.deliveryApprovedAt) }
          : cancelled,
      );
    },
    async changes(userID: string, projectID?: string) {
      if (projectID) await access.requireProject(userID, projectID);
      return parseChanges(await changes.list(projectID, userID));
    },
    async attempts(userID: string, projectID?: string) {
      if (projectID) await access.requireProject(userID, projectID);
      return parseAttempts(await runtime.list(projectID, userID));
    },
    async previews(userID: string, projectID: string) {
      await access.requireProject(userID, projectID);
      return appPreviewsSchema.parse({ previews: await previews(projectID, userID) });
    },
    async projectLifecycle(userID: string, projectID: string) {
      await access.requireProject(userID, projectID);
      const [c, a, p] = await Promise.all([
        changes.list(projectID, userID),
        runtime.list(projectID, userID),
        previews(projectID, userID),
      ]);
      return {
        ...parseChanges(c),
        ...parseAttempts(a),
        ...appPreviewsSchema.parse({ previews: p }),
      };
    },
    async ensureStaging(userID: string, projectID: string) {
      await access.requireProject(userID, projectID);
      return parseAttempt(await runtime.ensureStaging(projectID, userID));
    },
  };
}
