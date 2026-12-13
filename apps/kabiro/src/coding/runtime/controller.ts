import { stripVTControlCharacters } from "node:util";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql as query,
} from "drizzle-orm";
import type { createDatabase, DatabaseTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import {
  agentTurn,
  change as changeModel,
  developmentWorkspace,
  projectRelease,
  runtimeAttempt,
  verification as verificationModel,
} from "#db/schema";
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
  getRuntimeAttempt,
  listRuntimeAttempts,
  readProcessOutput,
  resolveVerificationJobHandle,
  runProcessAction,
} from "./controller-views";
import type { RuntimeHub } from "./hub";
import {
  createExponentialBackoffMap,
  preemptIdleAttemptForCapacity,
  registerRuntimeIdlePreempter,
} from "./idle";
import type { SuspendDurability } from "./substrate-exec-actor";
import { createSubstrateIsolated } from "./substrate-isolated";
import { createSubstrateVerification } from "./substrate-verification";
import {
  configuredSubstrateInstallation,
  createSubstrateWorkspaces,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
  substrateWorkspaceConfiguration,
} from "./substrate-workspaces";
import type { RuntimeAttemptView } from "./types";

type Database = ReturnType<typeof createDatabase>;

type IsolatedRuntimeKind = "staging" | "verification" | "publication" | null;

type PersonalStartRecorder = (sql: DatabaseTransaction, workspaceID: string) => Promise<void>;

export function selectRuntimeOwner<I, V, W>(
  owners: { isolated: I; verification: V; workspaces: W },
  isolatedKind: IsolatedRuntimeKind,
): I | V | W {
  switch (isolatedKind) {
    case "staging":
    case "publication":
      return owners.isolated;
    case "verification":
      return owners.verification;
    case null:
      return owners.workspaces;
  }
}

const STOP_RECONCILE_BATCH = 16;

function createStopReconciler(
  database: Database,
  recoverAttempt: (attemptID: string) => Promise<unknown>,
  now: () => number = () => Date.now(),
) {
  const backoff = createExponentialBackoffMap({ now });
  let continuingStops: Promise<boolean> | undefined;
  return function reconcileStops(): Promise<boolean> {
    if (continuingStops) return continuingStops;
    const work = (async (): Promise<boolean> => {
      const currentTime = now();
      const skipped = backoff.blockedIDs(currentTime);
      const predicates = [eq(runtimeAttempt.state, "stopping")];
      if (skipped.length) predicates.push(notInArray(runtimeAttempt.id, skipped));
      const stops = await database.db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(and(...predicates))
        .orderBy(runtimeAttempt.updatedAt, runtimeAttempt.id)
        .limit(STOP_RECONCILE_BATCH);
      if (stops.length < STOP_RECONCILE_BATCH) {
        const returned = new Set(stops.map((stop) => stop.id));
        backoff.prune((id, retryAt) => retryAt > currentTime || returned.has(id));
      }
      for (const stop of stops) {
        try {
          await recoverAttempt(stop.id);
          backoff.clear(stop.id);
        } catch (cause) {
          backoff.recordFailure(stop.id);
          reportFailure("Recorded native Stop cleanup is unavailable")(cause);
        }
      }
      return stops.length > 0;
    })();
    continuingStops = work;
    void work
      .finally(() => {
        if (continuingStops === work) continuingStops = undefined;
      })
      .catch(() => {});
    return work;
  };
}

async function authorizePersonalWorkspaceStart(
  database: Database,
  projectID: string,
  userID: string,
  selectedWorkspaceID?: string,
  access?: Pick<ReturnType<typeof createAccessController>, "requireDevelopment">,
) {
  await (access ?? createAccessController(database)).requireDevelopment(userID, projectID);
  if (!selectedWorkspaceID) return;
  const selected = await database.client.begin((sql) =>
    workspaceWriteAuthorityIn(sql, selectedWorkspaceID, userID),
  );
  if (selected.kind !== "personal" || selected.projectID !== projectID || !selected.ownerID)
    throw new CommandError("not-found", "Personal Workspace not found");
  if (selectedWorkspaceID !== personalWorkspaceIdentity(projectID, selected.ownerID).workspaceID)
    throw new CommandError(
      "conflict",
      "Personal Workspace identity differs from its retained owner",
    );
}

