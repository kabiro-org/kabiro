import { createHash } from "node:crypto";
import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql as expression,
} from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById, notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import {
  authUser,
  project,
  projectMembership,
  projectRelease,
  ticket as ticketTable,
  verification,
  workspace,
} from "#db/schema";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { parseSystemContract, SystemContractError } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { activeRuns } from "../../agents/active-runs";
import { createChangeAgentStop, createCodingRuntimeShutdown } from "../../agents/agent/api";
import {
  projectAuthorityIn,
  projectDevelopmentAuthorityIn,
  requireRuntimeIn,
  requireSetupReady,
} from "../../platform/access/authority";
import {
  resolveAuthorizedWorkspaceIn,
  workspaceAuthorityIn,
  workspaceWriteAuthorityIn,
} from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttempt } from "./contracts";
import { waitForRuntimeCondition } from "./demand";
import type { RuntimeHub } from "./hub";
import { createSubstrateLifecycle } from "./substrate";
import {
  configuredSubstrateInstallation,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
} from "./substrate-config";
import type { SubstrateControl } from "./substrate-control";
import { createSubstrateProvisioner } from "./substrate-provision";
import { declaredAppName } from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
type ForgeClient = ReturnType<typeof createForgejoClient>;
const PHASE_STATE: Record<string, "ready" | "failed"> = {
  ready: "ready",
  failed: "failed",
  stopped: "failed",
};

const INVENTORY_COLUMNS = {
  id: workspace.id,
  projectId: workspace.projectId,
  changeId: workspace.ticketId,
  workspaceId: workspace.id,
  workspaceKind: expression<
    "personal" | "ticket" | null
  >`CASE WHEN ${workspace.kind} IN ('personal', 'ticket') THEN ${workspace.kind} ELSE NULL END`,
  ownerUserId: workspace.ownerUserId,
  revision: workspace.revision,
  runtimeKind: workspace.kind,
  currentStaging: expression<boolean>`COALESCE(${project.stagingWorkspaceId} = ${workspace.id}, false)`,
  state: workspace.state,
  failure: workspace.failure,
  createdAt: workspace.createdAt,
  updatedAt: workspace.updatedAt,
  readyAt: workspace.readyAt,
};

function createProjectRepositoryReader(forge: ForgeClient, forgeOwner: string) {
  async function readFile(repositoryURL: string, revision: string, path: string) {
    try {
      const repo = forgeRepositoryFromURL(
        repositoryURL,
        () => new SystemContractError("Project repository URL is invalid"),
      );
      if (repo.owner !== forgeOwner) throw new Error("Project Forge owner is not allowed");
      return await forge.getOptionalFile(repo, path, revision);
    } catch (cause) {
      throw new SystemContractError(
        `Cannot read ${path} at ${revision.slice(0, 12)}: ${cause instanceof Error ? cause.message : "unknown error"}`,
      );
    }
  }
  const readContractOpt = async (url: string, rev: string) => {
    const content = await readFile(url, rev, ".kabiro/system.json");
    return content === null ? null : parseSystemContract(content);
  };
  return {
    async readWorkspaceConfiguration(repositoryURL: string, revision: string, path: string) {
      const [systemContract, content] = await Promise.all([
        readContractOpt(repositoryURL, revision),
        readFile(repositoryURL, revision, path),
      ]);
      return {
        systemContract,
        actorTemplate:
          content === null
            ? null
            : { path, content, sha256: createHash("sha256").update(content).digest("hex") },
      };
    },
    async readContract(repositoryURL: string, revision: string) {
      const contract = await readContractOpt(repositoryURL, revision);
      if (!contract) throw new SystemContractError(".kabiro/system.json is required for Staging");
      return contract;
    },
  };
}

