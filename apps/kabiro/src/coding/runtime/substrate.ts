import { sql as expression, type SQL } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import type { WorkspaceKind, WorkspaceSpec, WorkspaceState } from "#db/schema";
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

export async function ensureAndResumeActor(opts: {
  control: SubstrateControl;
  ref: { atespace: string; name: string };
  template: Record<string, unknown>;
  workerSelector: Record<string, string>;
  signal?: AbortSignal | undefined;
}): Promise<NativeActor> {
  const { control, ref, signal } = opts;
  await control.ensureActorTemplateExists(opts.template, { signal });
  const actor = await control.ensureActor(
    ref,
    { metadata: ref, actorTemplate: ref, workerSelector: { matchLabels: opts.workerSelector } },
    { signal },
  );
  if (!actor.metadata.uid) throw new Error("Native Actor UID is missing");
  const current =
    (await control.resumeActor(ref, { signal })) ?? (await control.getActor(ref, { signal }));
  if (current?.status.state !== "ACTOR_STATE_RUNNING")
    throw new Error("Native Actor did not enter running state");
  return current;
}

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
const WORKSPACE_SELECT = expression`
  SELECT w.id, w.project_id AS "projectID", w.kind, w.owner_user_id AS "ownerUserID",
    w.ticket_id AS "ticketID", w.branch, w.revision, w.state, w.failure, w.atespace,
    w.actor_name AS "actorName", w.actor_uid AS "actorUID", w.spec, w.ready_at AS "readyAt"
  FROM kabiro.workspace w`;

export async function authorizeRuntimeSourceIn(tx: DbExecutor, attemptID: string): Promise<string> {
  const [ws] = await tx.execute<{ repository: string }>(expression`
    SELECT p.repository_url AS repository
    FROM kabiro.workspace w JOIN kabiro.project p ON p.id = w.project_id LEFT JOIN kabiro.ticket t ON t.id = w.ticket_id
    WHERE w.id = ${attemptID} AND w.spec IS NOT NULL AND w.actor_uid IS NOT NULL
      AND w.state IN ('starting', 'ready') AND w.ready_at IS NULL
      AND (w.ticket_id IS NULL OR (t.id IS NOT NULL AND t.trashed_at IS NULL))`);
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
    (await db.execute<WorkspaceActorRow>(expression`${WORKSPACE_SELECT} WHERE w.id = ${id}`))[0] ??
    null;
  const loadWorkspace = async (db: DbExecutor, id: string) => {
    const row = await findWorkspace(db, id);
    if (!row) throw new CommandError("not-found", "Workspace not found");
    return row;
  };
  const withWorkspaceLock = <T>(
    id: string,
    fn: (db: DbExecutor, r: WorkspaceActorRow) => Promise<T>,
  ) => lockOwner(id, async (db) => fn(db, await loadWorkspace(db, id)));
  const updateWorkspace = async (db: DbExecutor, id: string, query: SQL) => {
    if ((await db.execute<{ id: string }>(query)).length) await notifyRuntimeAttemptById(db, id);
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
      const [res] = await db.execute<{ id: string }>(expression`
        UPDATE kabiro.workspace SET actor_uid = COALESCE(actor_uid, ${value.metadata.uid}::uuid)
        WHERE id = ${row.id} AND state <> 'stopped' AND (actor_uid IS NULL OR actor_uid = ${value.metadata.uid}::uuid)
        RETURNING id`);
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
      expression`
        UPDATE kabiro.workspace SET state = 'failed', failure = ${failure}, updated_at = now()
        WHERE id = ${row.id} AND state IN ('starting', 'ready', 'paused', 'failed')
          AND (state <> 'failed' OR failure IS DISTINCT FROM ${failure}) RETURNING id`,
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
      expression`
        UPDATE kabiro.workspace
        SET state = 'paused', failure = CASE WHEN ready_at IS NULL THEN failure ELSE NULL END, updated_at = now()
        WHERE id = ${row.id} AND state <> 'stopped' RETURNING id`,
    );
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
      expression`UPDATE kabiro.workspace SET state = 'stopped', updated_at = now() WHERE id = ${row.id} RETURNING id`,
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
          expression`UPDATE kabiro.workspace SET state = 'failed', failure = ${STAGING_CAPACITY_FAILURE}, updated_at = now() WHERE id = ${row.id} AND state = 'starting' AND ready_at IS NULL RETURNING id`,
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
      expression`UPDATE kabiro.workspace SET state = 'starting', failure = NULL, updated_at = now() WHERE id = ${row.id} AND state <> 'stopped' RETURNING id`,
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
    get: (id: string): Promise<SubstrateActorObservation> =>
      withWorkspaceLock(id, observeWorkspace),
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
      const rows = await database.db.execute<WorkspaceActorRow>(expression`
        ${WORKSPACE_SELECT}
        WHERE w.state IN ('starting', 'ready', 'paused')
          OR (w.kind <> 'staging' AND w.state = 'failed' AND w.ready_at IS NULL AND w.failure IS NOT NULL)
        ORDER BY w.created_at, w.id`);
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
