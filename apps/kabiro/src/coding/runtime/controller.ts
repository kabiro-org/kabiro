import { createHash } from "node:crypto";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById, notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { parseSystemContract, SystemContractError } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { SubstrateControl } from "#runtime-kubernetes/substrate-control";
import { activeRuns } from "../../agents/active-runs";
import { createChangeAgentStop, createCodingRuntimeShutdown } from "../../agents/agent/api";
import {
  projectDevelopmentAuthorityIn,
  requireChangeIn,
  requireRuntimeIn,
} from "../../platform/access/api";
import { projectAuthorityIn, requireSetupReady } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { createChangeController } from "../change/api";
import type { Change } from "../change/contracts";
import type { AppPreview, RuntimeAttempt, RuntimeAttemptView } from "./contracts";
import { waitForRuntimeCondition } from "./demand";
import type { RuntimeHub } from "./hub";
import type { createProjectAppPreviews } from "./previews";
import { createSubstrateLifecycle, ephemeralActors } from "./substrate";
import {
  configuredSubstrateInstallation,
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
} from "./substrate-config";
import { createSubstrateProvisioner } from "./substrate-provision";
import { declaredAppName } from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
type ForgeClient = ReturnType<typeof createForgejoClient>;
const PHASE_STATE: Record<string, "ready" | "failed"> = {
  ready: "ready",
  failed: "failed",
  stopped: "failed",
};

const INVENTORY_SELECT = (sql: Database["client"]) => sql`
  SELECT w.id, w.project_id AS "projectId", w.ticket_id AS "changeId", w.id AS "workspaceId",
    CASE WHEN w.kind IN ('personal', 'ticket') THEN w.kind ELSE NULL END AS "workspaceKind",
    w.owner_user_id AS "ownerUserId", '1' AS generation,
    w.revision, w.kind AS "runtimeKind",
    COALESCE(p.staging_workspace_id = w.id, false) AS "currentStaging",
    w.state, w.failure, w.created_at AS "createdAt", w.updated_at AS "updatedAt",
    w.ready_at AS "readyAt"
  FROM kabiro.workspace w
  LEFT JOIN kabiro.project p ON p.id = w.project_id`;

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
  const [row] = await database.client<
    { handle: string | null; runID: string | null; commit: string; repository: string }[]
  >`
    SELECT v.runner_job_handle AS handle, v.action_run_id::text AS "runID", v.commit_sha AS commit, p.repository_url AS repository
    FROM kabiro.verification v
    JOIN kabiro.ticket t ON t.id = v.ticket_id
    JOIN kabiro.project p ON p.id = t.project_id
    WHERE v.id = ${verificationID}`;
  if (!row || row.handle || !row.runID) return row?.handle ?? undefined;
  const handle = await forge.verificationJobHandle(
    forgeRepositoryFromURL(row.repository),
    Number(row.runID),
    row.commit,
  );
  const [saved] = await database.client<{ handle: string | null }[]>`
    UPDATE kabiro.verification SET runner_job_handle = COALESCE(runner_job_handle, ${handle})
    WHERE id = ${verificationID} AND action_run_id = ${row.runID} AND commit_sha = ${row.commit}
      AND state IN ('pending', 'runner-starting', 'running')
    RETURNING runner_job_handle AS handle`;
  if (!saved || saved.handle !== handle)
    throw new Error("Verification job authority changed before execution");
  return saved.handle;
}

function createStatusObserver(
  database: Database,
  hub: RuntimeHub,
  recoverAttempt: (attemptID: string) => Promise<void>,
) {
  const sql = database.client;
  return async function status(attemptID: string, phase: string, error?: string) {
    if (phase === "source-ready") return recoverAttempt(attemptID);
    const state = PHASE_STATE[phase];
    if (!state || (state === "ready" && !hub.ready(attemptID))) return;
    const [changed] =
      state === "ready"
        ? await sql<{ id: string }[]>`
          UPDATE kabiro.workspace SET state = 'ready', ready_at = COALESCE(ready_at, now()), failure = NULL, updated_at = now()
          WHERE id = ${attemptID} AND state IN ('starting', 'ready') RETURNING id`
        : await sql<{ id: string }[]>`
          UPDATE kabiro.workspace SET state = 'failed', failure = ${error ?? `Connector ${phase}`}, updated_at = now()
          WHERE id = ${attemptID} AND state IN ('starting', 'ready') RETURNING id`;
    if (changed) {
      await notifyRuntimeAttemptById(database.db, attemptID);
      return;
    }
    const [ver] = await sql<{ ticketId: string }[]>`
      UPDATE kabiro.verification SET actor_state = ${state}, updated_at = now()
      WHERE id = ${attemptID} AND actor_state IN ('starting', 'ready') RETURNING ticket_id AS "ticketId"`;
    if (ver) {
      await notifyChangeById(database.db, ver.ticketId);
      return;
    }
    const [rel] = await sql<{ projectId: string }[]>`
      UPDATE kabiro.project_release SET actor_state = ${state}
      WHERE id = ${attemptID} AND actor_state IN ('starting', 'ready') RETURNING project_id AS "projectId"`;
    if (rel) {
      await notifyInvalidation(database.db, [
        { projectId: rel.projectId, scope: "system" },
        { projectId: rel.projectId, scope: "releases" },
      ]);
    }
  };
}

