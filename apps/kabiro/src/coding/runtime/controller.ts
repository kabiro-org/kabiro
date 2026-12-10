import { stripVTControlCharacters } from "node:util";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql as query,
} from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change as changeModel,
  operation as operationTable,
  projectRelease,
  runtimeAttempt,
  stagingPromotion,
  verification as verificationModel,
} from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import type { createForgejoClient } from "#forge/forge";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import {
  createChangeAgentStop,
  createCodingRuntimeShutdown,
  type PendingWriterHandoff,
  requirePendingWriterHandoffIn,
  requireStoppedAgentInputsIn,
} from "../../agents/agent/api";
import { createAccessController } from "../../platform/access/api";
import { projectAuthorityIn } from "../../platform/access/authority";
import { workspaceWriteAuthorityIn } from "../../platform/access/change-writer";
import { reportFailure } from "../../platform/server/failure-log";
import { requireSetupReady } from "../../platform/setup/execution-gate";
import { CommandError } from "../../shared/command-error";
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
const STOP_BACKOFF_BASE_MS = 30_000;
const STOP_BACKOFF_MAX_MS = 10 * 60_000;

type StopBackoffEntry = { failures: number; nextAttemptAt: number };

function collectSkippedStopIDs(
  backoff: Map<string, StopBackoffEntry>,
  currentTime: number,
): string[] {
  const skipped: string[] = [];
  for (const [id, entry] of backoff) {
    if (entry.nextAttemptAt > currentTime) skipped.push(id);
  }
  return skipped;
}

function pruneResolvedBackoffEntries(
  backoff: Map<string, StopBackoffEntry>,
  returned: Set<string>,
  currentTime: number,
) {
  for (const [id, entry] of backoff) {
    if (entry.nextAttemptAt <= currentTime && !returned.has(id)) backoff.delete(id);
  }
}

async function runStopRecovery(
  stopID: string,
  backoff: Map<string, StopBackoffEntry>,
  recoverAttempt: (attemptID: string) => Promise<unknown>,
  now: () => number,
) {
  try {
    await recoverAttempt(stopID);
    backoff.delete(stopID);
  } catch (cause) {
    const failures = (backoff.get(stopID)?.failures ?? 0) + 1;
    const delay = Math.min(STOP_BACKOFF_MAX_MS, STOP_BACKOFF_BASE_MS * 2 ** (failures - 1));
    backoff.set(stopID, { failures, nextAttemptAt: now() + delay });
    reportFailure("Recorded native Stop cleanup is unavailable")(cause);
  }
}

function createStopReconciler(
  database: Database,
  recoverAttempt: (attemptID: string) => Promise<unknown>,
  now: () => number = () => Date.now(),
) {
  const backoff = new Map<string, StopBackoffEntry>();
  let continuingStops: Promise<void> | undefined;
  return function reconcileStops() {
    if (continuingStops) return continuingStops;
    const work = (async () => {
      const currentTime = now();
      const skipped = collectSkippedStopIDs(backoff, currentTime);
      const predicates = [
        isNotNull(runtimeAttempt.stopIntendedAt),
        eq(runtimeAttempt.state, "stopping"),
      ];
      if (skipped.length) predicates.push(notInArray(runtimeAttempt.id, skipped));
      const stops = await database.db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(and(...predicates))
        .orderBy(runtimeAttempt.updatedAt, runtimeAttempt.id)
        .limit(STOP_RECONCILE_BATCH);
      if (stops.length < STOP_RECONCILE_BATCH) {
        pruneResolvedBackoffEntries(backoff, new Set(stops.map((stop) => stop.id)), currentTime);
      }
      for (const stop of stops) {
        await runStopRecovery(stop.id, backoff, recoverAttempt, now);
      }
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
    .from(operationTable)
    .innerJoin(
      projectRelease,
      eq(query<string>`${projectRelease.id}::text`, operationTable.scopeId),
    )
    .where(
      and(
        eq(operationTable.id, publicationID),
        eq(operationTable.kind, "releases.attempt"),
        eq(operationTable.scopeType, "project_release"),
      ),
    );
  if (!publication) throw new CommandError("not-found", "Publication not found");
  return publication.projectID;
}

async function resolvePromotionProject(database: Database, promotionID: string) {
  const [promotion] = await database.db
    .select({ projectID: stagingPromotion.projectId })
    .from(stagingPromotion)
    .where(eq(stagingPromotion.id, promotionID));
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
    await database.db
      .update(runtimeAttempt)
      .set({
        failure: query`coalesce(${runtimeAttempt.failure}, ${message})`,
        updatedAt: query`now()`,
      })
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          eq(runtimeAttempt.state, "pausing"),
          isNull(runtimeAttempt.stopIntendedAt),
        ),
      );
    throw cause;
  }
}

