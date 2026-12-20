import { createHash } from "node:crypto";
import type { createDatabase, DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  notifyRuntimeAttemptById,
} from "#db/invalidation";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { parseSystemContract, SystemContractError } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import type { SubstrateControl } from "#runtime-kubernetes/substrate-control";
import { createChangeAgentStop, createCodingRuntimeShutdown } from "../../agents/agent/api";
import {
  projectDevelopmentAuthorityIn,
  requireChangeIn,
  requireRuntimeIn,
} from "../../platform/access/api";
import { projectAuthorityIn, requireSetupReady } from "../../platform/access/authority";
import { hasActiveCodingTurnIn } from "../../platform/access/workspace";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { createChangeController } from "../change/api";
import type { Change } from "../change/contracts";
import type { AppPreview, RuntimeAttempt, RuntimeAttemptView } from "./contracts";
import { waitForRuntimeCondition } from "./demand";
import type { RuntimeHub } from "./hub";
import type { createProjectAppPreviews } from "./previews";
import { createSubstrateLifecycle } from "./substrate";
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
  SELECT a.id, a.project_id AS "projectId", a.change_id AS "changeId", a.workspace_id AS "workspaceId",
    w.kind AS "workspaceKind", w.owner_user_id AS "ownerUserId", a.generation::text AS generation,
    a.revision, COALESCE(a.isolated_kind::text, w.kind::text) AS "runtimeKind",
    COALESCE(p.staging_attempt_id = a.id, false) AS "currentStaging",
    a.state, a.failure, a.created_at AS "createdAt", a.updated_at AS "updatedAt",
    a.ready_at AS "readyAt", a.app_ready_at AS "appReadyAt"
  FROM kabiro.runtime_attempt a
  LEFT JOIN kabiro.development_workspace w ON w.id=a.workspace_id
  LEFT JOIN kabiro.project p ON p.id=a.project_id`;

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
  >`SELECT v.meta->>'runnerJobHandle' AS handle, v.action_run_id::text AS "runID", v.commit_sha AS commit, p.repository_url AS repository
    FROM kabiro.verification v JOIN kabiro.change c ON c.id=v.change_id JOIN kabiro.project p ON p.id=c.project_id
    WHERE v.id=${verificationID}`;
  if (!row || row.handle || !row.runID) return row?.handle ?? undefined;
  const handle = await forge.verificationJobHandle(
    forgeRepositoryFromURL(row.repository),
    Number(row.runID),
    row.commit,
  );
  const [saved] = await database.client<{ handle: string | null }[]>`
    UPDATE kabiro.verification
    SET meta = meta || jsonb_build_object('runnerJobHandle', COALESCE(meta->>'runnerJobHandle', ${handle}))
    WHERE id=${verificationID} AND action_run_id=${row.runID} AND commit_sha=${row.commit}
      AND state IN ('pending','runner-starting','running')
    RETURNING meta->>'runnerJobHandle' AS handle`;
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
  hub.onAppRunning((attemptID, app) => {
    void sql<{ id: string }[]>`
      UPDATE kabiro.runtime_attempt SET app_ready_at = jsonb_set(app_ready_at, ARRAY[${app}]::text[], to_jsonb(now()::text))
      WHERE id=${attemptID} AND state='ready' AND NOT app_ready_at ? ${app} RETURNING id`
      .then((rows) => (rows.length ? notifyRuntimeAttemptById(database.db, attemptID) : undefined))
      .catch(reportFailure("App readiness timestamp is unavailable"));
  });
  return async function status(attemptID: string, phase: string, error?: string) {
    if (phase === "source-ready") return recoverAttempt(attemptID);
    const state = PHASE_STATE[phase];
    if (!state || (state === "ready" && !hub.ready(attemptID))) return;
    const [changed] =
      state === "ready"
        ? await sql<{ id: string }[]>`
            UPDATE kabiro.runtime_attempt
            SET state='ready', ready_at=COALESCE(ready_at, now()),
                app_ready_at=${JSON.stringify(
                  Object.fromEntries(
                    hub
                      .processes(attemptID)
                      .filter(
                        (p) => p.state === "running" && hub.appChannels(attemptID).includes(p.name),
                      )
                      .map((p) => [p.name, new Date().toISOString()]),
                  ),
                )}::text::jsonb || app_ready_at,
                failure=NULL, updated_at=now()
            WHERE id=${attemptID} AND state IN ('starting','ready') RETURNING id`
        : await sql<{ id: string }[]>`
            UPDATE kabiro.runtime_attempt SET state='failed', failure=${error ?? `Connector ${phase}`}, updated_at=now()
            WHERE id=${attemptID} AND state IN ('starting','ready') RETURNING id`;
    if (!changed) return;
    await notifyRuntimeAttemptById(database.db, attemptID);
    if (state !== "ready") return;
    const activated = await sql<{ id: string; projectId: string; ticketId: string }[]>`
      UPDATE kabiro.change SET state='active', version=version+1
      WHERE runtime_attempt_id=${attemptID} AND state='starting'
      RETURNING id, project_id AS "projectId", ticket_id AS "ticketId"`;
    if (activated.length)
      await notifyInvalidation(
        database.db,
        activated.flatMap((r) =>
          changeInvalidationEvents({
            projectId: r.projectId,
            changeId: r.id,
            ticketId: r.ticketId,
          }),
        ),
      );
  };
}

async function getRuntimeAttempt<Native extends { state: string }>(
  database: Database,
  observeNative: (attemptID: string) => Promise<Native>,
  attemptID: string,
) {
  const [attempt] = await database.client<Omit<RuntimeAttemptView, "native">[]>`
    ${INVENTORY_SELECT(database.client)} WHERE a.id=${attemptID}`;
  if (!attempt) return null;
  const observation = await observeNative(attempt.id);
  if (observation.state !== "ACTOR_STATE_CRASHED") return { ...attempt, native: observation };
  const [recorded] = await database.client<
    { state: RuntimeAttemptView["state"]; failure: string | null; updatedAt: string }[]
  >`SELECT state, failure, updated_at AS "updatedAt" FROM kabiro.runtime_attempt WHERE id=${attempt.id}`;
  if (!recorded) throw new Error("Recorded runtime outcome is unavailable");
  return { ...attempt, ...recorded, native: observation };
}

async function readProcessOutput(database: Database, hub: RuntimeHub, attemptID: string) {
  const [attempt] = await database.client<{ state: string }[]>`
    SELECT state FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
  if (!attempt) throw new CommandError("not-found", "Runtime Attempt not found");
  if (!["starting", "ready"].includes(attempt.state))
    return { processes: [{ name: "app", state: attempt.state, output: "" }] };
  const processes = hub.processes(attemptID);
  return {
    processes: processes.length
      ? processes
      : [{ name: "app", state: attempt.state === "ready" ? "running" : "starting", output: "" }],
  };
}

