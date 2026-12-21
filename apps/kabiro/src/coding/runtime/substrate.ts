import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql as expression,
  type SQL,
} from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import {
  project,
  ticket as ticketTable,
  type WorkspaceKind,
  type WorkspaceSpec,
  type WorkspaceState,
  workspace,
} from "#db/schema";
import {
  hashConnectorToken,
  resolveActorEgressRules,
  runtimeConnectorToken,
} from "#domain/runtime";
import {
  isNativeActor,
  isSubstrateRPCError,
  type NativeActor,
  SUBSTRATE_CONTROL_DEFAULTS,
  type SubstrateControl,
} from "./substrate-control";
import { activeRuns } from "../../agents/active-runs";
import {
  type CodingRuntimeShutdown,
  createCodingRuntimeShutdown,
  requireStoppedAgentInputsIn,
} from "../../agents/agent/api";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import { withRuntimeSingleflight } from "../../shared/singleflight";
import type { RuntimeHub } from "./hub";
import {
  cachedPersistentControl,
  ensureSubstrateResources,
  type SubstrateActorObservation,
  type SubstrateInstallationConfiguration,
  substrateActorView,
  trackNativeOperation,
} from "./substrate-config";
import { substrateActorSelector } from "./substrate-template";

export { substrateStagingOwner } from "./substrate-config";
export { substrateActorSelector, substrateTemplateSHA256 } from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;
export type WorkspaceActorRow = {
  id: string;
  projectID: string;
  kind: WorkspaceKind;
  ownerUserID: string | null;
  ticketID: string | null;
  branch: string;
  revision: string;
  state: WorkspaceState;
  failure: string | null;
  atespace: string;
  actorName: string;
  actorUID: string | null;
  spec: WorkspaceSpec | null;
  readyAt: Date | null;
};

const STAGING_CAPACITY_FAILURE =
  "Staging could not start because native execution capacity was exhausted. Its original resources are retained; stop them before explicitly retrying.";
const WORKSPACE_COLUMNS = {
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
  readyAt: workspace.readyAt,
};

export async function authorizeRuntimeSourceIn(tx: DbExecutor, attemptID: string): Promise<string> {
  const [ws] = await tx
    .select({ repository: project.repositoryUrl })
    .from(workspace)
    .innerJoin(project, eq(project.id, workspace.projectId))
    .leftJoin(ticketTable, eq(ticketTable.id, workspace.ticketId))
    .where(
      and(
        eq(workspace.id, attemptID),
        isNotNull(workspace.spec),
        isNotNull(workspace.actorUid),
        inArray(workspace.state, ["starting", "ready"]),
        isNull(workspace.readyAt),
        or(
          isNull(workspace.ticketId),
          and(isNotNull(ticketTable.id), isNull(ticketTable.trashedAt)),
        ),
      ),
    );
  if (!ws) throw new CommandError("forbidden", "Current native Source grant required");
  return ws.repository;
}

export type SubstrateLifecycleDeps = {
  database: Database;
  hub: RuntimeHub;
  secret: string;
  installation: SubstrateInstallationConfiguration;
  editor?: SubstrateControl | undefined;
  owner?: SubstrateControl | undefined;
  shutdownCoding?: CodingRuntimeShutdown | undefined;
};

