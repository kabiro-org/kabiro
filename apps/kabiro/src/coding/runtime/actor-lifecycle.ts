import { and, eq, sql as expression, isNotNull } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { workspace, workspaceCodingSession } from "#db/schema";
import { resolveActorEgressRules, runtimeConnectorToken } from "#domain/runtime";
import { requireStoppedAgentInputsIn } from "../../agents/agent/api";
import {
  captureComputeRevision,
  observeActiveActor,
  reserveComputeSlot,
  trackActiveActor,
  untrackActiveActor,
} from "../../platform/usage/policy";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import type { RuntimeAttempt } from "./contracts";
import type { RuntimeHub } from "./hub";
import {
  cachedPersistentControl,
  configuredSubstrateInstallation,
  type SubstrateInstallationConfiguration,
  trackNativeOperation,
} from "./substrate-config";
import {
  isNativeActor,
  type NativeActor,
  PASSIVE_RPC_TIMEOUT_MS,
  type SubstrateControl,
  SubstrateRPCError,
} from "./substrate-control";
import { substrateActorSelector } from "./substrate-template";

export const WORKSPACE_SUMMARY_COLUMNS = {
  id: workspace.id,
  projectID: workspace.projectId,
  ownerUserID: workspace.ownerUserId,
  ticketID: workspace.ticketId,
  branch: workspace.branch,
  kind: workspace.kind,
  revision: workspace.revision,
  atespace: workspace.atespace,
  actorName: workspace.actorName,
  actorUID: workspace.actorUid,
  createdAt: workspace.createdAt,
  updatedAt: workspace.updatedAt,
};
export const WORKSPACE_COLUMNS = { ...WORKSPACE_SUMMARY_COLUMNS, spec: workspace.spec };
export const selectWorkspace = async (db: DbExecutor, id: string) =>
  (await db.select(WORKSPACE_COLUMNS).from(workspace).where(eq(workspace.id, id)))[0] ?? null;
export type WorkspaceActorRow = NonNullable<Awaited<ReturnType<typeof selectWorkspace>>>;
export type WorkspaceSummaryRow = Omit<WorkspaceActorRow, "spec">;
const refOfActor = (row: { atespace: string; actorName: string }) => ({
  atespace: row.atespace,
  name: row.actorName,
});

function computeState(actor: NativeActor | null | undefined): RuntimeAttempt["state"] {
  if (actor === undefined) return "unknown";
  if (!actor) return "stopped";
  switch (actor.status.state) {
    case "ACTOR_STATE_RUNNING":
      return "ready";
    case "ACTOR_STATE_SUSPENDED":
      return "paused";
    case "ACTOR_STATE_CRASHED":
    case "ACTOR_STATE_FAILED":
      return "failed";
    case "ACTOR_STATE_STOPPED":
    case "ACTOR_STATE_SUCCEEDED":
      return "stopped";
    default:
      return "starting";
  }
}

function toRuntimeAttempt(
  row: WorkspaceSummaryRow,
  actor?: NativeActor | null,
  currentStaging?: boolean,
  connected = false,
): RuntimeAttempt {
  return {
    id: row.id,
    workspaceId: row.id,
    projectId: row.projectID,
    runtimeKind: row.kind,
    ...((row.kind === "personal" || row.kind === "ticket") && { workspaceKind: row.kind }),
    ...(row.ticketID && { changeId: row.ticketID }),
    ...(row.ownerUserID && { ownerUserId: row.ownerUserID }),
    revision: row.revision,
    ...(currentStaging !== undefined && { currentStaging }),
    state: computeState(actor),
    connected,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(actor?.status.crash?.message && { failure: actor.status.crash.message }),
    ...(actor && {
      native: {
        engine: "substrate" as const,
        state: actor.status.state,
        actorUID: actor.metadata.uid,
        version: actor.metadata.version,
      },
    }),
  };
}

function workspaceActor(row: WorkspaceSummaryRow, actor: NativeActor | null) {
  if (row.actorUID && actor && actor.metadata.uid !== row.actorUID)
    throw new CommandError("unavailable", "The original native Actor is no longer available.");
  return actor;
}

function isActiveActorState(actor: NativeActor | null) {
  return Boolean(
    actor &&
      [
        "ACTOR_STATE_CREATING",
        "ACTOR_STATE_STARTING",
        "ACTOR_STATE_RUNNING",
        "ACTOR_STATE_RESUMING",
        "ACTOR_STATE_SUSPENDING",
      ].includes(actor.status.state),
  );
}

