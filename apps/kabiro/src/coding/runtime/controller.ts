import type { createDatabase, DatabaseTransaction } from "#db/client";
import { personalWorkspaceIdentity } from "#domain/digests";
import type { createForgejoClient } from "#forge/forge";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import {
  createChangeAgentStop,
  createCodingRuntimeShutdown,
  requireStoppedAgentInputsIn,
} from "../../agents/agent/api";
import { createAccessController, type createProjectAppPreviews } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { hasActiveCodingTurnIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { requireSetupReady } from "../../platform/setup/execution-gate";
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
import { createSubstrateIsolated } from "./substrate-isolated";
import { createSubstrateVerification } from "./substrate-verification";
import {
  configuredSubstrateInstallation,
  createSubstrateWorkspaces,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
} from "./substrate-workspaces";

type Database = ReturnType<typeof createDatabase>;
type IsolatedRuntimeKind = "staging" | "verification" | "publication" | "learning" | null;
type PersonalStartRecorder = (sql: DatabaseTransaction, workspaceID: string) => Promise<void>;

export function selectRuntimeOwner<I, V, W>(
  owners: { isolated: I; verification: V; workspaces: W },
  isolatedKind: IsolatedRuntimeKind,
): I | V | W {
  return isolatedKind === "staging" || isolatedKind === "publication" || isolatedKind === "learning"
    ? owners.isolated
    : isolatedKind === "verification"
      ? owners.verification
      : owners.workspaces;
}

export type RuntimeControllerOptions = {
  configuration?: SubstrateInstallationConfiguration;
  call?: SubstrateCall;
  provisionerCall?: SubstrateCall;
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
  const installation = substrateInstallationConfiguration(selected);
  const forgeAPIURL = options.forgeConfig?.apiURL ?? process.env["KABIRO_FORGEJO_API_URL"];
  const forgePublicURL = options.forgeConfig?.publicURL ?? process.env["KABIRO_FORGEJO_PUBLIC_URL"];
  const forgeOwner = options.forgeConfig?.owner ?? process.env["KABIRO_FORGEJO_OWNER"];
  if (!forgeAPIURL || !forgeOwner) throw new Error("Forgejo configuration is required");
  const forgeBinding = { apiURL: forgeAPIURL, publicURL: forgePublicURL, owner: forgeOwner };
  const access = options.access ?? createAccessController(database);
  const repository = createProjectRepositoryReader(options.forge, forgeOwner);
  const shutdownCoding = createCodingRuntimeShutdown(database, hub);
  const projects = new Map<
    string,
    {
      workspaces: ReturnType<typeof createSubstrateWorkspaces>;
      verification: ReturnType<typeof createSubstrateVerification>;
      isolated: ReturnType<typeof createSubstrateIsolated>;
    }
  >();

  const preemptIdle: IdlePreemptHandler = (excludeAttemptID) =>
    preemptIdleAttemptForCapacity(database, controller, excludeAttemptID, { hub });

  function project(projectID: string) {
    let owners = projects.get(projectID);
    if (!owners) {
      const cfg = substrateWorkspaceConfiguration({ ...installation, projectID });
      const { call, provisionerCall: pCall } = options;
      const readCfg = repository.readWorkspaceConfiguration;
      owners = {
        workspaces: createSubstrateWorkspaces(
          database,
          hub,
          connectorSecret,
          cfg,
          call,
          pCall,
          readCfg,
          shutdownCoding,
          preemptIdle,
        ),
        verification: createSubstrateVerification(
          database,
          hub,
          connectorSecret,
          cfg,
          call,
          pCall,
          shutdownCoding,
          readCfg,
          preemptIdle,
        ),
        isolated: createSubstrateIsolated(
          database,
          hub,
          connectorSecret,
          cfg,
          repository.readContract,
          call,
          pCall,
          shutdownCoding,
          readCfg,
          preemptIdle,
        ),
      };
      projects.set(projectID, owners);
    }
    return owners;
  }

  async function execution(attemptID: string) {
    const [attempt] = await database.client<
      { projectID: string; isolatedKind: IsolatedRuntimeKind }[]
    >`SELECT project_id AS "projectID", isolated_kind AS "isolatedKind"
      FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
    if (!attempt) throw new CommandError("not-found", "Runtime Attempt not found");
    const runtime = await selectRuntimeOwner(
      project(attempt.projectID),
      attempt.isolatedKind,
    ).forAttempt(attemptID);
    if (!runtime) throw new Error("Runtime Attempt requires its persisted Substrate owner binding");
    return runtime;
  }

  const requireProjectID = (rows: { projectID: string }[], label: string) => {
    const id = rows[0]?.projectID;
    if (!id) throw new CommandError("not-found", `${label} not found`);
    return id;
  };
  const resumeAttempt = async (attemptID: string, userID: string, sourceOnly = false) => {
    const observed = await (await execution(attemptID)).resume(userID, sourceOnly);
    return getRuntimeAttempt(database, async () => observed, attemptID);
  };
  const recordedAttempt = (attemptID: string) =>
    getRecordedRuntimeAttempt(database, attemptID, async (id) => (await execution(id)).get());

  const status = createStatusObserver(database, hub, execution);

  const controller = {
    recoverAttempt: async (attemptID: string) =>
      void (await (await execution(attemptID)).recover()),
    async authorizeConnector(request: Request) {
      const attemptID = request.headers.get("x-kabiro-runtime-attempt");
      if (!attemptID) return false;
      try {
        return await (await execution(attemptID)).authorizeConnector(request);
      } catch {
        return false;
      }
    },
    async recover() {
      const ids = await database.client<{ projectID: string }[]>`
        SELECT DISTINCT project_id AS "projectID" FROM kabiro.runtime_attempt
        WHERE state <> 'stopped' AND deleted_at IS NULL`;
      let observing = false;
      return () => {
        if (observing) return;
        observing = true;
        for (const { projectID } of ids) {
          const { workspaces, verification, isolated } = project(projectID);
          for (const owner of [workspaces, verification, isolated])
            void owner.recover().catch(reportFailure("Native runtime observation is unavailable"));
        }
      };
    },
    async start(
      projectID: string,
      userID: string,
      selectedWorkspaceID?: string,
      recordStart?: PersonalStartRecorder,
    ) {
      await access.requireDevelopment(userID, projectID);
      if (selectedWorkspaceID) {
        const sel = await database.client.begin((sql) =>
          workspaceWriteAuthorityIn(sql, selectedWorkspaceID, userID),
        );
        if (sel.kind !== "personal" || sel.projectID !== projectID || !sel.ownerID)
          throw new CommandError("not-found", "Personal Workspace not found");
        if (selectedWorkspaceID !== personalWorkspaceIdentity(projectID, sel.ownerID).workspaceID)
          throw new CommandError(
            "conflict",
            "Personal Workspace identity differs from its retained owner",
          );
      }
      return recordedAttempt(
        await project(projectID).workspaces.start(
          userID,
          undefined,
          selectedWorkspaceID,
          recordStart,
        ),
      );
    },
    async startPersisted(
      changeID: string,
      userID: string,
      startOptions?: { sourceOnly?: boolean },
    ) {
      const projectID = requireProjectID(
        await database.client<{ projectID: string }[]>`
          SELECT project_id AS "projectID" FROM kabiro.change WHERE id=${changeID}`,
        "Change",
      );
      return recordedAttempt(
        await project(projectID).workspaces.start(
          userID,
          changeID,
          undefined,
          undefined,
          startOptions?.sourceOnly,
        ),
      );
    },
    async ensureStaging(projectID: string, userID: string) {
      await requireSetupReady(database.client, projectID);
      return recordedAttempt(await project(projectID).isolated.stage(userID));
    },
    async startVerification(verificationID: string, userID: string) {
      const [row] = await database.client<{ projectID: string }[]>`
        SELECT c.project_id AS "projectID" FROM kabiro.verification v JOIN kabiro.change c ON c.id=v.change_id WHERE v.id=${verificationID}`;
      if (!row) return null;
      await database.client.begin((sql) => projectAuthorityIn(sql, userID, row.projectID));
      await resolveVerificationJobHandle(database, options.forge, forgeBinding, verificationID);
      return recordedAttempt(
        await project(row.projectID).verification.start(verificationID, userID),
      );
    },
    async startPublication(publicationID: string, userID: string) {
      const projectID = requireProjectID(
        await database.client<{ projectID: string }[]>`
          SELECT project_id AS "projectID" FROM kabiro.project_release
          WHERE attempt IS NOT NULL AND (id=${publicationID} OR attempt->>'id'=${publicationID})`,
        "Publication",
      );
      return recordedAttempt(await project(projectID).isolated.publish(publicationID, userID));
    },
    async startLearning(projectID: string, reviewID: string, userID: string) {
      await requireSetupReady(database.client, projectID);
      return recordedAttempt(await project(projectID).isolated.learn(reviewID, userID));
    },
    async startStagingReplacement(promotionID: string, userID: string) {
      const projectID = requireProjectID(
        await database.client<{ projectID: string }[]>`
          SELECT project_id AS "projectID" FROM kabiro.change WHERE staging_promotion->>'id'=${promotionID} LIMIT 1`,
        "Promotion",
      );
      return recordedAttempt(await project(projectID).isolated.stage(userID, promotionID));
    },
    async resumeForApp(attemptID: string, userID: string) {
      await access.requireRuntime(userID, attemptID, "app");
      return resumeAttempt(attemptID, userID);
    },
    resumeForSource: (attemptID: string, userID: string) => resumeAttempt(attemptID, userID, true),
    async pause(attemptID: string) {
      await options.onAttemptDeactivated?.(attemptID);
      await (await execution(attemptID)).suspend();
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
      await requireStoppedAgentInputsIn(database.client, attemptID);
      await (await execution(attemptID)).stop();
      if (coding && codingStop) await codingStop.confirm(coding.changeID);
      return recordedAttempt(attemptID);
    },
    get: (attemptID: string) =>
      getRuntimeAttempt(database, async (id) => (await execution(id)).get(), attemptID),
    list: (projectID: string | undefined, userID: string) =>
      listRuntimeAttempts(database, projectID, userID),
    processOutput: (attemptID: string) => readProcessOutput(database, hub, attemptID),
    processAction: (
      attemptID: string,
      process: string,
      action: "start" | "stop" | "restart",
      actionOptions?: {
        waitForReady?: boolean;
        signal?: AbortSignal;
      },
    ) => runProcessAction(database, hub, attemptID, process, action, actionOptions),
    closeTerminal: (attemptID: string, terminalID: string) =>
      closeWorkspaceTerminal(database, hub, attemptID, terminalID),
    status,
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
  const serializeAttempt = (row: Awaited<ReturnType<typeof options.runtime.ensureStaging>>) => {
    if (!row)
      throw new CommandError(
        "unavailable",
        "Runtime response is unconfirmed. Observe this same runtime before retrying.",
      );
    return runtimeAttemptSchema.parse(withIsoDates(row));
  };
  const serializeChanges = (rows: Awaited<ReturnType<typeof options.changes.list>>) =>
    changesResponseSchema.parse({
      changes: rows.map((r) => ({ ...r, deliveryApprovedAt: isoTime(r.deliveryApprovedAt) })),
    });
  const serializeAttempts = (rows: Awaited<ReturnType<typeof options.runtime.list>>) =>
    attemptsResponseSchema.parse({ attempts: rows.map(withIsoDates) });
  return {
    startPersonal: async (userID: string, projectID: string) =>
      serializeAttempt(await options.runtime.start(projectID, userID)),
    async startTicket(userID: string, changeID: string) {
      const [row] = await options.database.client<
        { projectID: string; workspaceID: string | null }[]
      >`SELECT c.project_id AS "projectID", w.id AS "workspaceID"
        FROM kabiro.change c LEFT JOIN kabiro.development_workspace w ON w.change_id=c.id WHERE c.id=${changeID}`;
      if (!row) throw new CommandError("not-found", "Change not found");
      await options.access.requireDevelopment(userID, row.projectID);
      if (!row.workspaceID)
        throw new CommandError("conflict", "Prepare workspace source before starting compute");
      if (await hasActiveCodingTurnIn(options.database.client, changeID))
        throw new CommandError(
          "conflict",
          "Coding agent is working on this Ticket. Stop Coding before editing.",
        );
      return serializeAttempt(await options.runtime.startPersisted(changeID, userID));
    },
    async stop(userID: string, attemptID: string) {
      await options.access.requireRuntime(userID, attemptID, "ide");
      const [ws] = await options.database.client<{ id: string | null }[]>`
        SELECT workspace_id AS id FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
      if (ws?.id)
        throw new CommandError(
          "conflict",
          "Use Pause compute for this Workspace. Stop is reserved for isolated execution.",
        );
      try {
        return serializeAttempt(await options.runtime.stop(attemptID));
      } finally {
        options.revokeAttempt(attemptID);
        options.suspendAttempt(attemptID);
      }
    },
    async cancelChange(userID: string, changeID: string) {
      await options.access.requireDevelopment(
        userID,
        await options.access.requireChange(userID, changeID),
      );
      await options.changes.cancel(changeID);
      await options.closeBrowser(changeID);
      await options.cancelDelivery(changeID);
      const cancelled = await options.changes.get(changeID);
      return changeSchema.parse(
        cancelled
          ? { ...cancelled, deliveryApprovedAt: isoTime(cancelled.deliveryApprovedAt) }
          : cancelled,
      );
    },
    async changes(userID: string, projectID?: string) {
      if (projectID) await options.access.requireProject(userID, projectID);
      return serializeChanges(await options.changes.list(projectID, userID));
    },
    async attempts(userID: string, projectID?: string) {
      if (projectID) await options.access.requireProject(userID, projectID);
      return serializeAttempts(await options.runtime.list(projectID, userID));
    },
    async previews(userID: string, projectID: string) {
      await options.access.requireProject(userID, projectID);
      return appPreviewsSchema.parse({ previews: await options.previews(projectID, userID) });
    },
    async projectLifecycle(userID: string, projectID: string) {
      await options.access.requireProject(userID, projectID);
      const [c, a, p] = await Promise.all([
        options.changes.list(projectID, userID),
        options.runtime.list(projectID, userID),
        options.previews(projectID, userID),
      ]);
      return {
        ...serializeChanges(c),
        ...serializeAttempts(a),
        ...appPreviewsSchema.parse({ previews: p }),
      };
    },
    async ensureStaging(userID: string, projectID: string) {
      await options.access.requireProject(userID, projectID);
      return serializeAttempt(await options.runtime.ensureStaging(projectID, userID));
    },
  };
}