async function resolveChangeProject(database: Database, changeID: string) {
  const [change] = await database.db
    .select({ projectID: changeModel.projectId })
    .from(changeModel)
    .where(eq(changeModel.id, changeID));
  if (!change) throw new CommandError("not-found", "Change not found");
  return change.projectID;
}

async function resolveVerificationProject(
  database: Database,
  verificationID: string,
  userID: string,
) {
  const [verification] = await database.db
    .select({ projectID: changeModel.projectId })
    .from(verificationModel)
    .innerJoin(changeModel, eq(changeModel.id, verificationModel.changeId))
    .where(eq(verificationModel.id, verificationID));
  if (!verification) return null;
  await database.client.begin((sql) => projectAuthorityIn(sql, userID, verification.projectID));
  return verification.projectID;
}

async function resolvePublicationProject(database: Database, publicationID: string) {
  const [publication] = await database.db
    .select({ projectID: projectRelease.projectId })
    .from(projectRelease)
    .where(
      and(
        isNotNull(projectRelease.attempt),
        or(
          eq(projectRelease.id, publicationID),
          query`${projectRelease.attempt}->>'id' = ${publicationID}`,
        ),
      ),
    );
  if (!publication) throw new CommandError("not-found", "Publication not found");
  return publication.projectID;
}

async function resolvePromotionProject(database: Database, promotionID: string) {
  const [promotion] = await database.db
    .select({ projectID: changeModel.projectId })
    .from(changeModel)
    .where(
      query`EXISTS (
        SELECT 1 FROM jsonb_array_elements(${changeModel.stagingPromotions}) AS el
        WHERE el->>'id' = ${promotionID}
      )`,
    )
    .limit(1);
  if (!promotion) throw new CommandError("not-found", "Promotion not found");
  return promotion.projectID;
}

async function pauseRuntimeAttempt(
  database: Database,
  suspend: () => Promise<unknown>,
  attemptID: string,
) {
  try {
    await suspend();
  } catch (cause) {
    const detail = stripVTControlCharacters(
      cause instanceof Error ? cause.message : "Native Pause is unconfirmed",
    )
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Native errors must be persistable PostgreSQL text.
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 2_000);
    const message = detail || "Native Pause is unconfirmed";
    const marked = await database.db
      .update(runtimeAttempt)
      .set({
        failure: query`coalesce(${runtimeAttempt.failure}, ${message})`,
        updatedAt: query`now()`,
      })
      .where(and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.state, "pausing")))
      .returning({ id: runtimeAttempt.id });
    if (marked.length > 0) await notifyRuntimeAttemptById(database.db, attemptID);
    throw cause;
  }
}

async function stopRuntimeAttempt(
  database: Database,
  hub: RuntimeHub,
  deps: {
    clearReconnect: (attemptID: string) => void;
    get: (attemptID: string) => Promise<RuntimeAttemptView | null>;
    stopNative: (attemptID: string) => Promise<unknown>;
    stopCoding?: ((changeID: string) => Promise<unknown>) | undefined;
  },
  attemptID: string,
) {
  deps.clearReconnect(attemptID);
  const [coding] = await database.db
    .select({ changeID: changeModel.id })
    .from(runtimeAttempt)
    .innerJoin(
      changeModel,
      and(
        eq(changeModel.id, runtimeAttempt.changeId),
        eq(changeModel.runtimeAttemptId, runtimeAttempt.id),
      ),
    )
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        or(
          and(
            eq(changeModel.sessionRuntimeAttemptId, runtimeAttempt.id),
            or(
              eq(changeModel.sessionStopPending, true),
              notInArray(changeModel.sessionState, ["committed", "stopped"]),
            ),
          ),
          exists(
            database.db
              .select({ id: agentTurn.id })
              .from(agentTurn)
              .where(
                and(
                  eq(agentTurn.changeId, changeModel.id),
                  inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
                ),
              ),
          ),
        ),
      ),
    );
  const codingStop = coding
    ? createChangeAgentStop(database, hub, (id) => deps.get(id))
    : undefined;
  if (coding && codingStop) {
    if (deps.stopCoding) await deps.stopCoding(coding.changeID);
    else {
      await codingStop.persist(coding.changeID);
      await codingStop.confirm(coding.changeID);
    }
  }
  // Do not hold the native Workspace lock while taking Turn locks or
  // waiting for ordered engine HTTP. The adapter checks this barrier again
  // under its own lifecycle lock before snapshot or deletion.
  await requireStoppedAgentInputsIn(database.client, attemptID);
  await deps.stopNative(attemptID);
  if (coding && codingStop && !(await codingStop.confirm(coding.changeID)))
    throw new CommandError("unavailable", "Compute stopped but Coding Stop is not confirmed");
}