function trackWorkspaceActor(row: WorkspaceSummaryRow, actor: NativeActor | null) {
  if (isActiveActorState(actor)) trackActiveActor(row.projectID, row.atespace, row.actorName);
  else untrackActiveActor(row.atespace, row.actorName);
}

function observeWorkspaceActor(
  row: WorkspaceSummaryRow,
  actor: NativeActor | null,
  observedAt: number,
) {
  observeActiveActor(
    row.projectID,
    row.atespace,
    row.actorName,
    isActiveActorState(actor),
    observedAt,
  );
}

async function readWorkspaceActor(
  row: WorkspaceActorRow,
  client: Pick<SubstrateControl, "getActor">,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const observedAt = captureComputeRevision();
  const deadline = AbortSignal.timeout(PASSIVE_RPC_TIMEOUT_MS);
  try {
    const actor = workspaceActor(
      row,
      await client.getActor(refOfActor(row), {
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        timeoutMs: PASSIVE_RPC_TIMEOUT_MS,
      }),
    );
    observeWorkspaceActor(row, actor, observedAt);
    return actor;
  } catch (cause) {
    if (!row.actorUID && cause instanceof SubstrateRPCError && cause.code === "PermissionDenied")
      return null;
    throw cause;
  }
}

// Shared Actor commands, not a second lifecycle authority. Each command reads Substrate.
export async function readWorkspaceCompute(
  db: DbExecutor,
  id: string,
  control?: Pick<SubstrateControl, "getActor">,
  signal?: AbortSignal,
) {
  const row = await selectWorkspace(db, id);
  if (!row) return null;
  return observeWorkspaceCompute(row, control, signal);
}

export async function observeWorkspaceCompute(
  row: WorkspaceActorRow,
  control?: Pick<SubstrateControl, "getActor">,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const configuration = configuredSubstrateInstallation();
  const client =
    control ?? (configuration ? cachedPersistentControl(configuration.connection) : null);
  const actor = client
    ? await readWorkspaceActor(row, client, signal).catch(() => undefined)
    : undefined;
  signal?.throwIfAborted();
  return toRuntimeAttempt(row, actor);
}

export type RequestActorLister = Pick<SubstrateControl, "listActors">;

export function createRequestScopedActorLister(
  control?: RequestActorLister | null,
): RequestActorLister | undefined {
  const configuration = configuredSubstrateInstallation();
  const base =
    control ?? (configuration ? cachedPersistentControl(configuration.connection) : null);
  if (!base) return undefined;
  const inflight = new Map<string, Promise<NativeActor[]>>();
  return {
    listActors(atespace, options) {
      let pending = inflight.get(atespace);
      if (!pending) {
        pending = base.listActors(atespace, options);
        inflight.set(atespace, pending);
      }
      return pending;
    },
  };
}

export async function observeWorkspaceComputes(
  rows: readonly WorkspaceSummaryRow[],
  control?: Pick<SubstrateControl, "listActors">,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const configuration = configuredSubstrateInstallation();
  const client =
    control ?? (configuration ? cachedPersistentControl(configuration.connection) : null);
  const observedAt = captureComputeRevision();
  const deadline = AbortSignal.timeout(PASSIVE_RPC_TIMEOUT_MS);
  const observationSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const actorsByAtespace = new Map<string, Map<string, NativeActor> | undefined>();
  if (client)
    await runBounded([...new Set(rows.map((row) => row.atespace))], 4, async (atespace) => {
      actorsByAtespace.set(
        atespace,
        await client
          .listActors(atespace, { signal: observationSignal, timeoutMs: PASSIVE_RPC_TIMEOUT_MS })
          .then((actors) => new Map(actors.map((actor) => [actor.metadata.name, actor])))
          .catch(() => undefined),
      );
    });
  signal?.throwIfAborted();
  return new Map(
    rows.map((row) => {
      const actors = actorsByAtespace.get(row.atespace);
      const actor = actors?.get(row.actorName);
      let observed: NativeActor | null | undefined;
      try {
        observed = actors === undefined ? undefined : workspaceActor(row, actor ?? null);
      } catch {
        observed = undefined;
      }
      if (observed !== undefined) observeWorkspaceActor(row, observed, observedAt);
      return [row.id, toRuntimeAttempt(row, observed)];
    }),
  );
}