async function resolveVerificationJobHandle(
  database: Database,
  forge: ForgeClient,
  verificationID: string,
) {
  const [row] = await database.db
    .select({
      handle: verification.runnerJobHandle,
      runID: verification.actionRunId,
      commit: verification.commitSha,
      repository: project.repositoryUrl,
    })
    .from(verification)
    .innerJoin(ticketTable, eq(ticketTable.id, verification.ticketId))
    .innerJoin(project, eq(project.id, ticketTable.projectId))
    .where(eq(verification.id, verificationID));
  if (!row || row.handle || !row.runID) return row?.handle ?? undefined;
  const handle = await forge.verificationJobHandle(
    forgeRepositoryFromURL(row.repository),
    row.runID,
  );
  const [saved] = await database.db
    .update(verification)
    .set({ runnerJobHandle: expression`COALESCE(${verification.runnerJobHandle}, ${handle})` })
    .where(
      and(
        eq(verification.id, verificationID),
        eq(verification.actionRunId, row.runID),
        eq(verification.commitSha, row.commit),
        inArray(verification.state, ["pending", "runner-starting", "running"]),
      ),
    )
    .returning({ handle: verification.runnerJobHandle });
  if (!saved || saved.handle !== handle)
    throw new Error("Verification job authority changed before execution");
  return saved.handle;
}

function createStatusObserver(
  database: Database,
  hub: RuntimeHub,
  recoverAttempt: (attemptID: string) => Promise<void>,
) {
  return async function status(attemptID: string, phase: string, error?: string) {
    if (phase === "source-ready") return recoverAttempt(attemptID);
    const state = PHASE_STATE[phase];
    if (!state || (state === "ready" && !hub.ready(attemptID))) return;
    const [changed] = await database.db
      .update(workspace)
      .set(
        state === "ready"
          ? {
              state: "ready",
              readyAt: expression`COALESCE(${workspace.readyAt}, now())`,
              failure: null,
              updatedAt: expression`now()`,
            }
          : {
              state: "failed",
              failure: error ?? `Connector ${phase}`,
              updatedAt: expression`now()`,
            },
      )
      .where(and(eq(workspace.id, attemptID), inArray(workspace.state, ["starting", "ready"])))
      .returning({
        id: workspace.id,
        kind: workspace.kind,
        projectId: workspace.projectId,
        ticketId: workspace.ticketId,
      });
    if (!changed) return;
    if (changed.kind === "verification" && changed.ticketId)
      return void (await notifyChangeById(database.db, changed.ticketId));
    if (changed.kind === "publication")
      return void (await notifyInvalidation(database.db, [
        { projectId: changed.projectId, scope: "system" },
        { projectId: changed.projectId, scope: "releases" },
      ]));
    await notifyRuntimeAttemptById(database.db, attemptID);
  };
}

const normalizeAttempt = (row: Record<string, unknown>): RuntimeAttempt =>
  Object.fromEntries(
    Object.entries(row)
      .filter(([, v]) => v != null)
      .map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]),
  ) as RuntimeAttempt;

const requireAttempt = (row: RuntimeAttempt | null): RuntimeAttempt => {
  if (!row)
    throw new CommandError(
      "unavailable",
      "Runtime response is unconfirmed. Observe this same runtime before retrying.",
    );
  return row;
};

async function getRuntimeAttempt<Native extends { state: string }>(
  database: Database,
  observeNative: (attemptID: string) => Promise<Native | null>,
  attemptID: string,
): Promise<RuntimeAttempt | null> {
  const observation = await observeNative(attemptID);
  if (!observation) return null;
  const [attempt] = await database.db
    .select(INVENTORY_COLUMNS)
    .from(workspace)
    .leftJoin(project, eq(project.id, workspace.projectId))
    .where(eq(workspace.id, attemptID));
  return attempt ? normalizeAttempt({ ...attempt, native: observation }) : null;
}

async function readProcessOutput(database: Database, hub: RuntimeHub, attemptID: string) {
  const [ws] = await database.db
    .select({ state: workspace.state })
    .from(workspace)
    .where(eq(workspace.id, attemptID));
  const state = ws?.state ?? null;
  if (!state) throw new CommandError("not-found", "Runtime Attempt not found");
  if (!["starting", "ready"].includes(state))
    return { processes: [{ name: "app", state, output: "" }] };
  const processes = hub.processes(attemptID);
  return {
    processes: processes.length
      ? processes
      : [{ name: "app", state: state === "ready" ? "running" : "starting", output: "" }],
  };
}

async function requireReadyWorkspaceAttempt(database: Database, attemptID: string) {
  const [ws] = await database.db
    .select({
      ready: expression<boolean>`${workspace.state} = 'ready'`,
      development: expression<boolean>`${workspace.kind} IN ('personal', 'ticket')`,
      contract: expression<unknown>`${workspace.spec}->'systemContract'`,
    })
    .from(workspace)
    .where(eq(workspace.id, attemptID));
  if (!ws?.ready || !ws.development) throw new Error("Development Workspace is not ready");
  return ws;
}