async function createProjectRecoveryTrigger(
  database: Database,
  recoverProject: (projectID: string) => void,
) {
  const ids = await database.db
    .selectDistinct({ projectID: runtimeAttempt.projectId })
    .from(runtimeAttempt)
    .where(
      and(
        notInArray(runtimeAttempt.state, ["stopped", "provisioning"]),
        isNull(runtimeAttempt.deletedAt),
      ),
    );
  let observing = false;
  return () => {
    if (observing) return;
    observing = true;
    for (const id of ids) recoverProject(id.projectID);
  };
}

export type RuntimeControllerOptions = {
  configuration?: SubstrateInstallationConfiguration;
  call?: SubstrateCall;
  provisionerCall?: SubstrateCall;
  stopCoding?: (changeID: string) => Promise<unknown>;
  onAttemptDeactivated?: (attemptID: string) => void | Promise<void>;
  forge: ReturnType<typeof createForgejoClient>;
  forgeConfig?: {
    apiURL: string;
    publicURL?: string;
    owner: string;
  };
  access?: Pick<ReturnType<typeof createAccessController>, "requireRuntime" | "requireDevelopment">;
};

// Kabiro owns commands, authority and persisted intent. There is exactly one
// execution backend: the admitted official Substrate Actor adapter.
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
  const forgeBinding = {
    apiURL: forgeAPIURL,
    publicURL: forgePublicURL,
    owner: forgeOwner,
  };
  const forge = options.forge;
  const access = options.access ?? createAccessController(database);
  const repository = createProjectRepositoryReader(forge, forgeOwner);
  const shutdownCoding = createCodingRuntimeShutdown(database, hub);
  const projects = new Map<
    string,
    {
      workspaces: ReturnType<typeof createSubstrateWorkspaces>;
      verification: ReturnType<typeof createSubstrateVerification>;
      isolated: ReturnType<typeof createSubstrateIsolated>;
    }
  >();

  function project(projectID: string) {
    const existing = projects.get(projectID);
    if (existing) return existing;
    const configuration = substrateWorkspaceConfiguration({ ...installation, projectID });
    const owners = {
      workspaces: createSubstrateWorkspaces(
        database,
        hub,
        connectorSecret,
        configuration,
        options.call,
        options.provisionerCall,
        repository.readWorkspaceConfiguration,
        shutdownCoding,
      ),
      verification: createSubstrateVerification(
        database,
        hub,
        connectorSecret,
        configuration,
        options.call,
        options.provisionerCall,
        shutdownCoding,
        repository.readWorkspaceConfiguration,
      ),
      isolated: createSubstrateIsolated(
        database,
        hub,
        connectorSecret,
        configuration,
        repository.readContract,
        options.call,
        options.provisionerCall,
        shutdownCoding,
        repository.readWorkspaceConfiguration,
      ),
    };
    projects.set(projectID, owners);
    return owners;
  }

  async function execution(attemptID: string) {
    const [attempt] = await database.db
      .select({
        projectID: runtimeAttempt.projectId,
        isolatedKind: runtimeAttempt.isolatedKind,
      })
      .from(runtimeAttempt)
      .where(and(eq(runtimeAttempt.id, attemptID), ne(runtimeAttempt.state, "provisioning")));
    if (!attempt) throw new CommandError("not-found", "Runtime Attempt not found");
    const owner = selectRuntimeOwner(project(attempt.projectID), attempt.isolatedKind);
    const runtime = await owner.forAttempt(attemptID);
    if (!runtime) throw new Error("Runtime Attempt requires its persisted Substrate owner binding");
    return runtime;
  }

  const observer = createStatusObserver(database, hub, execution);
  const reconcileStops = createStopReconciler(database, async (id) =>
    (await execution(id)).recover(),
  );

  const controller = {
    reconcileStops,
    async recoverAttempt(attemptID: string) {
      await (await execution(attemptID)).recover();
    },
    async authorizeConnector(request: Request) {
      const attemptID = request.headers.get("x-kabiro-runtime-attempt");
      if (!attemptID) return false;
      try {
        return await (await execution(attemptID)).authorizeConnector(request);
      } catch {
        return false;
      }
    },
    recover() {
      return createProjectRecoveryTrigger(database, (projectID) => {
        const owners = project(projectID);
        for (const owner of [owners.workspaces, owners.verification, owners.isolated])
          void owner.recover().catch(reportFailure("Native runtime observation is unavailable"));
      });
    },
    async start(
      projectID: string,
      userID: string,
      selectedWorkspaceID?: string,
      recordStart?: PersonalStartRecorder,
    ) {
      await authorizePersonalWorkspaceStart(
        database,
        projectID,
        userID,
        selectedWorkspaceID,
        access,
      );
      return this.get(
        await project(projectID).workspaces.start(
          userID,
          undefined,
          selectedWorkspaceID,
          recordStart,
        ),
      );
    },
    async startPersisted(changeID: string, userID: string, options?: { sourceOnly?: boolean }) {
      const projectID = await resolveChangeProject(database, changeID);
      return this.get(
        await project(projectID).workspaces.start(
          userID,
          changeID,
          undefined,
          undefined,
          options?.sourceOnly,
        ),
      );
    },
    async ensureStaging(projectID: string, userID: string) {
      await requireSetupReady(database.client, projectID);
      return this.get(await project(projectID).isolated.stage(userID));
    },
    async startVerification(verificationID: string, userID: string) {
      const projectID = await resolveVerificationProject(database, verificationID, userID);
      if (!projectID) return null;
      await resolveVerificationJobHandle(database, forge, forgeBinding, verificationID);
      return this.get(await project(projectID).verification.start(verificationID, userID));
    },
    async startPublication(publicationID: string, userID: string) {
      const projectID = await resolvePublicationProject(database, publicationID);
      return this.get(await project(projectID).isolated.publish(publicationID, userID));
    },
    async startStagingReplacement(promotionID: string, userID: string) {
      const projectID = await resolvePromotionProject(database, promotionID);
      return this.get(await project(projectID).isolated.stage(userID, promotionID));
    },
    async resumeForApp(attemptID: string, userID: string) {
      await access.requireRuntime(userID, attemptID, "app");
      const observed = await (await execution(attemptID)).resume(userID);
      return getRuntimeAttempt(database, async () => observed, attemptID);
    },
    async resumeForSource(attemptID: string, userID: string) {
      const observed = await (await execution(attemptID)).resume(userID, true);
      return getRuntimeAttempt(database, async () => observed, attemptID);
    },
    async pause(attemptID: string, pauseOptions?: { durability?: SuspendDurability }) {
      await options.onAttemptDeactivated?.(attemptID);
      await pauseRuntimeAttempt(
        database,
        async () => (await execution(attemptID)).suspend(pauseOptions),
        attemptID,
      );
      return this.get(attemptID);
    },
    /** Internal final compute cleanup; ordinary user halt uses pause(). */
    async stop(attemptID: string) {
      await options.onAttemptDeactivated?.(attemptID);
      await stopRuntimeAttempt(
        database,
        hub,
        {
          clearReconnect: observer.clearReconnect,
          get: (id) => this.get(id),
          stopNative: async (id) => (await execution(id)).stop(),
          stopCoding: options.stopCoding,
        },
        attemptID,
      );
      return this.get(attemptID);
    },
    get(attemptID: string) {
      return getRuntimeAttempt(database, async (id) => (await execution(id)).get(), attemptID);
    },
    list(projectID: string | undefined, userID: string) {
      return listRuntimeAttempts(database, projectID, userID);
    },
    processOutput(attemptID: string) {
      return readProcessOutput(database, hub, attemptID);
    },
    processAction(
      attemptID: string,
      process: string,
      action: "start" | "stop" | "restart",
      actionOptions?: {
        beforeSend?: (send: () => void) => Promise<void>;
        waitForReady?: boolean;
        signal?: AbortSignal;
      },
    ) {
      return runProcessAction(database, hub, attemptID, process, action, actionOptions);
    },
    closeTerminal(attemptID: string, terminalID: string) {
      return closeWorkspaceTerminal(database, hub, attemptID, terminalID);
    },
    status: observer.status,
  };
  registerRuntimeIdlePreempter(hub, (excludeAttemptID) =>
    preemptIdleAttemptForCapacity(database, controller, excludeAttemptID, { hub }),
  );
  return controller;
}