export function createNativeActorLifecycle(
  editor: SubstrateControl,
  owner: SubstrateControl,
  installation: SubstrateInstallationConfiguration,
) {
  const observed = (reply: unknown) => {
    if (!isNativeActor(reply)) throw new Error("Substrate returned no Actor");
    return reply;
  };
  const get = async (ref: { atespace: string; name: string }) => {
    const actor = await editor.getActor(ref);
    return actor ? observed(actor) : null;
  };
  const wrapCapacityError = (cause: unknown): never => {
    if (cause instanceof SubstrateRPCError && cause.code === "ResourceExhausted") {
      throw new CommandError(
        "unavailable",
        "No runtime worker currently has enough free CPU or memory to start this Workspace. Pause an idle workspace and try again.",
      );
    }
    throw cause;
  };
  const activate = async (ref: { atespace: string; name: string }, actor: NativeActor) => {
    if (actor.status?.state === "ACTOR_STATE_SUSPENDED") {
      const uid = actor.metadata.uid;
      actor = observed(
        await trackNativeOperation(editor.resumeActor(ref)).catch(wrapCapacityError),
      );
      if (actor.metadata.uid !== uid)
        throw new CommandError("unavailable", "The original native Actor is no longer available.");
    }
    if (actor.status?.state === "ACTOR_STATE_CRASHED")
      throw new CommandError(
        "unavailable",
        actor.status?.crash?.message ?? "Native Actor crashed.",
      );
    return actor;
  };
  const ensuredAtespaces = new Set<string>();
  return {
    get,
    activate,
    async create(
      ref: { atespace: string; name: string },
      template: { metadata: { name: string } } & Record<string, unknown>,
      selector: Record<string, string>,
      signal?: AbortSignal,
    ) {
      const opts = signal ? { signal } : undefined;
      const spaceKey = `${ref.atespace}\0${installation.editorPrincipal}`;
      if (!ensuredAtespaces.has(spaceKey)) {
        await owner.ensureAtespace(ref.atespace, installation.editorPrincipal, opts);
        if (ensuredAtespaces.size >= 256) ensuredAtespaces.clear();
        ensuredAtespaces.add(spaceKey);
      }
      try {
        await editor.ensureActorTemplateExists(template, opts);
      } catch (cause) {
        if (
          cause instanceof SubstrateRPCError &&
          (cause.code === "NotFound" || cause.code === "PermissionDenied")
        ) {
          ensuredAtespaces.delete(spaceKey);
          await owner.ensureAtespace(ref.atespace, installation.editorPrincipal, opts);
          ensuredAtespaces.add(spaceKey);
          await editor.ensureActorTemplateExists(template, opts);
        } else {
          throw cause;
        }
      }
      return observed(
        await trackNativeOperation(
          editor.ensureActor(
            ref,
            {
              metadata: ref,
              actorTemplate: { atespace: ref.atespace, name: template.metadata.name },
              workerSelector: { matchLabels: selector },
            },
            opts,
          ),
        ).catch(wrapCapacityError),
      );
    },
    async suspend(ref: { atespace: string; name: string }) {
      const actor = observed(await trackNativeOperation(editor.suspendActor(ref)));
      untrackActiveActor(ref.atespace, ref.name);
      return actor;
    },
    async destroy(ref: { atespace: string; name: string }) {
      if (!(await trackNativeOperation(editor.deleteActor(ref, { throwOnError: true }))))
        throw new Error("Substrate Actor deletion was not confirmed");
      untrackActiveActor(ref.atespace, ref.name);
      return true;
    },
  };
}