async function readEphemeralView(
  database: Database,
  attemptID: string,
): Promise<Omit<RuntimeAttemptView, "native"> | null> {
  const [ver] = await database.client<
    {
      id: string;
      projectId: string;
      ticketId: string;
      revision: string;
      state: string | null;
      createdAt: string;
      updatedAt: string;
    }[]
  >`
    SELECT v.id, t.project_id AS "projectId", v.ticket_id AS "ticketId", v.commit_sha AS revision,
      v.actor_state AS state, v.created_at AS "createdAt", v.updated_at AS "updatedAt"
    FROM kabiro.verification v JOIN kabiro.ticket t ON t.id = v.ticket_id
    WHERE v.id = ${attemptID} AND v.actor_name IS NOT NULL`;
  if (ver)
    return {
      id: ver.id,
      projectId: ver.projectId,
      changeId: ver.ticketId,
      workspaceId: null,
      workspaceKind: null,
      ownerUserId: null,
      generation: "1",
      revision: ver.revision,
      runtimeKind: "verification",
      state: ver.state ?? "stopped",
      failure: null,
      createdAt: ver.createdAt,
      updatedAt: ver.updatedAt,
    };
  const [rel] = await database.client<
    {
      id: string;
      projectId: string;
      revision: string;
      state: string | null;
      failure: string | null;
      createdAt: string;
    }[]
  >`
    SELECT id, project_id AS "projectId", commit_sha AS revision, actor_state AS state,
      failure, created_at AS "createdAt"
    FROM kabiro.project_release WHERE id = ${attemptID} AND actor_name IS NOT NULL`;
  if (rel)
    return {
      id: rel.id,
      projectId: rel.projectId,
      changeId: null,
      workspaceId: null,
      workspaceKind: null,
      ownerUserId: null,
      generation: "1",
      revision: rel.revision,
      runtimeKind: "publication",
      state: rel.state ?? "stopped",
      failure: rel.failure,
      createdAt: rel.createdAt,
      updatedAt: rel.createdAt,
    };
  return null;
}

async function getRuntimeAttempt<Native extends { state: string }>(
  database: Database,
  observeNative: (attemptID: string) => Promise<Native>,
  attemptID: string,
) {
  const [ws] = await database.client<
    Omit<RuntimeAttemptView, "native">[]
  >`${INVENTORY_SELECT(database.client)} WHERE w.id = ${attemptID}`;
  const attempt = ws ?? (await readEphemeralView(database, attemptID));
  if (!attempt) return null;
  const observation = await observeNative(attempt.id);
  if (!ws || observation.state !== "ACTOR_STATE_CRASHED")
    return { ...attempt, native: observation };
  const [recorded] = await database.client<
    { state: RuntimeAttemptView["state"]; failure: string | null; updatedAt: string }[]
  >`SELECT state, failure, updated_at AS "updatedAt" FROM kabiro.workspace WHERE id = ${attempt.id}`;
  if (!recorded) throw new Error("Recorded runtime outcome is unavailable");
  return { ...attempt, ...recorded, native: observation };
}

