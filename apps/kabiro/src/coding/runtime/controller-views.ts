import { createHash } from "node:crypto";
import {
  and,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  ne,
  notInArray,
  or,
  sql as query,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase } from "#db/client";
import { notifyChangeById, notifyRuntimeAttemptById } from "#db/invalidation";
import {
  accountAccess,
  change as changeModel,
  developmentWorkspace,
  project,
  projectMembership,
  runtimeAttempt,
  verification as verificationModel,
} from "#db/schema";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { parseSystemContract, SystemContractError } from "#domain/system-contract";
import type { createForgejoClient } from "#forge/forge";
import { boundForgeRepositoryFromURL, forgeRepositoryFromURL } from "#forge/repository";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { readRepositoryFileAtRevision } from "./git-http";
import type { RuntimeHub } from "./hub";
import type { RuntimeAttemptView } from "./types";

type Database = ReturnType<typeof createDatabase>;
type ForgeClient = ReturnType<typeof createForgejoClient>;
type ForgeBinding = {
  apiURL: string;
  publicURL: string | undefined;
  owner: string;
};

const VERIFIED_REVISIONS_MAX = 256;

export function createProjectRepositoryReader(forge: ForgeClient, forgeOwner: string) {
  const verifiedRevisions = new Map<string, Set<string>>();
  const pendingRevisionChecks = new Map<string, Promise<Set<string>>>();

  async function verifyForgeRevision(
    repository: ReturnType<typeof forgeRepositoryFromURL>,
    revision: string,
  ): Promise<Set<string>> {
    const key = `${repository.owner}/${repository.name}@${revision}`;
    const existing = verifiedRevisions.get(key);
    if (existing) {
      verifiedRevisions.delete(key);
      verifiedRevisions.set(key, existing);
      return existing;
    }
    let pending = pendingRevisionChecks.get(key);
    if (!pending) {
      pending = (async () => {
        const entries = await forge.listFiles(repository, revision);
        const paths = new Set(entries.map((entry) => entry.path));
        verifiedRevisions.delete(key);
        verifiedRevisions.set(key, paths);
        if (verifiedRevisions.size > VERIFIED_REVISIONS_MAX) {
          const oldest = verifiedRevisions.keys().next().value;
          if (oldest !== undefined) verifiedRevisions.delete(oldest);
        }
        return paths;
      })().finally(() => {
        pendingRevisionChecks.delete(key);
      });
      pendingRevisionChecks.set(key, pending);
    }
    return pending;
  }

  async function readForgeWorkspaceFile(
    repositoryURL: string,
    revision: string,
    path: string,
  ): Promise<string | null> {
    const repository = forgeRepositoryFromURL(
      repositoryURL,
      () => new SystemContractError("Project repository URL is invalid"),
    );
    if (repository.owner !== forgeOwner) throw new Error("Project Forge owner is not allowed");
    const content = await forge.getOptionalFile(repository, path, revision);
    if (content !== null) return content;
    const files = await verifyForgeRevision(repository, revision);
    if (files.has(path)) throw new Error(`Declared ${path} is unavailable`);
    return null;
  }

  async function readWorkspaceFile(
    repositoryURL: string,
    revision: string,
    path: string,
  ): Promise<string | null> {
    let content: string | null;
    try {
      if (repositoryURL.startsWith("file://")) {
        if (!/^[0-9a-f]{40,64}$/.test(revision)) throw new Error("Project revision is invalid");
        const tree = Bun.spawn(
          [
            "git",
            "-C",
            decodeURIComponent(new URL(repositoryURL).pathname),
            "ls-tree",
            "-z",
            revision,
            "--",
            path,
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        const [entries, error, exitCode] = await Promise.all([
          new Response(tree.stdout).text(),
          new Response(tree.stderr).text(),
          tree.exited,
        ]);
        if (exitCode !== 0) throw new Error(error.trim() || "Project revision is unavailable");
        content = entries
          ? await readRepositoryFileAtRevision(repositoryURL, revision, path)
          : null;
      } else {
        content = await readForgeWorkspaceFile(repositoryURL, revision, path);
      }
    } catch (cause) {
      throw new SystemContractError(
        `Cannot read ${path} at ${revision.slice(0, 12)}: ${cause instanceof Error ? cause.message : "unknown error"}`,
      );
    }
    return content;
  }

  async function readWorkspaceContract(repositoryURL: string, revision: string) {
    const content = await readWorkspaceFile(repositoryURL, revision, ".kabiro/system.json");
    return content === null ? null : parseSystemContract(content);
  }

  return {
    async readWorkspaceConfiguration(
      repositoryURL: string,
      revision: string,
      actorTemplatePath: string,
    ) {
      const [systemContract, content] = await Promise.all([
        readWorkspaceContract(repositoryURL, revision),
        readWorkspaceFile(repositoryURL, revision, actorTemplatePath),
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
  const [row] = await database.db
    .select({
      handle: query<string | null>`${verificationModel.meta}->>'runnerJobHandle'`,
      runID: verificationModel.actionRunId,
      commit: verificationModel.commitSha,
      repository: project.repositoryUrl,
    })
    .from(verificationModel)
    .innerJoin(changeModel, eq(changeModel.id, verificationModel.changeId))
    .innerJoin(project, eq(project.id, changeModel.projectId))
    .where(eq(verificationModel.id, verificationID));
  if (!row) return undefined;
  const repository = boundForgeRepositoryFromURL(row.repository, forgeBinding);
  if (row.handle || !row.runID) return row.handle ?? undefined;
  const handle = await forge.verificationJobHandle(repository, Number(row.runID), row.commit);
  const [saved] = await database.db
    .update(verificationModel)
    .set({
      meta: query`${verificationModel.meta} || jsonb_build_object('runnerJobHandle', coalesce(${verificationModel.meta}->>'runnerJobHandle', ${handle}))`,
    })
    .where(
      and(
        eq(verificationModel.id, verificationID),
        eq(verificationModel.actionRunId, row.runID),
        eq(verificationModel.commitSha, row.commit),
        inArray(verificationModel.state, ["pending", "runner-starting", "running"]),
      ),
    )
    .returning({ handle: query<string | null>`${verificationModel.meta}->>'runnerJobHandle'` });
  if (!saved || saved.handle !== handle)
    throw new Error("Verification job authority changed before execution");
  return saved.handle;
}

type StatusExecution = {
  recover(): Promise<void>;
  get(): Promise<{ state: string }>;
};

function collectHealthyApps(hub: RuntimeHub, attemptID: string) {
  const apps = hub.appChannels(attemptID);
  return Object.fromEntries(
    hub
      .processes(attemptID)
      .filter((process) => process.state === "running" && apps.includes(process.name))
      .map((process) => [process.name, new Date().toISOString()]),
  );
}

const OBSERVED_PHASE_KIND: Record<string, "ready" | "failed" | "reconnecting"> = {
  ready: "ready",
  failed: "failed",
  stopped: "failed",
  disconnected: "reconnecting",
  reconnecting: "reconnecting",
};

function buildObservedAttemptUpdate(
  ready: boolean,
  kind: "ready" | "failed" | "reconnecting",
  healthy: Record<string, string>,
  failure: string | null,
) {
  return {
    state: ready
      ? ("ready" as const)
      : kind === "failed"
        ? ("failed" as const)
        : kind === "reconnecting"
          ? ("starting" as const)
          : runtimeAttempt.state,
    readyAt: ready ? query`coalesce(${runtimeAttempt.readyAt}, now())` : runtimeAttempt.readyAt,
    appReadyAt: ready
      ? query`${JSON.stringify(healthy)}::jsonb || ${runtimeAttempt.appReadyAt}`
      : runtimeAttempt.appReadyAt,
    failure,
    updatedAt: query`now()`,
  };
}

const RECONNECT_WAITING_MESSAGE = "Waiting for runtime connectors";

function resolveObservedFailure(
  ready: boolean,
  reconnecting: boolean,
  phase: string,
  observedState: string,
  error: string | undefined,
) {
  if (ready) return null;
  if (reconnecting && phase === "disconnected" && observedState === "ACTOR_STATE_RUNNING") {
    return RECONNECT_WAITING_MESSAGE;
  }
  if (error) return error;
  if (reconnecting) return RECONNECT_WAITING_MESSAGE;
  return `Native observation: ${observedState}; Connector ${phase}`;
}

export function createStatusObserver(
  database: Database,
  hub: RuntimeHub,
  execution: (attemptID: string) => Promise<StatusExecution>,
) {
  const reconnects = new Map<string, ReturnType<typeof setTimeout>>();

  function clearReconnect(attemptID: string) {
    const timer = reconnects.get(attemptID);
    if (timer) clearTimeout(timer);
    reconnects.delete(attemptID);
  }

  function observeReconnectLater(attemptID: string) {
    if (reconnects.has(attemptID)) return;
    const timer = setTimeout(() => {
      reconnects.delete(attemptID);
      void observe(attemptID, "disconnected", RECONNECT_WAITING_MESSAGE, false).catch(
        reportFailure("Runtime reconnect observation is unavailable"),
      );
    }, 15_000);
    timer.unref();
    reconnects.set(attemptID, timer);
  }

  async function observe(
    attemptID: string,
    phase: string,
    error: string | undefined,
    allowReconnectFollowUp: boolean,
  ) {
    const native = await execution(attemptID);
    // A retained Source Parent can finish its recorded pause without a Child,
    // a new Build grant, or a fresh native Resume.
    if (phase === "source-ready") return native.recover();
    const kind = OBSERVED_PHASE_KIND[phase];
    if (!kind) return;
    const reconnecting = kind === "reconnecting";
    if (reconnecting && hub.ready(attemptID)) return;
    const observed = await native.get();
    if (reconnecting && hub.ready(attemptID)) return;
    const ready =
      kind === "ready" && observed.state === "ACTOR_STATE_RUNNING" && hub.ready(attemptID);
    const healthy = ready ? collectHealthyApps(hub, attemptID) : {};
    const failure = resolveObservedFailure(ready, reconnecting, phase, observed.state, error);
    const changed = await database.db
      .update(runtimeAttempt)
      .set(buildObservedAttemptUpdate(ready, kind, healthy, failure))
      .where(
        and(eq(runtimeAttempt.id, attemptID), inArray(runtimeAttempt.state, ["starting", "ready"])),
      )
      .returning({ id: runtimeAttempt.id });
    if (changed.length !== 1) return;
    await notifyRuntimeAttemptById(database.db, attemptID);
    if (ready) {
      clearReconnect(attemptID);
      const activated = await database.db
        .update(changeModel)
        .set({ state: "active", version: query`${changeModel.version} + 1` })
        .where(and(eq(changeModel.runtimeAttemptId, attemptID), eq(changeModel.state, "starting")))
        .returning({ id: changeModel.id });
      for (const row of activated) await notifyChangeById(database.db, row.id);
    } else if (kind === "failed") {
      clearReconnect(attemptID);
    } else if (reconnecting && allowReconnectFollowUp && phase === "reconnecting") {
      observeReconnectLater(attemptID);
    }
  }

  async function status(attemptID: string, phase: string, error?: string) {
    return observe(attemptID, phase, error, true);
  }

  hub.onAppRunning((attemptID, app) => {
    void database.db
      .update(runtimeAttempt)
      .set({
        appReadyAt: query`jsonb_set(${runtimeAttempt.appReadyAt}, ARRAY[${app}]::text[], to_jsonb(now()::text))`,
      })
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          eq(runtimeAttempt.state, "ready"),
          query`NOT ${runtimeAttempt.appReadyAt} ? ${app}`,
        ),
      )
      .returning({ id: runtimeAttempt.id })
      .then((rows) =>
        rows.length > 0 ? notifyRuntimeAttemptById(database.db, attemptID) : undefined,
      )
      .catch(reportFailure("App readiness timestamp is unavailable"));
  });

  return { status, clearReconnect };
}

// The public inventory uses the driver's existing text timestamps/bigints.
// Keep one projection for saved list state and explicit native get observation.
const runtimeAttemptFields = {
  id: runtimeAttempt.id,
  projectId: runtimeAttempt.projectId,
  changeId: runtimeAttempt.changeId,
  workspaceId: runtimeAttempt.workspaceId,
  workspaceKind: developmentWorkspace.kind,
  ownerUserId: developmentWorkspace.ownerUserId,
  generation: query<string>`${runtimeAttempt.generation}::text`,
  revision: runtimeAttempt.revision,
  runtimeKind: query<
    RuntimeAttemptView["runtimeKind"]
  >`coalesce(${runtimeAttempt.isolatedKind}::text, ${developmentWorkspace.kind}::text)`,
  currentStaging: query<boolean>`coalesce((${project.stagingPreview}->>'runtimeAttemptId')::uuid = ${runtimeAttempt.id}, false)`,
  state: runtimeAttempt.state,
  failure: runtimeAttempt.failure,
  createdAt: query<string>`${runtimeAttempt.createdAt}`,
  updatedAt: query<string>`${runtimeAttempt.updatedAt}`,
  readyAt: query<string | null>`${runtimeAttempt.readyAt}`,
  appReadyAt: query<Record<string, string>>`${runtimeAttempt.appReadyAt}`,
};

async function observeRuntimeAttempt<Native extends { state: string }>(
  database: Database,
  observeNative: (attemptID: string) => Promise<Native>,
  attempt: RuntimeAttemptView,
) {
  const observation = await observeNative(attempt.id);
  if (observation.state === "ACTOR_STATE_CRASHED") {
    const [recorded] = await database.db
      .select({
        state: runtimeAttempt.state,
        failure: runtimeAttempt.failure,
        updatedAt: runtimeAttemptFields.updatedAt,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, attempt.id));
    if (!recorded) throw new Error("Recorded runtime outcome is unavailable");
    return { ...attempt, ...recorded, native: observation };
  }
  return { ...attempt, native: observation };
}

export async function getRuntimeAttempt<Native extends { state: string }>(
  database: Database,
  observeNative: (attemptID: string) => Promise<Native>,
  attemptID: string,
) {
  const [attempt] = await database.db
    .select(runtimeAttemptFields)
    .from(runtimeAttempt)
    .leftJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
    .leftJoin(project, eq(project.id, runtimeAttempt.projectId))
    .where(and(eq(runtimeAttempt.id, attemptID), ne(runtimeAttempt.state, "provisioning")));
  return attempt ? observeRuntimeAttempt(database, observeNative, attempt) : null;
}

export async function listRuntimeAttempts(
  database: Database,
  projectID: string | undefined,
  userID: string,
) {
  const history = alias(runtimeAttempt, "history_attempt");
  const historyOwner = query`coalesce(${history.workspaceId}::text, ${history.isolatedKind}::text || ':' || coalesce(${history.changeId}::text, ${history.projectId}::text))`;
  const attempts = await database.db
    .select(runtimeAttemptFields)
    .from(runtimeAttempt)
    .leftJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
    .leftJoin(project, eq(project.id, runtimeAttempt.projectId))
    .where(
      and(
        ne(runtimeAttempt.state, "provisioning"),
        projectID === undefined ? undefined : eq(runtimeAttempt.projectId, projectID),
        or(
          query`${developmentWorkspace.kind} IS DISTINCT FROM 'personal'`,
          eq(developmentWorkspace.ownerUserId, userID),
        ),
        or(
          exists(
            database.db
              .select({ id: accountAccess.userId })
              .from(accountAccess)
              .where(
                and(eq(accountAccess.userId, userID), isNotNull(accountAccess.administratorSince)),
              ),
          ),
          exists(
            database.db
              .select({ id: projectMembership.projectId })
              .from(projectMembership)
              .where(
                and(
                  eq(projectMembership.projectId, runtimeAttempt.projectId),
                  eq(projectMembership.userId, userID),
                ),
              ),
          ),
        ),
        projectID === undefined
          ? undefined
          : or(
              notInArray(runtimeAttempt.state, ["stopped", "failed"]),
              query<boolean>`(${project.stagingPreview}->>'runtimeAttemptId')::uuid = ${runtimeAttempt.id}`,
              inArray(
                runtimeAttempt.id,
                database.db
                  .selectDistinctOn([historyOwner], { id: history.id })
                  .from(history)
                  .where(and(eq(history.projectId, projectID), ne(history.state, "provisioning")))
                  .orderBy(historyOwner, desc(history.generation), desc(history.createdAt)),
              ),
            ),
      ),
    )
    .orderBy(desc(runtimeAttempt.createdAt));
  // Inventory reports saved Kabiro state, not current Actor liveness.
  // Keep it readable while the native API is unavailable. Explicit get()
  // and lifecycle commands still require the original native owner and
  // its live observation; recorded ready never supplies that authority.
  return [...attempts];
}

export async function readProcessOutput(database: Database, hub: RuntimeHub, attemptID: string) {
  const [attempt] = await database.db
    .select({ state: runtimeAttempt.state })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.id, attemptID));
  if (!attempt) throw new CommandError("not-found", "Runtime Attempt not found");
  if (!["starting", "ready"].includes(attempt.state))
    return { processes: [{ name: "app", state: attempt.state, output: "" }] };
  const processes = hub.processes(attemptID);
  return {
    processes: processes.length
      ? processes
      : [
          {
            name: "app",
            state: attempt.state === "ready" ? "running" : "starting",
            output: "",
          },
        ],
  };
}

type ProcessActionOptions = {
  beforeSend?: (send: () => void) => Promise<void>;
  waitForReady?: boolean;
  signal?: AbortSignal;
};

function resolveDeclaredAppForProcess(rawContract: unknown, process: string) {
  const contract = parseSystemContract(JSON.stringify(rawContract));
  const matched = contract.apps.find(
    (item) => (item.id === contract.primaryApp ? "app" : `app-${item.id}`) === process,
  );
  if (!matched) throw new Error("Declared App readiness is unavailable");
  return matched;
}

function wrapBeforeSend(options: ProcessActionOptions | undefined) {
  if (!options) return undefined;
  return async (send: () => void) => {
    const forward = () => {
      options.signal?.throwIfAborted();
      send();
    };
    if (options.beforeSend) await options.beforeSend(forward);
    else forward();
  };
}

function assertProcessHealthPrerequisites(hub: RuntimeHub, attemptID: string, process: string) {
  if (!hub.hasAppChannel(attemptID, process) || !hub.connected(attemptID))
    throw new CommandError("unavailable", "App readiness lost its Runtime Attempt");
  const stopped = hub
    .processes(attemptID)
    .some((item) => item.name === process && ["failed", "stopped"].includes(item.state));
  if (stopped) throw new CommandError("unavailable", "Declared App stopped before readiness");
}

async function waitForDeclaredAppReadiness(
  hub: RuntimeHub,
  attemptID: string,
  process: string,
  healthPath: string,
  options?: ProcessActionOptions,
) {
  // Use the original admitted channel and Connector readiness semantics:
  // declared health path, elapsed lifecycle window and read-only retries.
  // A running process or an old app_ready_at projection is not HTTP health.
  const deadline = performance.now() + nativeLifecycleWindowMS;
  for (;;) {
    options?.signal?.throwIfAborted();
    assertProcessHealthPrerequisites(hub, attemptID, process);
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
        options?.beforeSend,
      );
      await response.body?.cancel();
      if (response.status >= 200 && response.status < 400) return;
    } catch (cause) {
      options?.signal?.throwIfAborted();
      if (cause instanceof CommandError) throw cause;
      // Only health reads repeat. An unknown process-operation result
      // exits above, without dispatching another restart.
    }
    await Bun.sleep(Math.min(250, Math.max(0, deadline - performance.now())));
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
  const [attempt] = await database.db
    .select({
      ready: query<boolean>`${runtimeAttempt.state} = 'ready'`,
      development: isNotNull(runtimeAttempt.workspaceId),
      contract: query<unknown>`${runtimeAttempt.provisionIntent}->'systemContract'`,
    })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.id, attemptID));
  if (!attempt?.ready || !attempt.development)
    throw new Error("Development Workspace is not ready");
  if (!hub.hasAppChannel(attemptID, process))
    throw new Error("Declared App process does not exist");
  const app =
    options?.waitForReady && action !== "stop"
      ? resolveDeclaredAppForProcess(attempt.contract, process)
      : undefined;
  options?.signal?.throwIfAborted();
  await hub.childRequest(
    attemptID,
    { operationId: crypto.randomUUID(), action: `process-${action}`, process },
    wrapBeforeSend(options),
  );
  if (app) await waitForDeclaredAppReadiness(hub, attemptID, process, app.healthPath, options);
  return readProcessOutput(database, hub, attemptID);
}

export async function closeWorkspaceTerminal(
  database: Database,
  hub: RuntimeHub,
  attemptID: string,
  terminalID: string,
) {
  const [attempt] = await database.db
    .select({
      ready: eq(runtimeAttempt.state, "ready"),
      development: isNotNull(runtimeAttempt.workspaceId),
    })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.id, attemptID));
  if (!attempt?.ready || !attempt.development)
    throw new Error("Development Workspace is not ready");
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(terminalID)) throw new Error("Terminal session is invalid");
  await hub.childOperation(attemptID, {
    operationId: crypto.randomUUID(),
    action: "terminal-close",
    terminalId: terminalID,
  });
  return { closed: true };
}