export function createActorLifecycle(deps: {
  database: ReturnType<typeof createDatabase>;
  hub: RuntimeHub;
  secret: string;
  installation: SubstrateInstallationConfiguration;
  editor: SubstrateControl;
  owner: SubstrateControl;
}) {
  const { database, hub, secret, installation, editor, owner } = deps;
  const native = createNativeActorLifecycle(editor, owner, installation);
  const readActor = (row: WorkspaceActorRow) => readWorkspaceActor(row, editor);
  async function rememberActor(db: DbExecutor, row: WorkspaceActorRow, actor: NativeActor) {
    if (row.actorUID === actor.metadata.uid) return row;
    const [updated] = await db
      .update(workspace)
      .set({ actorUid: actor.metadata.uid, updatedAt: expression`now()` })
      .where(and(eq(workspace.id, row.id), eq(workspace.actorName, row.actorName)))
      .returning(WORKSPACE_COLUMNS);
    if (!updated) throw new Error("Workspace disappeared");
    await notifyRuntimeAttemptById(db, row.id);
    return updated;
  }
  const ensuredEgress = new Map<string, string>();
  async function ensureEgress(
    row: WorkspaceActorRow,
    actorUID: string,
    configuration = installation,
  ) {
    const endpoint = new URL(configuration.connectorURL);
    const rules = resolveActorEgressRules({
      connectorHost: endpoint.hostname,
      connectorPort: Number(endpoint.port || 443),
      egressHosts: configuration.egressHosts,
      openRegistryEgress: configuration.openRegistryEgress,
      isolated: row.kind === "publication",
    });
    const key = `${row.atespace}/${row.actorName}/${actorUID}`;
    const sig = JSON.stringify(rules);
    if (ensuredEgress.get(key) === sig) return;
    await editor.ensureActorEgressPolicy(refOfActor(row), rules);
    if (ensuredEgress.size >= 512) ensuredEgress.clear();
    ensuredEgress.set(key, sig);
  }
  const forgetEgress = (row: WorkspaceActorRow) => {
    const prefix = `${row.atespace}/${row.actorName}/`;
    for (const k of ensuredEgress.keys()) if (k.startsWith(prefix)) ensuredEgress.delete(k);
  };
  const clearPersonalAdmissionsIn = (db: DbExecutor, row: WorkspaceActorRow) =>
    row.kind === "personal"
      ? db
          .update(workspaceCodingSession)
          .set({ admission: null, updatedAt: expression`now()` })
          .where(
            and(
              eq(workspaceCodingSession.workspaceId, row.id),
              isNotNull(workspaceCodingSession.admission),
            ),
          )
      : Promise.resolve();
  async function stopIn(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.kind === "personal" || row.kind === "ticket") {
      if (row.ticketID) await requireStoppedAgentInputsIn(db, row.id);
      await clearPersonalAdmissionsIn(db, row);
      if (await readActor(row)) await native.suspend(refOfActor(row));
      untrackActiveActor(row.atespace, row.actorName);
      forgetEgress(row);
    } else {
      await native.destroy(refOfActor(row));
      forgetEgress(row);
      await db
        .update(workspace)
        .set({ actorUid: null, updatedAt: expression`now()` })
        .where(and(eq(workspace.id, row.id), eq(workspace.actorName, row.actorName)));
    }
    hub.revoke(row.id);
    await notifyRuntimeAttemptById(db, row.id);
    return row;
  }
  async function retireIn(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.kind !== "ticket") return;
    if (row.ticketID) await requireStoppedAgentInputsIn(db, row.id);
    try {
      await native.destroy(refOfActor(row));
    } finally {
      forgetEgress(row);
      hub.revoke(row.id);
    }
    await db
      .update(workspace)
      .set({ actorUid: null, updatedAt: expression`now()` })
      .where(and(eq(workspace.id, row.id), eq(workspace.actorName, row.actorName)));
    await notifyRuntimeAttemptById(db, row.id);
  }
  async function destroyAnyIn(db: DbExecutor, row: WorkspaceActorRow) {
    await clearPersonalAdmissionsIn(db, row);
    try {
      await native.destroy(refOfActor(row));
    } finally {
      forgetEgress(row);
      hub.revoke(row.id);
    }
    await db
      .update(workspace)
      .set({ actorUid: null, updatedAt: expression`now()` })
      .where(and(eq(workspace.id, row.id), eq(workspace.actorName, row.actorName)));
  }
  async function destroyForRebuildIn(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.kind !== "ticket" && row.kind !== "personal") return;
    if (row.ticketID) await requireStoppedAgentInputsIn(db, row.id);
    await destroyAnyIn(db, row);
    await notifyRuntimeAttemptById(db, row.id);
  }
  const single = <T>(id: string, op: () => Promise<T>) =>
    withRuntimeSingleflight(`runtime:${id}`, op);
  const allow = (row: WorkspaceActorRow, actor: NativeActor) => {
    const token = runtimeConnectorToken(secret, row.id);
    hub.allow(row.id, actor.metadata.uid, {
      token,
      atespace: row.atespace,
      actorName: row.actorName,
      ...(actor.status.assignedNode?.startsWith("http://127.0.0.1:")
        ? { listenURL: actor.status.assignedNode }
        : {}),
    });
    hub.connect(row.id);
  };
  async function activateRow(
    db: DbExecutor,
    row: WorkspaceActorRow,
    actor: NativeActor | null,
    configuration = installation,
  ) {
    if (!actor)
      throw new CommandError("unavailable", "The original native Actor is no longer available.");
    workspaceActor(row, actor);
    await ensureEgress(row, actor.metadata.uid, configuration);
    const slot =
      actor.status.state === "ACTOR_STATE_SUSPENDED"
        ? await reserveComputeSlot(db, row.projectID, row.actorName)
        : null;
    let activated: NativeActor;
    try {
      activated = await native.activate(refOfActor(row), actor);
      trackWorkspaceActor(row, activated);
    } finally {
      slot?.release();
    }
    allow(row, activated);
    return { row: await rememberActor(db, row, activated), actor: activated };
  }
  const suspendIn = async (db: DbExecutor, row: WorkspaceActorRow) => {
    if (row.ticketID) await requireStoppedAgentInputsIn(db, row.id);
    const paused = await native.suspend(refOfActor(row));
    forgetEgress(row);
    hub.revoke(row.id);
    await notifyRuntimeAttemptById(db, row.id);
    return toRuntimeAttempt(row, paused, undefined, false);
  };
  return {
    readActor,
    attach: allow,
    async get(id: string) {
      const row = await selectWorkspace(database.db, id);
      if (!row) return null;
      const observed = await observeWorkspaceCompute(row, editor);
      return { ...observed, connected: hub.connected(id) };
    },
    async observe(row: WorkspaceActorRow) {
      const observed = await observeWorkspaceCompute(row, editor);
      return { ...observed, connected: hub.connected(row.id) };
    },
    async getMany(rows: readonly WorkspaceSummaryRow[], actorControl?: RequestActorLister) {
      const observed = await observeWorkspaceComputes(rows, actorControl ?? editor);
      return new Map(
        rows.map((row) => [
          row.id,
          {
            ...(observed.get(row.id) ?? toRuntimeAttempt(row, undefined)),
            connected: hub.connected(row.id),
          },
        ]),
      );
    },
    lockOwner: <T>(id: string, op: (db: DbExecutor) => Promise<T>) =>
      single(id, () => op(database.db)),
    loadWorkspace: async (db: DbExecutor, id: string) => {
      const row = await selectWorkspace(db, id);
      if (!row) throw new CommandError("not-found", "Workspace not found.");
      return row;
    },
    async ensureRunningRow(
      db: DbExecutor,
      row: WorkspaceActorRow,
      template?: { metadata: { name: string } } & Record<string, unknown>,
      currentStaging?: boolean,
      configuration = installation,
      observedActor?: NativeActor | null,
    ) {
      let actor =
        observedActor !== undefined
          ? observedActor
          : !row.actorUID && template
            ? null
            : await readActor(row);
      if (!actor && row.actorUID)
        throw new CommandError("unavailable", "The original native Actor is no longer available.");
      if (!actor) {
        if (!template)
          throw new CommandError(
            "unavailable",
            "ActorTemplate is required to create this Workspace.",
          );
        const slot = await reserveComputeSlot(db, row.projectID, row.actorName);
        try {
          actor = await native.create(
            refOfActor(row),
            template,
            configuration.workerSelector ?? substrateActorSelector(secret, row.id),
          );
          trackWorkspaceActor(row, actor);
        } finally {
          slot.release();
        }
      }
      row = await rememberActor(db, row, actor);
      ({ row, actor } = await activateRow(db, row, actor, configuration));
      return toRuntimeAttempt(row, actor, currentStaging, hub.connected(row.id));
    },
    resume(id: string) {
      return single(id, async () => {
        const row = await selectWorkspace(database.db, id);
        if (!row) throw new CommandError("not-found", "Workspace not found.");
        const activated = await activateRow(database.db, row, await readActor(row));
        return toRuntimeAttempt(activated.row, activated.actor, undefined, hub.connected(id));
      });
    },
    stopIn,
    retireIn,
    destroyAnyIn,
    destroyForRebuildIn,
    suspendIn,
    pause(id: string) {
      return single(id, async () => {
        const row = await selectWorkspace(database.db, id);
        if (!row) throw new CommandError("not-found", "Workspace not found.");
        return suspendIn(database.db, row);
      });
    },
  };
}