const isoTime = (value: unknown) => (value instanceof Date ? value.toISOString() : value);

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
    return runtimeAttemptSchema.parse({
      ...row,
      createdAt: isoTime(row.createdAt),
      updatedAt: isoTime(row.updatedAt),
    });
  };
  const serializeChanges = (rows: Awaited<ReturnType<typeof options.changes.list>>) =>
    changesResponseSchema.parse({
      changes: rows.map((row) => ({ ...row, deliveryApprovedAt: isoTime(row.deliveryApprovedAt) })),
    });
  const serializeAttempts = (rows: Awaited<ReturnType<typeof options.runtime.list>>) =>
    attemptsResponseSchema.parse({
      attempts: rows.map((row) => ({
        ...row,
        createdAt: isoTime(row.createdAt),
        updatedAt: isoTime(row.updatedAt),
      })),
    });
  return {
    async startPersonal(userID: string, projectID: string) {
      return serializeAttempt(await options.runtime.start(projectID, userID));
    },
    async startTicket(userID: string, changeID: string) {
      const [row] = await options.database.db
        .select({
          projectID: changeModel.projectId,
          workspaceID: developmentWorkspace.id,
        })
        .from(changeModel)
        .leftJoin(developmentWorkspace, eq(developmentWorkspace.changeId, changeModel.id))
        .where(eq(changeModel.id, changeID));
      if (!row) throw new CommandError("not-found", "Change not found");
      await options.access.requireDevelopment(userID, row.projectID);
      if (!row.workspaceID)
        throw new CommandError("conflict", "Prepare workspace source before starting compute");
      if (await hasActiveCodingTurnIn(options.database.client, changeID)) {
        throw new CommandError(
          "conflict",
          "Coding agent is working on this Ticket. Stop Coding before editing.",
        );
      }
      return serializeAttempt(await options.runtime.startPersisted(changeID, userID));
    },
    async stop(userID: string, attemptID: string) {
      await options.access.requireRuntime(userID, attemptID, "ide");
      const [workspace] = await options.database.db
        .select({ id: runtimeAttempt.workspaceId })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, attemptID));
      if (workspace?.id)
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
      const projectID = await options.access.requireChange(userID, changeID);
      await options.access.requireDevelopment(userID, projectID);
      await options.changes.cancel(changeID);
      await options.closeBrowser(changeID);
      await options.cancelDelivery(changeID);
      return changeSchema.parse(await options.changes.get(changeID));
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
      const [changeRows, attemptRows, previewRows] = await Promise.all([
        options.changes.list(projectID, userID),
        options.runtime.list(projectID, userID),
        options.previews(projectID, userID),
      ]);
      return {
        ...serializeChanges(changeRows),
        ...serializeAttempts(attemptRows),
        ...appPreviewsSchema.parse({ previews: previewRows }),
      };
    },
    async ensureStaging(userID: string, projectID: string) {
      await options.access.requireProject(userID, projectID);
      return serializeAttempt(await options.runtime.ensureStaging(projectID, userID));
    },
  };
}
