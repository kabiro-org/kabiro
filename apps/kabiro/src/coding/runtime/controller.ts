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
import { projectDevelopmentAuthorityIn, requireRuntimeIn } from "../../platform/access/authority";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { RuntimeAttempt } from "./contracts";
import { waitForRuntimeCondition } from "./demand";
import type { RuntimeHub } from "./hub";
import {
  configuredSubstrateInstallation,
  createSubstrateRuntime,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
} from "./substrate";
import type { SubstrateControl } from "./substrate-control";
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
      return { systemContract, actorTemplate: content === null ? null : { path, content } };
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
  const runtime = createSubstrateRuntime({
    database,
    hub,
    secret: connectorSecret,
    installation,
    editor: options.call,
    owner: options.provisionerCall,
    shutdownCoding: createCodingRuntimeShutdown(database, hub),
    readConfiguration: repository.readWorkspaceConfiguration,
    readContract: repository.readContract,
  });

  const resumeAuthorized = async (workspaceID: string, authorize: () => Promise<unknown>) => {
    await authorize();
    return runtime.resume(workspaceID);
  };

  const start = (
    projectID: string,
    userID: string,
    selectedWorkspaceID?: string,
    recordStart?: (tx: DbExecutor, workspaceID: string) => Promise<void>,
  ) => runtime.startWorkspace({ projectID, userID, selectedWorkspaceID, recordStart });

  const startPersisted = async (
    ticketID: string,
    userID: string,
    startOptions?: { sourceOnly?: boolean },
  ) => {
    const [row] = await database.db
      .select({ projectID: ticketTable.projectId })
      .from(ticketTable)
      .where(eq(ticketTable.id, ticketID));
    if (!row) throw new CommandError("not-found", "Ticket not found");
    return runtime.startWorkspace({
      projectID: row.projectID,
      userID,
      ticketID,
      sourceOnly: startOptions?.sourceOnly,
    });
  };

  const pause = (workspaceID: string) => runtime.suspend(workspaceID);

  return {
    async recover() {
      let observing = false;
      return () => {
        if (observing) return;
        observing = true;
        void runtime.recoverAll().catch(reportFailure("Native runtime observation is unavailable"));
      };
    },
    start,
    startPersisted,
    ensureStaging: (projectID: string, userID: string) => runtime.startStaging(projectID, userID),
    startVerification: (verificationID: string, userID: string) =>
      runtime.startVerification(verificationID, userID, () =>
        resolveVerificationJobHandle(database, options.forge, verificationID).then(() => {}),
      ),
    startPublication: (publicationID: string, userID: string) =>
      runtime.startPublication(publicationID, userID),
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
      return runtime.startWorkspace({ projectID: row.projectID, userID, ticketID });
    },
    async startWorkspace(userID: string, input: { workspaceID?: string; projectID?: string }) {
      if (input.workspaceID) {
        const access = await workspaceWriteAuthorityIn(database.db, input.workspaceID, userID);
        if (access.kind === "ticket" && access.changeID)
          return runtime.startWorkspace({
            projectID: access.projectID,
            userID,
            ticketID: access.changeID,
          });
        if (access.kind === "personal" && access.ownerID)
          return runtime.startWorkspace({
            projectID: access.projectID,
            userID,
            selectedWorkspaceID: input.workspaceID,
            preAuthorized: true,
          });
        throw new CommandError("not-found", "Personal Workspace not found");
      }
      const projectID = input.projectID ?? "";
      await projectDevelopmentAuthorityIn(database.db, userID, projectID);
      return start(projectID, userID);
    },
    async pauseWorkspace(userID: string, workspaceID: string) {
      await workspaceWriteAuthorityIn(database.db, workspaceID, userID);
      return pause(workspaceID);
    },
    pause,
    pauseIfIdle: (workspaceID: string, check: () => Promise<boolean>) =>
      runtime.suspendIf(workspaceID, check),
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
      const stopped = await runtime.stop(workspaceID);
      if (codingTicketID && codingStop) await codingStop.confirm(codingTicketID);
      return stopped;
    },
    get: (id: string) => runtime.get(id),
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
