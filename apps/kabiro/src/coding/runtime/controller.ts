import { createHash } from "node:crypto";
import {
  and,
  desc,
  eq,
  exists,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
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
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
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
import { declaredAppName, parseSpecSystemContract } from "./substrate-template";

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

function createProjectRepositoryReader(forge: ForgeClient) {
  async function readFile(repositoryURL: string, revision: string, path: string) {
    try {
      const repo = forgeRepositoryFromURL(
        repositoryURL,
        () => new SystemContractError("Project repository URL is invalid"),
      );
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

async function readProcessOutput(database: Database, hub: RuntimeHub, workspaceID: string) {
  const [ws] = await database.db
    .select({ state: workspace.state })
    .from(workspace)
    .where(eq(workspace.id, workspaceID));
  if (!ws) throw new CommandError("not-found", "Runtime Attempt not found");
  if (!["starting", "ready"].includes(ws.state))
    return { processes: [{ name: "app", state: ws.state, output: "" }] };
  const processes = hub.processes(workspaceID);
  return {
    processes: processes.length
      ? processes
      : [{ name: "app", state: ws.state === "ready" ? "running" : "starting", output: "" }],
  };
}

async function requireReadyWorkspace(database: Database, workspaceID: string) {
  const [ws] = await database.db
    .select({
      ready: expression<boolean>`${workspace.state} = 'ready'`,
      development: expression<boolean>`${workspace.kind} IN ('personal', 'ticket')`,
      spec: workspace.spec,
    })
    .from(workspace)
    .where(eq(workspace.id, workspaceID));
  if (!ws?.ready || !ws.development) throw new Error("Development Workspace is not ready");
  return ws;
}

async function runProcessAction(
  database: Database,
  hub: RuntimeHub,
  workspaceID: string,
  process: string,
  action: "start" | "stop" | "restart",
  options?: { waitForReady?: boolean; signal?: AbortSignal },
) {
  const ws = await requireReadyWorkspace(database, workspaceID);
  if (!hub.hasAppChannel(workspaceID, process))
    throw new Error("Declared App process does not exist");
  let healthPath: string | undefined;
  if (options?.waitForReady && action !== "stop") {
    const contract = parseSpecSystemContract(ws.spec?.systemContract);
    healthPath = contract?.apps.find(
      (i) => declaredAppName(i.id, contract.primaryApp) === process,
    )?.healthPath;
    if (!healthPath) throw new Error("Declared App readiness is unavailable");
  }
  options?.signal?.throwIfAborted();
  await hub.parentOperation(
    workspaceID,
    { operationId: crypto.randomUUID(), action: `process-${action}`, process },
    20_000,
  );
  if (healthPath) {
    const path = healthPath;
    const deadline = performance.now() + nativeLifecycleWindowMS;
    const ready = await waitForRuntimeCondition({
      workspaceID,
      timeoutMS: nativeLifecycleWindowMS,
      signal: options?.signal,
      initialDelayMS: 25,
      maxDelayMS: 250,
      nextDelayMS: (d) => Math.min(250, d * 2),
      now: () => performance.now(),
      check: async () => {
        options?.signal?.throwIfAborted();
        if (!hub.hasAppChannel(workspaceID, process) || !hub.connected(workspaceID))
          throw new CommandError("unavailable", "App readiness lost its Runtime Attempt");
        if (
          hub
            .processes(workspaceID)
            .some((i) => i.name === process && ["failed", "stopped"].includes(i.state))
        )
          throw new CommandError("unavailable", "Declared App stopped before readiness");
        const remaining = deadline - performance.now();
        if (remaining <= 0) return "stop";
        const timeout = AbortSignal.timeout(Math.min(2_000, Math.ceil(remaining)));
        const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
        try {
          const response = await hub.request(
            workspaceID,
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
  return readProcessOutput(database, hub, workspaceID);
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
  const repository = createProjectRepositoryReader(options.forge);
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

  async function loadWorkspace(
    workspaceID: string,
    observe: () => Promise<{ state: string } | null> = () => lifecycle.get(workspaceID),
  ): Promise<RuntimeAttempt | null> {
    const observation = await observe();
    if (!observation) return null;
    const [row] = await database.db
      .select(INVENTORY_COLUMNS)
      .from(workspace)
      .leftJoin(project, eq(project.id, workspace.projectId))
      .where(eq(workspace.id, workspaceID));
    return row ? normalizeAttempt({ ...row, native: observation }) : null;
  }

  const startInProject = async (
    rows: Promise<{ projectID: string }[]>,
    label: string,
    run: (projectID: string) => Promise<string>,
  ) => {
    const projectID = (await rows)[0]?.projectID;
    if (!projectID) throw new CommandError("not-found", `${label} not found`);
    return loadWorkspace(await run(projectID));
  };

  const resumeAuthorized = async (workspaceID: string, authorize: () => Promise<unknown>) => {
    await authorize();
    const observed = await lifecycle.resume(workspaceID);
    return loadWorkspace(workspaceID, async () => observed);
  };

  return {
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
        await loadWorkspace(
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
      return requireAttempt(await loadWorkspace(await provisioner.startStaging(projectID, userID)));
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
      return loadWorkspace(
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
    resumeForApp: (workspaceID: string, userID: string) =>
      resumeAuthorized(workspaceID, () =>
        requireRuntimeIn(database.db, userID, workspaceID, "app"),
      ),
    resumeForSource: (workspaceID: string, userID: string) =>
      resumeAuthorized(workspaceID, () =>
        database.db.transaction(async (tx) => {
          const [row] = await tx
            .select({ id: workspace.id })
            .from(workspace)
            .leftJoin(
              ticketTable,
              and(eq(ticketTable.id, workspace.ticketId), isNull(ticketTable.trashedAt)),
            )
            .where(
              and(
                eq(workspace.id, workspaceID),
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
        }),
      ),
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
      await workspaceWriteAuthorityIn(database.db, workspaceID, userID);
      return this.pause(workspaceID);
    },
    async pause(workspaceID: string) {
      const observed = await lifecycle.suspend(workspaceID);
      return loadWorkspace(workspaceID, async () => observed);
    },
    pauseUnlocked: (workspaceID: string) => lifecycle.suspendUnlocked(workspaceID),
    async stop(workspaceID: string) {
      const [ws] = await database.db
        .select({ ticketID: workspace.ticketId })
        .from(workspace)
        .where(eq(workspace.id, workspaceID));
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
      await lifecycle.stop(workspaceID);
      if (codingTicketID && codingStop) await codingStop.confirm(codingTicketID);
      return loadWorkspace(workspaceID, async () => ({
        engine: "substrate" as const,
        state: "deleted",
      }));
    },
    get: (id: string) => loadWorkspace(id),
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
    processOutput: (workspaceID: string) => readProcessOutput(database, hub, workspaceID),
    processAction: (
      workspaceID: string,
      process: string,
      action: "start" | "stop" | "restart",
      actionOptions?: { waitForReady?: boolean; signal?: AbortSignal },
    ) => runProcessAction(database, hub, workspaceID, process, action, actionOptions),
    async closeTerminal(workspaceID: string, terminalID: string) {
      await requireReadyWorkspace(database, workspaceID);
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(terminalID)) throw new Error("Terminal session is invalid");
      await hub.parentOperation(
        workspaceID,
        { operationId: crypto.randomUUID(), action: "terminal-close", terminalId: terminalID },
        20_000,
      );
      return { closed: true };
    },
    async status(workspaceID: string, phase: string, error?: string) {
      if (phase === "source-ready") return lifecycle.recoverWorkspace(workspaceID);
      const state = PHASE_STATE[phase];
      if (!state || (state === "ready" && !hub.ready(workspaceID))) return;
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
        .where(and(eq(workspace.id, workspaceID), inArray(workspace.state, ["starting", "ready"])))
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
      await notifyRuntimeAttemptById(database.db, workspaceID);
    },
  };
}