async function readProcessOutput(database: Database, hub: RuntimeHub, attemptID: string) {
  const [ws] = await database.client<
    { state: string }[]
  >`SELECT state FROM kabiro.workspace WHERE id = ${attemptID}`;
  const state = ws?.state ?? (ephemeralActors.get(attemptID) ? "ready" : null);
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
  const [ws] = await database.client<{ ready: boolean; development: boolean; contract: unknown }[]>`
    SELECT state = 'ready' AS ready, kind IN ('personal', 'ticket') AS development, spec->'systemContract' AS contract
    FROM kabiro.workspace WHERE id = ${attemptID}`;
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
  await hub.childRequest(attemptID, {
    operationId: crypto.randomUUID(),
    action: `process-${action}`,
    process,
  });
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
      recordedAttempt(
        await provisioner.startWorkspace({ projectID, userID, selectedWorkspaceID, recordStart }),
      ),
    startPersisted: (ticketID: string, userID: string, startOptions?: { sourceOnly?: boolean }) =>
      startInProject(
        database.client<
          { projectID: string }[]
        >`SELECT project_id AS "projectID" FROM kabiro.ticket WHERE id = ${ticketID}`,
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
      return recordedAttempt(await provisioner.startStaging(projectID, userID));
    },
    async startVerification(verificationID: string, userID: string) {
      const [row] = await database.client<{ projectID: string }[]>`
        SELECT t.project_id AS "projectID"
        FROM kabiro.verification v JOIN kabiro.ticket t ON t.id = v.ticket_id
        WHERE v.id = ${verificationID}`;
      if (!row) return null;
      await database.db.transaction((tx) => projectAuthorityIn(tx, userID, row.projectID));
      await resolveVerificationJobHandle(database, options.forge, verificationID);
      return recordedAttempt(
        await provisioner.startVerification(row.projectID, verificationID, userID),
      );
    },
    startPublication: (publicationID: string, userID: string) =>
      startInProject(
        database.client<
          { projectID: string }[]
        >`SELECT project_id AS "projectID" FROM kabiro.project_release WHERE id = ${publicationID}`,
        "Publication",
        (projectID) => provisioner.startPublication(projectID, publicationID, userID),
      ),
    async startStagingReplacement(ticketID: string, userID: string) {
      const [row] = await database.client<{ projectID: string; revision: string | null }[]>`
        SELECT project_id AS "projectID", merge_sha AS revision FROM kabiro.ticket WHERE id = ${ticketID}`;
      if (!row?.revision) throw new CommandError("not-found", "Merged Ticket not found");
      return recordedAttempt(
        await provisioner.startStaging(row.projectID, userID, {
          revision: row.revision,
          replacement: true,
        }),
      );
    },
    async resumeForApp(attemptID: string, userID: string) {
      await requireRuntimeIn(database.db, userID, attemptID, "app");
      const observed = await lifecycle.resume(attemptID);
      return getRuntimeAttempt(database, async () => observed, attemptID);
    },
    async resumeForSource(attemptID: string, userID: string) {
      const observed = await provisioner.resumeForSource(attemptID, userID);
      return getRuntimeAttempt(database, async () => observed, attemptID);
    },
    async pause(attemptID: string) {
      await lifecycle.suspend(attemptID);
      return recordedAttempt(attemptID);
    },
    pauseUnlocked: (attemptID: string) => lifecycle.suspendUnlocked(attemptID),
    async stop(attemptID: string) {
      const [ws] = await database.client<{ ticketID: string | null }[]>`
        SELECT ticket_id AS "ticketID" FROM kabiro.workspace WHERE id = ${attemptID}`;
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
      return recordedAttempt(attemptID);
    },
    get: recordedAttempt,
    async list(projectID: string | undefined, userID: string) {
      const sql = database.client;
      return [
        ...(await sql<Omit<RuntimeAttemptView, "native">[]>`
        ${INVENTORY_SELECT(sql)}
        WHERE ${projectID === undefined ? sql`TRUE` : sql`w.project_id = ${projectID}`}
          AND (w.kind IS DISTINCT FROM 'personal' OR w.owner_user_id = ${userID})
          AND (EXISTS(SELECT 1 FROM auth."user" au WHERE au.id = ${userID} AND au.administrator_since IS NOT NULL)
            OR EXISTS(SELECT 1 FROM kabiro.project_membership pm WHERE pm.project_id = w.project_id AND pm.user_id = ${userID}))
          ${
            projectID === undefined
              ? sql``
              : sql`AND (w.state NOT IN ('stopped', 'failed') OR p.staging_workspace_id = w.id OR w.kind IN ('personal', 'ticket'))`
          }
        ORDER BY w.created_at DESC`),
      ];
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
      await hub.childOperation(attemptID, {
        operationId: crypto.randomUUID(),
        action: "terminal-close",
        terminalId: terminalID,
      });
      return { closed: true };
    },
    status: createStatusObserver(database, hub, (id) => lifecycle.recoverAttempt(id)),
  };
}