async function runProcessAction(
  database: Database,
  hub: RuntimeHub,
  attemptID: string,
  process: string,
  action: "start" | "stop" | "restart",
  options?: { waitForReady?: boolean; signal?: AbortSignal },
) {
  const attempt = await requireReadyWorkspaceAttempt(database, attemptID);
  if (!hub.hasAppChannel(attemptID, process))
    throw new Error("Declared App process does not exist");
  let healthPath: string | undefined;
  if (options?.waitForReady && action !== "stop") {
    const contract = parseSystemContract(JSON.stringify(attempt.contract));
    healthPath = contract.apps.find(
      (i) => declaredAppName(i.id, contract.primaryApp) === process,
    )?.healthPath;
    if (!healthPath) throw new Error("Declared App readiness is unavailable");
  }
  options?.signal?.throwIfAborted();
  await hub.parentOperation(
    attemptID,
    {
      operationId: crypto.randomUUID(),
      action: `process-${action}`,
      process,
    },
    20_000,
  );
  if (healthPath) {
    const path = healthPath;
    const deadline = performance.now() + nativeLifecycleWindowMS;
    const ready = await waitForRuntimeCondition({
      attemptID,
      timeoutMS: nativeLifecycleWindowMS,
      signal: options?.signal,
      initialDelayMS: 25,
      maxDelayMS: 250,
      nextDelayMS: (d) => Math.min(250, d * 2),
      now: () => performance.now(),
      check: async () => {
        options?.signal?.throwIfAborted();
        if (!hub.hasAppChannel(attemptID, process) || !hub.connected(attemptID))
          throw new CommandError("unavailable", "App readiness lost its Runtime Attempt");
        if (
          hub
            .processes(attemptID)
            .some((i) => i.name === process && ["failed", "stopped"].includes(i.state))
        )
          throw new CommandError("unavailable", "Declared App stopped before readiness");
        const remaining = deadline - performance.now();
        if (remaining <= 0) return "stop";
        const timeout = AbortSignal.timeout(Math.min(2_000, Math.ceil(remaining)));
        const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
        try {
          const response = await hub.request(
            attemptID,
            process,
            new Request(`http://kabiro-runtime.internal${path}`, { signal }),
            path,
          );
          await response.body?.cancel();
          return response.status >= 200 && response.status < 400 ? "done" : "wait";
        } catch (cause) {
          options?.signal?.throwIfAborted();
          if (cause instanceof CommandError) throw cause;
          return "wait";
        }
      },
    });
    if (!ready) throw new CommandError("unavailable", "Declared App did not become ready");
  }
  return readProcessOutput(database, hub, attemptID);
}

