import { createHash } from "node:crypto";
import { and, eq, inArray, sql as query } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { notifyChangeById, notifyRuntimeAttemptById } from "#db/invalidation";
import { change as changeModel, runtimeAttempt } from "#db/schema";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { parseSystemContract, SystemContractError } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import { boundForgeRepositoryFromURL, forgeRepositoryFromURL } from "#forge/repository";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { readRepositoryFileAtRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import type { SubstrateActorObservation } from "./substrate-configuration";
import type { RuntimeAttemptView } from "./types";

type Database = ReturnType<typeof createDatabase>;
type ForgeClient = ReturnType<typeof createForgejoClient>;
type ForgeBinding = { apiURL: string; publicURL: string | undefined; owner: string };
export type ProcessActionOptions = {
  waitForReady?: boolean;
  signal?: AbortSignal;
};

export function createProjectRepositoryReader(forge: ForgeClient, forgeOwner: string) {
  async function readFile(
    repositoryURL: string,
    revision: string,
    path: string,
  ): Promise<string | null> {
    try {
      if (repositoryURL.startsWith("file://")) {
        if (!/^[0-9a-f]{40,64}$/.test(revision)) throw new Error("Project revision is invalid");
        const repoPath = decodeURIComponent(new URL(repositoryURL).pathname);
        const tree = Bun.spawn(["git", "-C", repoPath, "ls-tree", "-z", revision, "--", path], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const [entries, stderr, code] = await Promise.all([
          new Response(tree.stdout).text(),
          new Response(tree.stderr).text(),
          tree.exited,
        ]);
        if (code !== 0) throw new Error(stderr.trim() || "Project revision is unavailable");
        return entries ? await readRepositoryFileAtRevision(repositoryURL, revision, path) : null;
      }
      const repository = forgeRepositoryFromURL(
        repositoryURL,
        () => new SystemContractError("Project repository URL is invalid"),
      );
      if (repository.owner !== forgeOwner) throw new Error("Project Forge owner is not allowed");
      return await forge.getOptionalFile(repository, path, revision);
    } catch (cause) {
      throw new SystemContractError(
        `Cannot read ${path} at ${revision.slice(0, 12)}: ${cause instanceof Error ? cause.message : "unknown error"}`,
      );
    }
  }

  const readWorkspaceContract = async (repositoryURL: string, revision: string) => {
    const content = await readFile(repositoryURL, revision, ".kabiro/system.json");
    return content === null ? null : parseSystemContract(content);
  };

  return {
    async readWorkspaceConfiguration(
      repositoryURL: string,
      revision: string,
      actorTemplatePath: string,
    ) {
      const [systemContract, content] = await Promise.all([
        readWorkspaceContract(repositoryURL, revision),
        readFile(repositoryURL, revision, actorTemplatePath),
      ]);
      return {
        systemContract,
        actorTemplate:
          content === null
            ? null
            : {
                path: actorTemplatePath,
                content,
                sha256: createHash("sha256").update(content).digest("hex"),
              },
      };
    },
    async readContract(repositoryURL: string, revision: string) {
      const contract = await readWorkspaceContract(repositoryURL, revision);
      if (contract === null)
        throw new SystemContractError(".kabiro/system.json is required for Staging");
      return contract;
    },
  };
}

export async function resolveVerificationJobHandle(
  database: Database,
  forge: ForgeClient,
  forgeBinding: ForgeBinding,
  verificationID: string,
) {
  const [row] = await database.client<
    { handle: string | null; runID: string | null; commit: string; repository: string }[]
  >`SELECT v.meta->>'runnerJobHandle' AS handle, v.action_run_id::text AS "runID", v.commit_sha AS commit, p.repository_url AS repository
    FROM kabiro.verification v JOIN kabiro.change c ON c.id=v.change_id JOIN kabiro.project p ON p.id=c.project_id
    WHERE v.id=${verificationID}`;
  if (!row) return undefined;
  const repository = boundForgeRepositoryFromURL(row.repository, forgeBinding);
  if (row.handle || !row.runID) return row.handle ?? undefined;
  const handle = await forge.verificationJobHandle(repository, Number(row.runID), row.commit);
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

const OBSERVED_PHASE_KIND: Record<string, "ready" | "failed" | "reconnecting"> = {
  ready: "ready",
  failed: "failed",
  stopped: "failed",
  disconnected: "reconnecting",
  reconnecting: "reconnecting",
};
const RECONNECT_MSG = "Waiting for runtime connectors";

function buildObservedPatch(
  hub: RuntimeHub,
  attemptID: string,
  phase: string,
  kind: "ready" | "failed" | "reconnecting",
  observedState: string,
  error: string | undefined,
) {
  const reconnecting = kind === "reconnecting";
  const ready = kind === "ready" && observedState === "ACTOR_STATE_RUNNING" && hub.ready(attemptID);
  const apps = ready ? hub.appChannels(attemptID) : [];
  const healthy = ready
    ? Object.fromEntries(
        hub
          .processes(attemptID)
          .filter((p) => p.state === "running" && apps.includes(p.name))
          .map((p) => [p.name, new Date().toISOString()]),
      )
    : {};
  const failure = ready
    ? null
    : reconnecting && phase === "disconnected" && observedState === "ACTOR_STATE_RUNNING"
      ? RECONNECT_MSG
      : (error ??
        (reconnecting
          ? RECONNECT_MSG
          : `Native observation: ${observedState}; Connector ${phase}`));
  return {
    ready,
    values: {
      state: ready
        ? ("ready" as const)
        : kind === "failed"
          ? ("failed" as const)
          : reconnecting
            ? ("starting" as const)
            : runtimeAttempt.state,
      readyAt: ready ? query`coalesce(${runtimeAttempt.readyAt}, now())` : runtimeAttempt.readyAt,
      appReadyAt: ready
        ? query`${JSON.stringify(healthy)}::jsonb || ${runtimeAttempt.appReadyAt}`
        : runtimeAttempt.appReadyAt,
      failure,
      updatedAt: query`now()`,
    },
  };
}

export function createStatusObserver(
  database: Database,
  hub: RuntimeHub,
  execution: (
    attemptID: string,
  ) => Promise<{ recover(): Promise<void>; get(): Promise<{ state: string }> }>,
) {
  hub.onAppRunning((attemptID, app) => {
    void database.client<{ id: string }[]>`
      UPDATE kabiro.runtime_attempt SET app_ready_at = jsonb_set(app_ready_at, ARRAY[${app}]::text[], to_jsonb(now()::text))
      WHERE id=${attemptID} AND state='ready' AND NOT app_ready_at ? ${app} RETURNING id`
      .then((rows) =>
        rows.length > 0 ? notifyRuntimeAttemptById(database.db, attemptID) : undefined,
      )
      .catch(reportFailure("App readiness timestamp is unavailable"));
  });

  return async function status(attemptID: string, phase: string, error?: string) {
    const native = await execution(attemptID);
    if (phase === "source-ready") return native.recover();
    const kind = OBSERVED_PHASE_KIND[phase];
    if (!kind || (kind === "reconnecting" && hub.ready(attemptID))) return;
    const observed = await native.get();
    if (kind === "reconnecting" && hub.ready(attemptID)) return;
    const { ready, values } = buildObservedPatch(
      hub,
      attemptID,
      phase,
      kind,
      observed.state,
      error,
    );
    const [changed] = await database.db
      .update(runtimeAttempt)
      .set(values)
      .where(
        and(eq(runtimeAttempt.id, attemptID), inArray(runtimeAttempt.state, ["starting", "ready"])),
      )
      .returning({ id: runtimeAttempt.id });
    if (!changed) return;
    await notifyRuntimeAttemptById(database.db, attemptID);
    if (ready) {
      const activated = await database.db
        .update(changeModel)
        .set({ state: "active", version: query`${changeModel.version} + 1` })
        .where(and(eq(changeModel.runtimeAttemptId, attemptID), eq(changeModel.state, "starting")))
        .returning({ id: changeModel.id });
      for (const row of activated) await notifyChangeById(database.db, row.id);
    }
  };
}

const INVENTORY_COLUMNS = (sql: Database["client"]) => sql`
  a.id, a.project_id AS "projectId", a.change_id AS "changeId", a.workspace_id AS "workspaceId",
  w.kind AS "workspaceKind", w.owner_user_id AS "ownerUserId", a.generation::text AS generation,
  a.revision, COALESCE(a.isolated_kind::text, w.kind::text) AS "runtimeKind",
  COALESCE((p.staging_preview->>'runtimeAttemptId')::uuid = a.id, false) AS "currentStaging",
  a.state, a.failure, a.created_at AS "createdAt", a.updated_at AS "updatedAt",
  a.ready_at AS "readyAt", a.app_ready_at AS "appReadyAt"`;

const INVENTORY_SELECT = (sql: Database["client"]) => sql`
  SELECT ${INVENTORY_COLUMNS(sql)}
  FROM kabiro.runtime_attempt a
  LEFT JOIN kabiro.development_workspace w ON w.id=a.workspace_id
  LEFT JOIN kabiro.project p ON p.id=a.project_id`;

export async function getRuntimeAttempt<Native extends { state: string }>(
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

export async function getRecordedRuntimeAttempt(
  database: Database,
  attemptID: string,
  fallbackObserve?: (attemptID: string) => Promise<SubstrateActorObservation>,
): Promise<(Omit<RuntimeAttemptView, "native"> & { native: SubstrateActorObservation }) | null> {
  const [row] = await database.client<
    (Omit<RuntimeAttemptView, "native"> & {
      actorUid: string | null;
      deletedAt: Date | string | null;
      observation: { state?: string; version?: string } | null;
    })[]
  >`
    SELECT ${INVENTORY_COLUMNS(database.client)},
      a.actor_uid AS "actorUid", a.deleted_at AS "deletedAt", a.observation
    FROM kabiro.runtime_attempt a
    LEFT JOIN kabiro.development_workspace w ON w.id=a.workspace_id
    LEFT JOIN kabiro.project p ON p.id=a.project_id
    WHERE a.id=${attemptID}`;
  if (!row) return null;
  const { actorUid, deletedAt, observation, ...attempt } = row;
  if (deletedAt) return { ...attempt, native: { engine: "substrate", state: "deleted" } };
  if (actorUid && typeof observation?.state === "string") {
    return {
      ...attempt,
      native: {
        engine: "substrate",
        actorUID: actorUid,
        state: observation.state,
        ...(typeof observation.version === "string" ? { version: observation.version } : {}),
      },
    };
  }
  if (fallbackObserve) return { ...attempt, native: await fallbackObserve(attempt.id) };
  return { ...attempt, native: { engine: "substrate", state: "pending" } };
}

export async function listRuntimeAttempts(
  database: Database,
  projectID: string | undefined,
  userID: string,
) {
  const sql = database.client;
  const attempts = await sql<Omit<RuntimeAttemptView, "native">[]>`
    ${INVENTORY_SELECT(sql)}
    WHERE a.isolated_kind IS DISTINCT FROM 'learning'
      ${projectID === undefined ? sql`` : sql`AND a.project_id=${projectID}`}
      AND (w.kind IS DISTINCT FROM 'personal' OR w.owner_user_id=${userID})
      AND (EXISTS(SELECT 1 FROM kabiro.account_access aa WHERE aa.user_id=${userID} AND aa.administrator_since IS NOT NULL)
        OR EXISTS(SELECT 1 FROM kabiro.project_membership pm WHERE pm.project_id=a.project_id AND pm.user_id=${userID}))
      ${
        projectID === undefined
          ? sql``
          : sql`AND (a.state NOT IN ('stopped','failed') OR (p.staging_preview->>'runtimeAttemptId')::uuid=a.id
              OR a.id IN (SELECT DISTINCT ON (COALESCE(h.workspace_id::text, h.isolated_kind::text || ':' || COALESCE(h.change_id::text, h.project_id::text))) h.id
                FROM kabiro.runtime_attempt h WHERE h.project_id=${projectID}
                ORDER BY COALESCE(h.workspace_id::text, h.isolated_kind::text || ':' || COALESCE(h.change_id::text, h.project_id::text)), h.generation DESC, h.created_at DESC))`
      }
    ORDER BY a.created_at DESC`;
  return [...attempts];
}

export async function readProcessOutput(database: Database, hub: RuntimeHub, attemptID: string) {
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
  >`
    SELECT state='ready' AS ready, workspace_id IS NOT NULL AS development, provision_intent->'systemContract' AS contract
    FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
  if (!attempt?.ready || !attempt.development)
    throw new Error("Development Workspace is not ready");
  return attempt;
}

const APP_READINESS_POLL_RAMP_MS = [25, 50, 100, 250] as const;

async function waitForDeclaredAppReadiness(
  hub: RuntimeHub,
  attemptID: string,
  process: string,
  healthPath: string,
  options?: ProcessActionOptions,
) {
  const deadline = performance.now() + nativeLifecycleWindowMS;
  for (let attempt = 0; ; attempt++) {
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
    if (remaining <= 0) throw new CommandError("unavailable", "Declared App did not become ready");
    const timeout = AbortSignal.timeout(Math.min(2_000, Math.ceil(remaining)));
    const signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const response = await hub.request(
        attemptID,
        process,
        new Request(`http://kabiro-runtime.internal${healthPath}`, { signal }),
        healthPath,
      );
      await response.body?.cancel();
      if (response.status >= 200 && response.status < 400) return;
    } catch (cause) {
      options?.signal?.throwIfAborted();
      if (cause instanceof CommandError) throw cause;
    }
    const delayMS =
      APP_READINESS_POLL_RAMP_MS[Math.min(attempt, APP_READINESS_POLL_RAMP_MS.length - 1)] ?? 250;
    await Bun.sleep(Math.min(delayMS, Math.max(0, deadline - performance.now())));
  }
}

export async function runProcessAction(
  database: Database,
  hub: RuntimeHub,
  attemptID: string,
  process: string,
  action: "start" | "stop" | "restart",
  options?: ProcessActionOptions,
) {
  const attempt = await requireReadyWorkspaceAttempt(database, attemptID);
  if (!hub.hasAppChannel(attemptID, process))
    throw new Error("Declared App process does not exist");
  let healthPath: string | undefined;
  if (options?.waitForReady && action !== "stop") {
    const contract = parseSystemContract(JSON.stringify(attempt.contract));
    const matched = contract.apps.find(
      (i) => (i.id === contract.primaryApp ? "app" : `app-${i.id}`) === process,
    );
    if (!matched) throw new Error("Declared App readiness is unavailable");
    healthPath = matched.healthPath;
  }
  options?.signal?.throwIfAborted();
  await hub.childRequest(attemptID, {
    operationId: crypto.randomUUID(),
    action: `process-${action}`,
    process,
  });
  if (healthPath) await waitForDeclaredAppReadiness(hub, attemptID, process, healthPath, options);
  return readProcessOutput(database, hub, attemptID);
}

export async function closeWorkspaceTerminal(
  database: Database,
  hub: RuntimeHub,
  attemptID: string,
  terminalID: string,
) {
  await requireReadyWorkspaceAttempt(database, attemptID);
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(terminalID)) throw new Error("Terminal session is invalid");
  await hub.childOperation(attemptID, {
    operationId: crypto.randomUUID(),
    action: "terminal-close",
    terminalId: terminalID,
  });
  return { closed: true };
}