async function stopRuntimeAttempt(
  database: Database,
  hub: RuntimeHub,
  deps: {
    clearReconnect: (attemptID: string) => void;
    get: (attemptID: string) => Promise<RuntimeAttemptView | null>;
    stopNative: (attemptID: string, handoff?: PendingWriterHandoff) => Promise<unknown>;
    stopCoding?:
      | ((changeID: string, handoff?: PendingWriterHandoff) => Promise<unknown>)
      | undefined;
  },
  attemptID: string,
  handoff?: PendingWriterHandoff,
) {
  deps.clearReconnect(attemptID);
  if (handoff) await requirePendingWriterHandoffIn(database.client, attemptID, handoff);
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
                  // The validated handoff is unbound, not input of the original Actor.
                  query`${agentTurn.id} IS DISTINCT FROM ${handoff?.turnID ?? null}::uuid`,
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
    if (deps.stopCoding) await deps.stopCoding(coding.changeID, handoff);
    else {
      await codingStop.persist(coding.changeID, handoff);
      await codingStop.confirm(coding.changeID);
    }
  }
  // Do not hold the native Workspace lock while taking Turn locks or
  // waiting for ordered engine HTTP. The adapter checks this barrier again
  // under its own lifecycle lock before snapshot or deletion.
  await requireStoppedAgentInputsIn(database.client, attemptID, handoff);
  await deps.stopNative(attemptID, handoff);
  if (coding && codingStop && !(await codingStop.confirm(coding.changeID)))
    throw new CommandError("unavailable", "Compute stopped but Coding Stop is not confirmed");
}

async function createProjectRecoveryTrigger(
  database: Database,
  recoverProject: (projectID: string) => void,
) {
  const ids = await database.db
    .selectDistinct({ projectID: runtimeAttempt.projectId })
    .from(runtimeAttempt);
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
  stopCoding?: (changeID: string, handoff?: PendingWriterHandoff) => Promise<unknown>;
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
      .where(eq(runtimeAttempt.id, attemptID));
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

  return {
    reconcileStops,
    async recoverAttempt(attemptID: string) {
      await (await execution(attemptID)).recover();
    },
    async supportsInitialSourceRole(attemptID: string, sql: DatabaseTransaction) {
      const [attempt] = await drizzleTransaction(sql)
        .select({ projectID: runtimeAttempt.projectId })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, attemptID));
      if (!attempt) return false;
      const owner = await project(attempt.projectID).workspaces.forAttempt(attemptID, sql);
      return owner ? owner.supportsInitialSourceRole(sql) : false;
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
      await (await execution(attemptID)).resume(userID);
      return this.get(attemptID);
    },
    async resumeForSource(attemptID: string, userID: string) {
      await (await execution(attemptID)).resume(userID, true);
      return this.get(attemptID);
    },
    async pause(attemptID: string) {
      await options.onAttemptDeactivated?.(attemptID);
      await pauseRuntimeAttempt(
        database,
        async () => (await execution(attemptID)).suspend(),
        attemptID,
      );
      return this.get(attemptID);
    },
    /** Internal final compute cleanup and writer fencing; ordinary user halt uses pause(). */
    async stop(attemptID: string, handoff?: PendingWriterHandoff) {
      await options.onAttemptDeactivated?.(attemptID);
      await stopRuntimeAttempt(
        database,
        hub,
        {
          clearReconnect: observer.clearReconnect,
          get: (id) => this.get(id),
          stopNative: async (id, pending) => (await execution(id)).stop(pending),
          stopCoding: options.stopCoding,
        },
        attemptID,
        handoff,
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
}