export function createSubstrateLifecycle(deps: SubstrateLifecycleDeps) {
  const { database, hub, secret, installation } = deps;
  const editor = deps.editor ?? cachedPersistentControl(installation.connection);
  const owner = deps.owner ?? cachedPersistentControl(installation.provisioner);
  const shutdownCoding = deps.shutdownCoding ?? createCodingRuntimeShutdown(database, hub);

  const refOf = (r: { atespace: string; actorName: string }) => ({
    atespace: r.atespace,
    name: r.actorName,
  });
  const lockOwner = <T>(id: string, fn: (db: DbExecutor) => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`runtime:${id}`, () => fn(database.db)));
  const findWorkspace = async (db: DbExecutor, id: string): Promise<WorkspaceActorRow | null> =>
    (await db.select(WORKSPACE_COLUMNS).from(workspace).where(eq(workspace.id, id)))[0] ?? null;
  const loadWorkspace = async (db: DbExecutor, id: string) => {
    const row = await findWorkspace(db, id);
    if (!row) throw new CommandError("not-found", "Workspace not found");
    return row;
  };
  const withWorkspaceLock = <T>(
    id: string,
    fn: (db: DbExecutor, r: WorkspaceActorRow) => Promise<T>,
  ) => lockOwner(id, async (db) => fn(db, await loadWorkspace(db, id)));
  const updateWorkspace = async (
    db: DbExecutor,
    id: string,
    values: PgUpdateSetSource<typeof workspace>,
    where: SQL | undefined,
  ) => {
    const updated = await db
      .update(workspace)
      .set(values)
      .where(and(eq(workspace.id, id), where))
      .returning({ id: workspace.id });
    if (updated.length) await notifyRuntimeAttemptById(db, id);
  };
  if (installation.router && (installation.router.caFile ?? installation.connection.caFile)) {
    hub.configureRouter({
      routerURL: installation.router.url ?? SUBSTRATE_CONTROL_DEFAULTS.routerURL,
      caFile: (installation.router.caFile ?? installation.connection.caFile) as string,
      credentialFile:
        installation.router.credentialFile ?? SUBSTRATE_CONTROL_DEFAULTS.routerCredentialFile,
    });
  }
  const allow = (row: Pick<WorkspaceActorRow, "id" | "atespace" | "actorName">, uid: string) => {
    const token = runtimeConnectorToken(secret, row.id, 1);
    hub.allow(row.id, hashConnectorToken(token), uid, {
      token,
      atespace: row.atespace,
      actorName: row.actorName,
    });
  };
  const maybeConnect = (id: string, actor: NativeActor) => {
    if (actor.status.state !== "ACTOR_STATE_CRASHED") hub.connect(id);
  };
  const allowAndConnect = (
    row: Pick<WorkspaceActorRow, "id" | "atespace" | "actorName">,
    uid: string,
  ) => {
    allow(row, uid);
    hub.connect(row.id);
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
  const createActor = async (
    atespace: string,
    projectID: string,
    name: string,
    template: { metadata: { name: string } } & Record<string, unknown>,
    matchLabels: Record<string, string>,
  ) => {
    await ensureSubstrateResources({
      atespace,
      projectID,
      editorPrincipal: installation.editorPrincipal,
      template,
      editor,
      owner,
    });
    const ref = { atespace, name };
    return editor.ensureActor(ref, {
      metadata: ref,
      actorTemplate: { atespace, name: template.metadata.name },
      workerSelector: { matchLabels },
    });
  };

  async function remember(
    db: DbExecutor,
    row: WorkspaceActorRow,
    value: unknown,
  ): Promise<NativeActor> {
    if (!isNativeActor(value)) throw new Error("Native Actor response is invalid");
    if (row.actorUID && row.actorUID !== value.metadata.uid)
      throw new Error("Native current Actor UID binding changed");
    if (!row.actorUID) {
      const [res] = await db
        .update(workspace)
        .set({ actorUid: expression`COALESCE(${workspace.actorUid}, ${value.metadata.uid}::uuid)` })
        .where(
          and(
            eq(workspace.id, row.id),
            ne(workspace.state, "stopped"),
            or(isNull(workspace.actorUid), eq(workspace.actorUid, value.metadata.uid)),
          ),
        )
        .returning({ id: workspace.id });
      if (!res) throw new Error("Native current Actor UID binding changed");
    }
    return value;
  }

  async function observe(db: DbExecutor, row: WorkspaceActorRow): Promise<NativeActor> {
    const value = await editor.getActor(refOf(row));
    if (!value) throw new Error("Original native Actor not observed");
    return remember(db, row, value);
  }

  async function recordCrash(db: DbExecutor, row: WorkspaceActorRow, actor: NativeActor) {
    if (actor.status.state !== "ACTOR_STATE_CRASHED") return;
    const failure =
      actor.status.crash?.message === "killed for exceeding its memory limit"
        ? "Native execution exceeded its memory limit. Its latest filesystem state is not a confirmed recovery point; retained resources were not reverted or replaced."
        : "Native execution crashed. A pending snapshot is not a confirmed recovery point; retained resources were not reverted or replaced.";
    await updateWorkspace(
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
    );
  }

  async function suspendIn(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.state === "stopped") throw new Error("Native Actor is stopped");
    const before = await observe(db, row);
    if (
      !["ACTOR_STATE_RUNNING", "ACTOR_STATE_SUSPENDED", "ACTOR_STATE_SUSPENDING"].includes(
        before.status.state,
      )
    )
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
    await updateWorkspace(
      db,
      row.id,
      {
        state: "paused",
        failure: expression`CASE WHEN ${workspace.readyAt} IS NULL THEN ${workspace.failure} ELSE NULL END`,
        updatedAt: expression`now()`,
      },
      ne(workspace.state, "stopped"),
    );
    return substrateActorView(returned);
  }

  async function stopIn(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.state === "stopped") return;
    if (row.kind !== "staging") await requireStoppedAgentInputsIn(db, row.id);
    await shutdownCoding(row.id);
    hub.suspend(row.id);
    hub.revoke(row.id);
    await editor.deleteActor(refOf(row), { uid: row.actorUID ?? undefined, throwOnError: true });
    await updateWorkspace(
      db,
      row.id,
      { state: "stopped", updatedAt: expression`now()` },
      undefined,
    );
  }

  async function onResumeError(
    db: DbExecutor,
    row: WorkspaceActorRow,
    cause: unknown,
    canWait: boolean,
  ): Promise<never> {
    if (isSubstrateRPCError(cause, "ResourceExhausted")) {
      if (canWait && row.kind !== "staging")
        throw new CommandError(
          "unavailable",
          "Waiting for available compute capacity — will start automatically when a slot frees up.",
        );
      if (row.kind === "staging")
        await updateWorkspace(
          db,
          row.id,
          { state: "failed", failure: STAGING_CAPACITY_FAILURE, updatedAt: expression`now()` },
          and(eq(workspace.state, "starting"), isNull(workspace.readyAt)),
        ).catch(() => {});
    }
    try {
      const cur = await editor.getActor(refOf(row));
      if (cur?.status.state === "ACTOR_STATE_CRASHED")
        await recordCrash(db, row, await remember(db, row, cur));
    } catch {}
    throw cause;
  }

  async function resumeActor(
    db: DbExecutor,
    row: WorkspaceActorRow,
    before: NativeActor,
    hasUser: boolean,
    egressEnsured = false,
  ) {
    if (before.status.state === "ACTOR_STATE_RUNNING") {
      allowAndConnect(row, before.metadata.uid);
      return before;
    }
    if (before.status.state === "ACTOR_STATE_RESUMING") {
      if (!hasUser) {
        allowAndConnect(row, before.metadata.uid);
        return before;
      }
      if (!egressEnsured) await ensureEgress(refOf(row), row.spec, row.readyAt);
      allow(row, before.metadata.uid);
      const res = await editor.resumeActor(refOf(row));
      hub.connect(row.id);
      return res ? remember(db, row, res) : observe(db, row);
    }
    if (before.status.state === "ACTOR_STATE_CRASHED") await recordCrash(db, row, before);
    if (before.status.state !== "ACTOR_STATE_SUSPENDED")
      throw new CommandError(
        "unavailable",
        "Native Actor is not suspended; cannot resume right now",
      );
    if (!egressEnsured) await ensureEgress(refOf(row), row.spec, row.readyAt);
    await updateWorkspace(
      db,
      row.id,
      { state: "starting", failure: null, updatedAt: expression`now()` },
      ne(workspace.state, "stopped"),
    );
    allow(row, before.metadata.uid);
    let res: NativeActor | null = null;
    try {
      res = await editor.resumeActor(refOf(row));
    } catch (cause) {
      return await onResumeError(db, row, cause, Boolean(row.kind !== "staging" && hasUser));
    }
    const observed = res ? await remember(db, row, res) : await observe(db, row);
    await recordCrash(db, row, observed);
    maybeConnect(row.id, observed);
    return observed;
  }

  async function ensureRunning(
    db: DbExecutor,
    initialRow: WorkspaceActorRow,
    template?: { metadata: { name: string } } & Record<string, unknown>,
    hasUser = true,
  ): Promise<string> {
    if (initialRow.state === "stopped")
      throw new Error("Native name is retired; it cannot be recreated");
    let row = initialRow;
    let actor: NativeActor;
    if (!row.actorUID) {
      if (!template) throw new Error("ActorTemplate is required to create a native Actor");
      actor = await remember(
        db,
        row,
        await createActor(
          row.atespace,
          row.projectID,
          row.actorName,
          template,
          row.spec?.workerSelector ?? substrateActorSelector(secret, row.id),
        ),
      );
      row = { ...row, actorUID: actor.metadata.uid };
    } else actor = await observe(db, row);
    await ensureEgress(refOf(row), row.spec, row.readyAt, row.kind === "publication");
    await resumeActor(db, row, actor, hasUser, true);
    return row.id;
  }

  async function recoverIn(db: DbExecutor, row: WorkspaceActorRow) {
    if (row.state === "stopped" || !row.actorUID) return;
    const actor = await observe(db, row);
    if (actor.status.state === "ACTOR_STATE_CRASHED") return recordCrash(db, row, actor);
    if (actor.status.state === "ACTOR_STATE_RESUMING")
      return void (await resumeActor(
        db,
        row,
        actor,
        row.state === "starting" || row.state === "ready",
      ));
    if (actor.status.state === "ACTOR_STATE_SUSPENDED") {
      if (row.state === "ready") await suspendIn(db, row);
    } else if (
      actor.status.state === "ACTOR_STATE_RUNNING" &&
      (row.state === "starting" || row.state === "ready" || (row.kind !== "staging" && row.readyAt))
    ) {
      allow(row, actor.metadata.uid);
      hub.connect(row.id);
    }
  }

  async function observeWorkspace(
    db: DbExecutor,
    row: WorkspaceActorRow,
  ): Promise<SubstrateActorObservation> {
    if (row.state === "stopped") return { engine: "substrate", state: "deleted" };
    const actor = row.actorUID
      ? await observe(db, row)
      : await editor.getActor(refOf(row)).then((v) => (v ? remember(db, row, v) : null));
    if (!actor) return { engine: "substrate", state: "pending" };
    await recordCrash(db, row, actor);
    return substrateActorView(actor);
  }

  return {
    editor,
    owner,
    lockOwner,
    findWorkspace,
    loadWorkspace,
    ensureRunning,
    stopIn,
    get: (id: string): Promise<SubstrateActorObservation | null> =>
      lockOwner(id, async (db) => {
        const row = await findWorkspace(db, id);
        return row ? observeWorkspace(db, row) : null;
      }),
    resume: (id: string) =>
      withWorkspaceLock(id, async (db, row) => {
        if (row.state === "stopped") throw new Error("Native Actor is stopped");
        return substrateActorView(await resumeActor(db, row, await observe(db, row), true));
      }),
    suspend: (id: string) => withWorkspaceLock(id, suspendIn),
    suspendUnlocked: (id: string) =>
      loadWorkspace(database.db, id).then((r) => suspendIn(database.db, r)),
    stop: (id: string) =>
      lockOwner(id, async (db) => {
        const row = await findWorkspace(db, id);
        if (row) await stopIn(db, row);
      }),
    recoverAttempt: (id: string) =>
      lockOwner(id, async (db) => {
        const row = await findWorkspace(db, id);
        if (row) await recoverIn(db, row);
      }),
    async recoverAll() {
      const rows = await database.db
        .select(WORKSPACE_COLUMNS)
        .from(workspace)
        .where(
          or(
            inArray(workspace.state, ["starting", "ready", "paused"]),
            and(
              ne(workspace.kind, "staging"),
              eq(workspace.state, "failed"),
              isNull(workspace.readyAt),
              isNotNull(workspace.failure),
            ),
          ),
        )
        .orderBy(asc(workspace.createdAt), asc(workspace.id));
      await runBounded(rows, 8, async (row) => {
        try {
          await lockOwner(row.id, async (db) => {
            const fresh = await findWorkspace(db, row.id);
            if (fresh) await recoverIn(db, fresh);
          });
        } catch (cause) {
          if (row.kind === "staging" || !(cause instanceof CommandError))
            reportFailure("Native runtime recovery skipped a workspace")(cause);
        }
      });
    },
  };
}
