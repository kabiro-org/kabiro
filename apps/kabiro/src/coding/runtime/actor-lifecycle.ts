import { and, eq, sql as expression, inArray, isNull, ne, or, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { type WorkspaceSpec, workspace } from "#db/schema";
import {
  hashConnectorToken,
  resolveActorEgressRules,
  runtimeConnectorToken,
} from "#domain/runtime";
import { activeRuns } from "../../agents/active-runs";
import { requireStoppedAgentInputsIn } from "../../agents/agent/api";
import { CommandError } from "../../shared/command-error";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import type { RuntimeAttempt } from "./contracts";
import type { RuntimeHub } from "./hub";
import { type SubstrateInstallationConfiguration, trackNativeOperation } from "./substrate-config";
import {
  isNativeActor,
  isSubstrateRPCError,
  type NativeActor,
  type SubstrateControl,
} from "./substrate-control";
import { substrateActorSelector } from "./substrate-template";

const STAGING_CAPACITY_FAILURE =
  "Staging could not start because native execution capacity was exhausted. Its original resources are retained; stop them before explicitly retrying.";
const SUSPENDABLE_STATES = new Set([
  "ACTOR_STATE_RUNNING",
  "ACTOR_STATE_SUSPENDED",
  "ACTOR_STATE_SUSPENDING",
]);

export const WORKSPACE_COLUMNS = {
  id: workspace.id,
  projectID: workspace.projectId,
  kind: workspace.kind,
  ownerUserID: workspace.ownerUserId,
  ticketID: workspace.ticketId,
  branch: workspace.branch,
  revision: workspace.revision,
  state: workspace.state,
  failure: workspace.failure,
  atespace: workspace.atespace,
  actorName: workspace.actorName,
  actorUID: workspace.actorUid,
  spec: workspace.spec,
  createdAt: workspace.createdAt,
  updatedAt: workspace.updatedAt,
  readyAt: workspace.readyAt,
};

export const selectWorkspace = async (db: DbExecutor, id: string) =>
  (await db.select(WORKSPACE_COLUMNS).from(workspace).where(eq(workspace.id, id)))[0] ?? null;
export type WorkspaceActorRow = NonNullable<Awaited<ReturnType<typeof selectWorkspace>>>;

const substrateActorView = (actor: {
  metadata: { uid: string; version: string };
  status: { state: string };
}) => ({
  engine: "substrate" as const,
  actorUID: actor.metadata.uid,
  state: actor.status.state,
  version: actor.metadata.version,
});

export function toRuntimeAttempt(
  row: WorkspaceActorRow,
  native?: { engine: "substrate"; state: string; actorUID?: string; version?: string },
  currentStaging?: boolean,
): RuntimeAttempt {
  return {
    id: row.id,
    projectId: row.projectID,
    workspaceId: row.id,
    runtimeKind: row.kind,
    ...(currentStaging !== undefined ? { currentStaging } : {}),
    state: row.state,
    ...(row.ticketID ? { changeId: row.ticketID } : {}),
    ...(row.kind === "personal" || row.kind === "ticket" ? { workspaceKind: row.kind } : {}),
    ...(row.ownerUserID ? { ownerUserId: row.ownerUserID } : {}),
    ...(row.revision ? { revision: row.revision } : {}),
    ...(row.failure ? { failure: row.failure } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.readyAt ? { readyAt: row.readyAt.toISOString() } : {}),
    ...(native ? { native } : {}),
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
  const refOf = (r: { atespace: string; actorName: string }) => ({
    atespace: r.atespace,
    name: r.actorName,
  });
  const lockOwner = <T>(id: string, fn: (db: DbExecutor) => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`runtime:${id}`, () => fn(database.db)));
  const loadWorkspace = async (db: DbExecutor, id: string) => {
    const row = await selectWorkspace(db, id);
    if (!row) throw new CommandError("not-found", "Workspace not found");
    return row;
  };
  const updateWorkspace = async (
    db: DbExecutor,
    id: string,
    values: PgUpdateSetSource<typeof workspace>,
    where?: SQL,
  ): Promise<WorkspaceActorRow | undefined> => {
    const [updated] = await db
      .update(workspace)
      .set(values)
      .where(and(eq(workspace.id, id), where))
      .returning(WORKSPACE_COLUMNS);
    if (updated) await notifyRuntimeAttemptById(db, id);
    return updated;
  };

  const allow = (
    row: Pick<WorkspaceActorRow, "id" | "atespace" | "actorName">,
    actor: Pick<NativeActor, "metadata" | "status">,
    connectNow = false,
  ) => {
    const token = runtimeConnectorToken(secret, row.id);
    const listenURL = actor.status.assignedNode?.startsWith("http://127.0.0.1:")
      ? actor.status.assignedNode
      : undefined;
    hub.allow(row.id, hashConnectorToken(token), actor.metadata.uid, {
      token,
      atespace: row.atespace,
      actorName: row.actorName,
      ...(listenURL ? { listenURL } : {}),
    });
    if (connectNow) hub.connect(row.id);
  };

  const ensureEgress = (
    ref: { atespace: string; name: string },
    spec: WorkspaceSpec | null,
    readyAt: Date | null,
    isolated = false,
  ) => {
    if (readyAt != null) return Promise.resolve();
    const u = new URL(spec?.connectorURL ?? installation.connectorURL);
    return editor.ensureActorEgressPolicy(
      ref,
      resolveActorEgressRules({
        connectorHost: u.hostname,
        connectorPort: Number(u.port || 443),
        egressHosts: spec?.egressHosts ?? installation.egressHosts,
        openRegistryEgress: spec?.openRegistryEgress ?? installation.openRegistryEgress,
        isolated,
      }),
    );
  };

  async function remember(
    db: DbExecutor,
    row: WorkspaceActorRow,
    value: unknown,
  ): Promise<NativeActor> {
    if (!isNativeActor(value)) throw new Error("Native Actor response is invalid");
    if (!row.actorUID) {
      await db
        .update(workspace)
        .set({ actorUid: value.metadata.uid })
        .where(and(eq(workspace.id, row.id), isNull(workspace.actorUid)));
    }
    return value;
  }

  async function observe(db: DbExecutor, row: WorkspaceActorRow): Promise<NativeActor> {
    const value = await editor.getActor(refOf(row));
    if (!value) throw new Error("Original native Actor not observed");
    return remember(db, row, value);
  }

  async function recordCrash(
    db: DbExecutor,
    row: WorkspaceActorRow,
    actor: NativeActor,
  ): Promise<WorkspaceActorRow> {
    if (actor.status.state !== "ACTOR_STATE_CRASHED") return row;
    const failure =
      actor.status.crash?.message === "killed for exceeding its memory limit"
        ? "Native execution exceeded its memory limit. Its latest filesystem state is not a confirmed recovery point; retained resources were not reverted or replaced."
        : "Native execution crashed. A pending snapshot is not a confirmed recovery point; retained resources were not reverted or replaced.";
    return (
      (await updateWorkspace(
        db,
        row.id,
        { state: "failed", failure, updatedAt: expression`now()` },
        and(
          inArray(workspace.state, ["starting", "ready", "paused", "failed"]),
          or(
            ne(workspace.state, "failed"),
            expression`${workspace.failure} IS DISTINCT FROM ${failure}`,
          ),
        ),
      )) ?? { ...row, state: "failed", failure }
    );
  }

  async function handleResumeFailure(
    db: DbExecutor,
    row: WorkspaceActorRow,
    cause: unknown,
    canWait: boolean,
  ): Promise<never> {
    if (isSubstrateRPCError(cause, "ResourceExhausted")) {
      const failure =
        row.kind === "staging"
          ? STAGING_CAPACITY_FAILURE
          : "Compute capacity is currently full. Wait for an idle workspace to pause or lower the project compute tier in Usage & limits, then retry.";
      await updateWorkspace(
        db,
        row.id,
        { state: "failed", failure, updatedAt: expression`now()` },
        and(eq(workspace.state, "starting"), isNull(workspace.readyAt)),
      ).catch(() => {});
      if (canWait) throw new CommandError("unavailable", failure);
    }
    const cur = await editor.getActor(refOf(row)).catch(() => null);
    if (cur?.status.state === "ACTOR_STATE_CRASHED")
      await recordCrash(db, row, await remember(db, row, cur));
    throw cause;
  }

  async function resumeActor(
    db: DbExecutor,
    row: WorkspaceActorRow,
    before: NativeActor,
    hasUser: boolean,
    egressEnsured = false,
  ) {
    const state = before.status.state;
    if (state === "ACTOR_STATE_RUNNING" || (state === "ACTOR_STATE_RESUMING" && !hasUser)) {
      allow(row, before, true);
      return { actor: before, row };
    }
    if (state === "ACTOR_STATE_CRASHED") await recordCrash(db, row, before);
    if (state !== "ACTOR_STATE_SUSPENDED" && state !== "ACTOR_STATE_RESUMING")
      throw new CommandError(
        "unavailable",
        "Native Actor is not suspended; cannot resume right now",
      );
    if (!egressEnsured) await ensureEgress(refOf(row), row.spec, row.readyAt);
    let current = row;
    if (state === "ACTOR_STATE_SUSPENDED")
      current = (await updateWorkspace(
        db,
        row.id,
        { state: "starting", failure: null, updatedAt: expression`now()` },
        ne(workspace.state, "stopped"),
      )) ?? { ...row, state: "starting", failure: null };
    allow(current, before);
    let res: NativeActor | null;
    try {
      res = await editor.resumeActor(refOf(current));
    } catch (cause) {
      return await handleResumeFailure(db, current, cause, hasUser && current.kind !== "staging");
    }
    const observed = res ? await remember(db, current, res) : await observe(db, current);
    current = await recordCrash(db, current, observed);
    if (observed.status.state !== "ACTOR_STATE_CRASHED") allow(current, observed, true);
    return { actor: observed, row: current };
  }

  async function suspendIn(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.state === "stopped") throw new Error("Native Actor is stopped");
    const before = await observe(db, row);
    if (!SUSPENDABLE_STATES.has(before.status.state))
      throw new CommandError(
        "unavailable",
        "Native pause outcome is unsettled; no operation was repeated",
      );
    if (
      before.status.state === "ACTOR_STATE_RUNNING" &&
      row.kind === "ticket" &&
      row.ticketID &&
      activeRuns.byTicket(row.ticketID)
    )
      throw new CommandError(
        "conflict",
        "Stop Coding before pausing this Workspace. File access may resume compute, never AI work.",
      );
    hub.suspend(row.id);
    const returned =
      before.status.state === "ACTOR_STATE_SUSPENDED"
        ? before
        : await editor.suspendActor(refOf(row), "DURABILITY_MODE_ASYNCHRONOUS");
    if (returned?.status.state !== "ACTOR_STATE_SUSPENDED")
      throw new Error("Original native Actor is not suspended");
    hub.revoke(row.id);
    const saved = await updateWorkspace(
      db,
      row.id,
      {
        state: "paused",
        failure: expression`CASE WHEN ${workspace.readyAt} IS NULL THEN ${workspace.failure} ELSE NULL END`,
        updatedAt: expression`now()`,
      },
      ne(workspace.state, "stopped"),
    );
    return toRuntimeAttempt(saved ?? { ...row, state: "paused" }, substrateActorView(returned));
  }

  async function stopIn(
    db: DbExecutor,
    row: WorkspaceActorRow,
    replacingFailed = false,
  ): Promise<WorkspaceActorRow> {
    if (row.state === "stopped") return row;
    if (row.kind !== "staging" && !replacingFailed) await requireStoppedAgentInputsIn(db, row.id);
    hub.revoke(row.id);
    await editor.deleteActor(refOf(row), { uid: row.actorUID ?? undefined, throwOnError: true });
    return (
      (await updateWorkspace(db, row.id, { state: "stopped", updatedAt: expression`now()` })) ?? {
        ...row,
        state: "stopped",
      }
    );
  }

  async function ensureRunningRow(
    db: DbExecutor,
    initialRow: WorkspaceActorRow,
    template?: { metadata: { name: string } } & Record<string, unknown>,
    hasUser = true,
    currentStaging?: boolean,
  ): Promise<RuntimeAttempt> {
    if (initialRow.state === "stopped")
      throw new Error("Native name is retired; it cannot be recreated");
    let row = initialRow;
    let actor: NativeActor;
    if (!row.actorUID) {
      if (!template) throw new Error("ActorTemplate is required to create a native Actor");
      await withRuntimeSingleflight(`project-atespace:${row.projectID}`, () =>
        owner.ensureAtespace(row.atespace, installation.editorPrincipal),
      );
      await withRuntimeSingleflight(
        `project-template:${row.atespace}:${template.metadata.name}`,
        () => editor.ensureActorTemplateExists(template),
      );
      const ref = refOf(row);
      actor = await remember(
        db,
        row,
        await editor.ensureActor(ref, {
          metadata: ref,
          actorTemplate: { atespace: row.atespace, name: template.metadata.name },
          workerSelector: {
            matchLabels: row.spec?.workerSelector ?? substrateActorSelector(secret, row.id),
          },
        }),
      );
      row = { ...row, actorUID: actor.metadata.uid };
    } else actor = await observe(db, row);
    await ensureEgress(refOf(row), row.spec, row.readyAt, row.kind === "publication");
    const resumed = await resumeActor(db, row, actor, hasUser, true);
    return toRuntimeAttempt(resumed.row, substrateActorView(resumed.actor), currentStaging);
  }

  async function recoverRow(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.state === "stopped" || !row.actorUID) return;
    const actor = await observe(db, row);
    const s = actor.status.state;
    if (s === "ACTOR_STATE_CRASHED") return void (await recordCrash(db, row, actor));
    if (s === "ACTOR_STATE_RESUMING")
      return void (await resumeActor(
        db,
        row,
        actor,
        row.state === "starting" || row.state === "ready",
      ));
    if (s === "ACTOR_STATE_SUSPENDED" && row.state === "ready")
      return void (await suspendIn(db, row));
    const live =
      row.state === "starting" || row.state === "ready" || (row.kind !== "staging" && row.readyAt);
    if (s === "ACTOR_STATE_RUNNING" && live) allow(row, actor, true);
  }

  return {
    lockOwner,
    loadWorkspace,
    observe,
    recordCrash,
    suspendIn,
    stopIn,
    ensureRunningRow,
    recoverRow,
    resume: (id: string): Promise<RuntimeAttempt> =>
      lockOwner(id, async (db) => {
        const row = await loadWorkspace(db, id);
        if (row.state === "stopped") throw new Error("Native Actor is stopped");
        const resumed = await resumeActor(db, row, await observe(db, row), true);
        return toRuntimeAttempt(resumed.row, substrateActorView(resumed.actor));
      }),
    pause: (id: string): Promise<RuntimeAttempt> =>
      lockOwner(id, async (db) => suspendIn(db, await loadWorkspace(db, id))),
    get: (id: string): Promise<RuntimeAttempt | null> =>
      lockOwner(id, async (db) => {
        const row = await selectWorkspace(db, id);
        if (!row) return null;
        if (row.state === "stopped")
          return toRuntimeAttempt(row, { engine: "substrate", state: "deleted" });
        const actor = row.actorUID
          ? await observe(db, row)
          : await editor.getActor(refOf(row)).then((v) => (v ? remember(db, row, v) : null));
        if (!actor) return toRuntimeAttempt(row, { engine: "substrate", state: "pending" });
        return toRuntimeAttempt(await recordCrash(db, row, actor), substrateActorView(actor));
      }),
  };
}