export function createRuntimeController(
  database: Database,
  hub: RuntimeHub,
  connectorSecret: string,
  options: {
    configuration?: SubstrateInstallationConfiguration;
    call?: SubstrateControl;
    provisionerCall?: SubstrateControl;
    stopCoding?: (changeID: string) => Promise<unknown>;
    forge: ForgeClient;
    forgeConfig?: { apiURL: string; publicURL?: string; owner: string };
  },
) {
  const selected = options.configuration ?? configuredSubstrateInstallation();
  if (!selected) throw new Error("Kabiro requires its Substrate installation configuration");
  const installation = options.configuration
    ? substrateInstallationConfiguration(selected)
    : selected;
  const forgeOwner = options.forgeConfig?.owner ?? process.env["KABIRO_FORGEJO_OWNER"];
  if (!forgeOwner) throw new Error("Forgejo configuration is required");
  const repository = createProjectRepositoryReader(options.forge, forgeOwner);
  const lifecycle = createSubstrateLifecycle({
    database,
    hub,
    secret: connectorSecret,
    installation,
    editor: options.call,
    owner: options.provisionerCall,
    shutdownCoding: createCodingRuntimeShutdown(database, hub),
  });
  const provisioner = createSubstrateProvisioner({
    database,
    secret: connectorSecret,
    installation,
    lifecycle,
    readConfiguration: repository.readWorkspaceConfiguration,
    readContract: repository.readContract,
  });
  const recordedAttempt = (id: string) => getRuntimeAttempt(database, (a) => lifecycle.get(a), id);
  const startInProject = async (
    rows: Promise<{ projectID: string }[]>,
    label: string,
    run: (projectID: string) => Promise<string>,
  ) => {
    const projectID = (await rows)[0]?.projectID;
    if (!projectID) throw new CommandError("not-found", `${label} not found`);
    return recordedAttempt(await run(projectID));
  };

  return {
    recoverAttempt: (id: string) => lifecycle.recoverAttempt(id),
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
    start: async (
      projectID: string,
      userID: string,
      selectedWorkspaceID?: string,
      recordStart?: (tx: DbExecutor, workspaceID: string) => Promise<void>,
    ) =>
      requireAttempt(
        await recordedAttempt(
          await provisioner.startWorkspace({ projectID, userID, selectedWorkspaceID, recordStart }),
        ),
      ),
    startPersisted: (ticketID: string, userID: string, startOptions?: { sourceOnly?: boolean }) =>
      startInProject(
        database.db
          .select({ projectID: ticketTable.projectId })
          .from(ticketTable)
          .where(eq(ticketTable.id, ticketID)),
        "Ticket",
        (projectID) =>
          provisioner.startWorkspace({
            projectID,
            userID,
            ticketID,
            sourceOnly: startOptions?.sourceOnly,
          }),
      ),
    async ensureStaging(projectID: string, userID: string) {
      await requireSetupReady(database.db, projectID);
      return requireAttempt(
        await recordedAttempt(await provisioner.startStaging(projectID, userID)),
      );
    },
    async startVerification(verificationID: string, userID: string) {
      const [row] = await database.db
        .select({ projectID: ticketTable.projectId })
        .from(verification)
        .innerJoin(ticketTable, eq(ticketTable.id, verification.ticketId))
        .where(eq(verification.id, verificationID));
      if (!row) return null;
      await database.db.transaction((tx) => projectAuthorityIn(tx, userID, row.projectID));
      await resolveVerificationJobHandle(database, options.forge, verificationID);
      return recordedAttempt(
        await provisioner.startVerification(row.projectID, verificationID, userID),
      );
    },
    startPublication: (publicationID: string, userID: string) =>
      startInProject(
        database.db
          .select({ projectID: projectRelease.projectId })
          .from(projectRelease)
          .where(eq(projectRelease.id, publicationID)),
        "Publication",
        (projectID) => provisioner.startPublication(projectID, publicationID, userID),
      ),
    async resumeForApp(attemptID: string, userID: string) {
      await requireRuntimeIn(database.db, userID, attemptID, "app");
      const observed = await lifecycle.resume(attemptID);
      return getRuntimeAttempt(database, async () => observed, attemptID);
    },
    async resumeForSource(attemptID: string, userID: string) {
      await database.db.transaction(async (tx) => {
        const [row] = await tx
          .select({ id: workspace.id })
          .from(workspace)
          .leftJoin(
            ticketTable,
            and(eq(ticketTable.id, workspace.ticketId), isNull(ticketTable.trashedAt)),
          )
          .where(
            and(
              eq(workspace.id, attemptID),
              isNotNull(workspace.readyAt),
              isNotNull(workspace.actorUid),
              inArray(workspace.state, ["paused", "starting", "ready"]),
              or(
                eq(workspace.kind, "personal"),
                and(eq(workspace.kind, "ticket"), isNotNull(ticketTable.id)),
              ),
            ),
          );
        if (!row)
          throw new CommandError("conflict", "Current retained Actor Source grant required");
        await workspaceAuthorityIn(tx, row.id, userID);
      });
      const observed = await lifecycle.resume(attemptID);
      return getRuntimeAttempt(database, async () => observed, attemptID);
    },
    async startTicket(userID: string, ticketID: string) {
      const [row] = await database.db
        .select({ projectID: ticketTable.projectId, workspaceID: workspace.id })
        .from(ticketTable)
        .leftJoin(
          workspace,
          and(eq(workspace.ticketId, ticketTable.id), eq(workspace.kind, "ticket")),
        )
        .where(eq(ticketTable.id, ticketID));
      if (!row) throw new CommandError("not-found", "Ticket not found");
      if (!row.workspaceID || activeRuns.byTicket(ticketID)) {
        await projectDevelopmentAuthorityIn(database.db, userID, row.projectID);
        throw new CommandError(
          "conflict",
          row.workspaceID
            ? "Coding agent is working on this Ticket. Stop Coding before editing."
            : "Prepare workspace source before starting compute",
        );
      }
      return requireAttempt(await this.startPersisted(ticketID, userID));
    },
    async startWorkspace(userID: string, input: { workspaceID?: string; projectID?: string }) {
      if (input.workspaceID) {
        const access = await workspaceWriteAuthorityIn(database.db, input.workspaceID, userID);
        return access.changeID
          ? this.startPersisted(access.changeID, userID)
          : this.start(access.projectID, userID, input.workspaceID);
      }
      const projectID = input.projectID ?? "";
      await projectDevelopmentAuthorityIn(database.db, userID, projectID);
      return this.start(projectID, userID);
    },
    async pauseWorkspace(userID: string, workspaceID: string) {
      const target = await resolveAuthorizedWorkspaceIn(
        database.db,
        { workspaceID, userID },
        { write: true, attempt: "active-change" },
      );
      if (!target.attemptID)
        throw new CommandError("not-found", "No execution exists for this Workspace");
      return this.pause(target.attemptID);
    },
    async pause(attemptID: string) {
      const observed = await lifecycle.suspend(attemptID);
      return getRuntimeAttempt(database, async () => observed, attemptID);
    },
    pauseUnlocked: (attemptID: string) => lifecycle.suspendUnlocked(attemptID),
    async stop(attemptID: string) {
      const [ws] = await database.db
        .select({ ticketID: workspace.ticketId })
        .from(workspace)
        .where(eq(workspace.id, attemptID));
      const codingTicketID =
        ws?.ticketID && activeRuns.byTicket(ws.ticketID) ? ws.ticketID : undefined;
      const codingStop = codingTicketID ? createChangeAgentStop(database, hub) : undefined;
      if (codingTicketID && codingStop) {
        if (options.stopCoding) await options.stopCoding(codingTicketID);
        else {
          await codingStop.persist(codingTicketID);
          await codingStop.confirm(codingTicketID);
        }
      }
      await lifecycle.stop(attemptID);
      if (codingTicketID && codingStop) await codingStop.confirm(codingTicketID);
      return getRuntimeAttempt(
        database,
        async () => ({ engine: "substrate" as const, state: "deleted" }),
        attemptID,
      );
    },
    get: recordedAttempt,
    async list(projectID: string | undefined, userID: string): Promise<RuntimeAttempt[]> {
      return (
        await database.db
          .select(INVENTORY_COLUMNS)
          .from(workspace)
          .leftJoin(project, eq(project.id, workspace.projectId))
          .where(
            and(
              inArray(workspace.kind, ["personal", "ticket", "staging"]),
              projectID === undefined ? undefined : eq(workspace.projectId, projectID),
              or(
                expression`${workspace.kind} IS DISTINCT FROM 'personal'`,
                eq(workspace.ownerUserId, userID),
              ),
              or(
                exists(
                  database.db
                    .select({ one: expression`1` })
                    .from(authUser)
                    .where(and(eq(authUser.id, userID), isNotNull(authUser.administratorSince))),
                ),
                exists(
                  database.db
                    .select({ one: expression`1` })
                    .from(projectMembership)
                    .where(
                      and(
                        eq(projectMembership.projectId, workspace.projectId),
                        eq(projectMembership.userId, userID),
                      ),
                    ),
                ),
              ),
              projectID === undefined
                ? undefined
                : or(
                    notInArray(workspace.state, ["stopped", "failed"]),
                    eq(project.stagingWorkspaceId, workspace.id),
                    inArray(workspace.kind, ["personal", "ticket"]),
                  ),
            ),
          )
          .orderBy(desc(workspace.createdAt))
      ).map(normalizeAttempt);
    },
    processOutput: (attemptID: string) => readProcessOutput(database, hub, attemptID),
    processAction: (
      attemptID: string,
      process: string,
      action: "start" | "stop" | "restart",
      actionOptions?: { waitForReady?: boolean; signal?: AbortSignal },
    ) => runProcessAction(database, hub, attemptID, process, action, actionOptions),
    async closeTerminal(attemptID: string, terminalID: string) {
      await requireReadyWorkspaceAttempt(database, attemptID);
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(terminalID)) throw new Error("Terminal session is invalid");
      await hub.parentOperation(
        attemptID,
        {
          operationId: crypto.randomUUID(),
          action: "terminal-close",
          terminalId: terminalID,
        },
        20_000,
      );
      return { closed: true };
    },
    status: createStatusObserver(database, hub, (id) => lifecycle.recoverAttempt(id)),
  };
}