const stripNulls = <T>(row: Record<string, unknown>): T => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row))
    if (v != null) out[k] = v instanceof Date ? v.toISOString() : v;
  return out as T;
};
const formatAttempt = (row: Record<string, unknown> | null): RuntimeAttempt => {
  if (!row)
    throw new CommandError(
      "unavailable",
      "Runtime response is unconfirmed. Observe this same runtime before retrying.",
    );
  return stripNulls<RuntimeAttempt>(row);
};
const formatChange = (row: unknown): Change => {
  const out = stripNulls<Record<string, unknown>>(row as Record<string, unknown>);
  if (out["version"] !== undefined) out["version"] = Number(out["version"]);
  return out as Change;
};

export function createRuntimeService(options: {
  database: Database;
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
  const { changes, runtime, previews } = options;
  const db = options.database.db;
  return {
    startPersonal: async (userID: string, projectID: string) =>
      formatAttempt(await runtime.start(projectID, userID)),
    ensureStaging: async (userID: string, projectID: string) =>
      formatAttempt(await runtime.ensureStaging(projectID, userID)),
    async startTicket(userID: string, ticketID: string) {
      const [row] = await options.database.client<
        { projectID: string; workspaceID: string | null }[]
      >`
        SELECT t.project_id AS "projectID", w.id AS "workspaceID"
        FROM kabiro.ticket t
        LEFT JOIN kabiro.workspace w ON w.ticket_id = t.id AND w.kind = 'ticket'
        WHERE t.id = ${ticketID}`;
      if (!row) throw new CommandError("not-found", "Ticket not found");
      if (!row.workspaceID || activeRuns.byTicket(ticketID)) {
        await projectDevelopmentAuthorityIn(db, userID, row.projectID);
        throw new CommandError(
          "conflict",
          row.workspaceID
            ? "Coding agent is working on this Ticket. Stop Coding before editing."
            : "Prepare workspace source before starting compute",
        );
      }
      return formatAttempt(await runtime.startPersisted(ticketID, userID));
    },
    async stop(userID: string, attemptID: string) {
      await requireRuntimeIn(db, userID, attemptID, "ide");
      const [ws] = await options.database.client<
        { kind: string }[]
      >`SELECT kind FROM kabiro.workspace WHERE id = ${attemptID}`;
      if (ws && (ws.kind === "personal" || ws.kind === "ticket"))
        throw new CommandError(
          "conflict",
          "Use Pause compute for this Workspace. Stop is reserved for isolated execution.",
        );
      try {
        return formatAttempt(await runtime.stop(attemptID));
      } finally {
        options.revokeAttempt(attemptID);
        options.suspendAttempt(attemptID);
      }
    },
    async cancelChange(userID: string, changeID: string) {
      await projectDevelopmentAuthorityIn(db, userID, await requireChangeIn(db, userID, changeID));
      await changes.cancel(changeID);
      await options.closeBrowser(changeID);
      await options.cancelDelivery(changeID);
      const cancelled = await changes.get(changeID);
      if (!cancelled) throw new CommandError("not-found", "Change not found");
      return formatChange(cancelled);
    },
    async changes(userID: string, projectID?: string) {
      if (projectID) await projectAuthorityIn(db, userID, projectID);
      return { changes: (await changes.list(projectID, userID)).map(formatChange) };
    },
    async attempts(userID: string, projectID?: string) {
      if (projectID) await projectAuthorityIn(db, userID, projectID);
      return { attempts: (await runtime.list(projectID, userID)).map(formatAttempt) };
    },
    async previews(userID: string, projectID: string): Promise<{ previews: AppPreview[] }> {
      await projectAuthorityIn(db, userID, projectID);
      return { previews: await previews(projectID, userID) };
    },
    async projectLifecycle(userID: string, projectID: string) {
      await projectAuthorityIn(db, userID, projectID);
      const [c, a, p] = await Promise.all([
        changes.list(projectID, userID),
        runtime.list(projectID, userID),
        previews(projectID, userID),
      ]);
      return { changes: c.map(formatChange), attempts: a.map(formatAttempt), previews: p };
    },
  };
}