async function requireReadyWorkspaceAttempt(database: Database, attemptID: string) {
  const [attempt] = await database.client<
    { ready: boolean; development: boolean; contract: unknown }[]
  >`SELECT state='ready' AS ready, workspace_id IS NOT NULL AS development, spec->'systemContract' AS contract
    FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
  if (!attempt?.ready || !attempt.development)
    throw new Error("Development Workspace is not ready");
  return attempt;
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
      await resolveVerificationJobHandle(database, options.forge, verificationID);
      return recordedAttempt(
        await provisioner.startVerification(row.projectID, verificationID, userID),
      );
    },
    startPublication: (publicationID: string, userID: string) =>
      startInProject(
        database.client<{ projectID: string }[]>`
          SELECT project_id AS "projectID" FROM kabiro.project_release WHERE id=${publicationID}`,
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
    get: recordedAttempt,
    async list(projectID: string | undefined, userID: string) {
      const sql = database.client;
      return [
        ...(await sql<Omit<RuntimeAttemptView, "native">[]>`
          ${INVENTORY_SELECT(sql)}
          WHERE ${projectID === undefined ? sql`TRUE` : sql`a.project_id=${projectID}`}
            AND (w.kind IS DISTINCT FROM 'personal' OR w.owner_user_id=${userID})
            AND (EXISTS(SELECT 1 FROM auth."user" au WHERE au.id=${userID} AND au.administrator_since IS NOT NULL)
              OR EXISTS(SELECT 1 FROM kabiro.project_membership pm WHERE pm.project_id=a.project_id AND pm.user_id=${userID}))
            ${
              projectID === undefined
                ? sql``
                : sql`AND (a.state NOT IN ('stopped','failed') OR p.staging_attempt_id=a.id
                    OR a.id IN (SELECT DISTINCT ON (COALESCE(h.workspace_id::text, h.isolated_kind::text || ':' || COALESCE(h.change_id::text, h.project_id::text))) h.id
                      FROM kabiro.runtime_attempt h WHERE h.project_id=${projectID}
                      ORDER BY COALESCE(h.workspace_id::text, h.isolated_kind::text || ':' || COALESCE(h.change_id::text, h.project_id::text)), h.generation DESC, h.created_at DESC))`
            }
          ORDER BY a.created_at DESC`),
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
    async startTicket(userID: string, changeID: string) {
      const [row] = await options.database.client<
        { projectID: string; workspaceID: string | null }[]
      >`SELECT c.project_id AS "projectID", w.id AS "workspaceID"
        FROM kabiro.change c LEFT JOIN kabiro.development_workspace w ON w.change_id=c.id WHERE c.id=${changeID}`;
      if (!row) throw new CommandError("not-found", "Change not found");
      if (!row.workspaceID || (await hasActiveCodingTurnIn(db, changeID))) {
        await projectDevelopmentAuthorityIn(db, userID, row.projectID);
        throw new CommandError(
          "conflict",
          row.workspaceID
            ? "Coding agent is working on this Ticket. Stop Coding before editing."
            : "Prepare workspace source before starting compute",
        );
      }
      return formatAttempt(await runtime.startPersisted(changeID, userID));
    },
    async stop(userID: string, attemptID: string) {
      await requireRuntimeIn(db, userID, attemptID, "ide");
      const [ws] = await options.database.client<{ id: string | null }[]>`
        SELECT workspace_id AS id FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
      if (ws?.id)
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
