import { sql as expression, type SQL } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyChangeById, notifyInvalidation, notifyRuntimeAttemptById } from "#db/invalidation";
import type { WorkspaceKind, WorkspaceSpec, WorkspaceState } from "#db/schema";
import {
  hashConnectorToken,
  resolveActorEgressRules,
  runtimeConnectorToken,
} from "#domain/runtime";
import {
  isNativeActor,
  isReadyNativeTag,
  isSubstrateRPCError,
  type NativeActor,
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
  canWarmForkTemplate,
  ensureSubstrateResources,
  projectAtespaceName,
  type SubstrateActorObservation,
  type SubstrateInstallationConfiguration,
  substrateActorView,
  trackNativeOperation,
  warmBaseTagName,
} from "./substrate-config";
import { substrateActorSelector } from "./substrate-template";

export { substrateStagingOwner } from "./substrate-config";
export { substrateActorSelector, substrateTemplateSHA256 } from "./substrate-template";

export type EphemeralActorRecord = {
  id: string;
  kind: "verification" | "publication" | "warm-base";
  projectID: string;
  branch?: string | null | undefined;
  revision: string;
  repository: string;
  atespace: string;
  actorName: string;
  actorUID: string;
  spec: WorkspaceSpec;
};

const ephemeralMap = new Map<string, EphemeralActorRecord>();
export const ephemeralActors = {
  set: (r: EphemeralActorRecord) => ephemeralMap.set(r.id, r),
  get: (id: string) => ephemeralMap.get(id),
  findByActorUID: (projectID: string, actorUID: string) =>
    [...ephemeralMap.values()].find((r) => r.projectID === projectID && r.actorUID === actorUID),
  delete: (id: string) => ephemeralMap.delete(id),
};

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
  if (ws) return ws.repository;
  const warmBase = ephemeralActors.get(attemptID);
  if (warmBase?.kind === "warm-base") return warmBase.repository;
  const [ephemeral] = await tx.execute<{ repository: string }>(expression`
    SELECT p.repository_url AS repository FROM kabiro.verification v JOIN kabiro.ticket t ON t.id = v.ticket_id JOIN kabiro.project p ON p.id = t.project_id
    WHERE v.id = ${attemptID} AND v.actor_state IN ('starting', 'ready') AND t.trashed_at IS NULL
    UNION ALL
    SELECT p.repository_url AS repository FROM kabiro.project_release r JOIN kabiro.project p ON p.id = r.project_id
    WHERE r.id = ${attemptID} AND r.actor_state IN ('starting', 'ready') AND r.ended_at IS NULL LIMIT 1`);
  if (!ephemeral) throw new CommandError("forbidden", "Current native Source grant required");
  return ephemeral.repository;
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
  const allow = (id: string, uid: string) => {
    hub.allow(id, 1, hashConnectorToken(runtimeConnectorToken(secret, id, 1)), uid);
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
    options?: {
      allowWarmFork?: boolean | undefined;
      sourceTag?: { atespace: string; name: string } | undefined;
    },
  ) => {
    const templateUID = await ensureSubstrateResources({
      atespace,
      projectID,
      editorPrincipal: installation.editorPrincipal,
      template,
      editor,
      owner,
    });
    const ref = { atespace, name };
    const baseInput = {
      metadata: ref,
      actorTemplate: { atespace, name: template.metadata.name },
      workerSelector: { matchLabels },
    };
    if (options?.sourceTag) {
      return editor.forkActor(ref, { ...baseInput, sourceTag: options.sourceTag });
    }
    if (options?.allowWarmFork && canWarmForkTemplate(template)) {
      const tagRef = {
        atespace,
        name: warmBaseTagName(template.metadata.name, templateUID),
      };
      const warmTag = await editor.getTag(tagRef).catch(() => null);
      if (isReadyNativeTag(warmTag, templateUID)) {
        try {
          return await editor.forkActor(ref, { ...baseInput, sourceTag: tagRef });
        } catch (cause) {
          if (
            !isSubstrateRPCError(cause, "FailedPrecondition") &&
            !isSubstrateRPCError(cause, "NotFound")
          )
            throw cause;
        }
      }
    }
    return editor.ensureActor(ref, baseInput);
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

  async function resolveEphemeral(db: DbExecutor, id: string, needDb: boolean) {
    const live = ephemeralActors.get(id);
    const [dbRow] =
      needDb || !live
        ? await db.execute<{
            kind: "verification" | "publication";
            projectID: string;
            ticketID: string | null;
            actorName: string | null;
            actorState: string | null;
          }>(expression`
            SELECT 'verification' AS kind, t.project_id AS "projectID", v.ticket_id AS "ticketID", v.actor_name AS "actorName", v.actor_state AS "actorState"
            FROM kabiro.verification v JOIN kabiro.ticket t ON t.id = v.ticket_id WHERE v.id = ${id}
            UNION ALL
            SELECT 'publication' AS kind, project_id AS "projectID", NULL AS "ticketID", actor_name AS "actorName", actor_state AS "actorState"
            FROM kabiro.project_release WHERE id = ${id} LIMIT 1`)
        : [];
    const actorName = live?.actorName ?? dbRow?.actorName ?? null;
    const projectID = live?.projectID ?? dbRow?.projectID ?? null;
    return {
      live,
      dbRow: dbRow ?? null,
      actorName,
      projectID,
      atespace: live?.atespace ?? (projectID ? projectAtespaceName(projectID) : null),
    };
  }

  async function setEphemeralState(
    db: DbExecutor,
    kind: "verification" | "publication",
    id: string,
    projectID: string,
    ticketID: string | null | undefined,
    actorState: "starting" | "stopped",
    actorName?: string,
  ) {
    if (kind === "verification") {
      await db.execute(
        actorName
          ? expression`UPDATE kabiro.verification SET actor_name = ${actorName}, actor_state = ${actorState}, state = 'runner-starting', updated_at = now() WHERE id = ${id}`
          : expression`UPDATE kabiro.verification SET actor_state = ${actorState}, updated_at = now() WHERE id = ${id}`,
      );
      if (ticketID) await notifyChangeById(db, ticketID);
      return;
    }
    await db.execute(
      actorName
        ? expression`UPDATE kabiro.project_release SET actor_name = ${actorName}, actor_state = ${actorState} WHERE id = ${id}`
        : expression`UPDATE kabiro.project_release SET actor_state = ${actorState} WHERE id = ${id}`,
    );
    await notifyInvalidation(db, [
      { projectId: projectID, scope: "system" },
      { projectId: projectID, scope: "releases" },
    ]);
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
      allow(row.id, before.metadata.uid);
      return before;
    }
    if (before.status.state === "ACTOR_STATE_RESUMING") {
      if (!hasUser) {
        allow(row.id, before.metadata.uid);
        return before;
      }
      if (!egressEnsured) await ensureEgress(refOf(row), row.spec, row.readyAt);
      allow(row.id, before.metadata.uid);
      const res = await editor.resumeActor(refOf(row));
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
    allow(row.id, before.metadata.uid);
    let res: NativeActor | null = null;
    try {
      res = await editor.resumeActor(refOf(row));
    } catch (cause) {
      return await onResumeError(db, row, cause, Boolean(row.kind !== "staging" && hasUser));
    }
    const observed = res ? await remember(db, row, res) : await observe(db, row);
    await recordCrash(db, row, observed);
    return observed;
  }

  async function ensureRunning(
    db: DbExecutor,
    initialRow: WorkspaceActorRow,
    template?: { metadata: { name: string } } & Record<string, unknown>,
    hasUser = true,
    options?: {
      allowWarmFork?: boolean | undefined;
      sourceTag?: { atespace: string; name: string } | undefined;
    },
  ): Promise<string> {
    if (initialRow.state === "stopped")
      throw new Error("Native name is retired; it cannot be recreated");
    let row = initialRow;
    let actor: NativeActor;
    const allowWarmFork =
      options?.allowWarmFork ?? (row.kind === "personal" || row.kind === "ticket");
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
          { allowWarmFork, sourceTag: options?.sourceTag },
        ),
      );
      row = { ...row, actorUID: actor.metadata.uid };
    } else actor = await observe(db, row);
    await ensureEgress(refOf(row), row.spec, row.readyAt);
    await resumeActor(db, row, actor, hasUser, true);
    return row.id;
  }

  async function seedWarmBaseTag(input: {
    projectID: string;
    branch: string;
    revision: string;
    repository: string;
    spec: WorkspaceSpec;
    template: { metadata: { name: string } } & Record<string, unknown>;
  }) {
    if (!canWarmForkTemplate(input.template))
      throw new CommandError(
        "conflict",
        "Warm base snapshots require SNAPSHOT_FIDELITY_ROOTFS without stateful sidecar durableDir volumes",
      );
    const atespace = projectAtespaceName(input.projectID);
    const templateUID = await ensureSubstrateResources({
      atespace,
      projectID: input.projectID,
      editorPrincipal: installation.editorPrincipal,
      template: input.template,
      editor,
      owner,
    });
    const tagRef = {
      atespace,
      name: warmBaseTagName(input.template.metadata.name, templateUID),
    };
    return trackNativeOperation(
      withRuntimeSingleflight(`warm-tag:${atespace}:${tagRef.name}`, async () => {
        const existing = await editor.getTag(tagRef);
        if (isReadyNativeTag(existing, templateUID)) return existing;
        // Never delete a PENDING tag being created by another replica or an in-use COMPLETED tag.
        if (existing) return null;
        const baseID = crypto.randomUUID();
        const actorName = `base-${input.template.metadata.name.slice(0, 16).replace(/-+$/, "")}-${baseID.slice(0, 8)}`;
        const baseRef = { atespace, name: actorName };
        const baseActor = await editor.ensureActor(baseRef, {
          metadata: baseRef,
          actorTemplate: { atespace, name: input.template.metadata.name },
          workerSelector: { matchLabels: input.spec.workerSelector },
        });
        if (!isNativeActor(baseActor)) throw new Error("Native base Actor response is invalid");
        ephemeralActors.set({
          id: baseID,
          kind: "warm-base",
          projectID: input.projectID,
          branch: input.branch,
          revision: input.revision,
          repository: input.repository,
          atespace,
          actorName,
          actorUID: baseActor.metadata.uid,
          spec: {
            ...input.spec,
            environment: { environment: "development", version: 0, secretKey: null },
          },
        });
        try {
          await ensureEgress(baseRef, input.spec, null);
          allow(baseID, baseActor.metadata.uid);
          if (baseActor.status.state !== "ACTOR_STATE_RUNNING") await editor.resumeActor(baseRef);
          hub.suspend(baseID);
          const suspended = await editor.suspendActor(baseRef, "DURABILITY_MODE_SYNCHRONOUS");
          if (suspended?.status.state !== "ACTOR_STATE_SUSPENDED")
            throw new Error("Clean warm base Actor did not suspend");
          hub.revoke(baseID);
          return await editor.ensureTag({
            metadata: tagRef,
            scope: "TAG_SCOPE_ATESPACE",
            sourceActor: baseRef,
          });
        } finally {
          hub.suspend(baseID);
          hub.revoke(baseID);
          ephemeralActors.delete(baseID);
          await editor.deleteActor(baseRef, { uid: baseActor.metadata.uid }).catch(() => false);
        }
      }),
    );
  }

  async function ensureEphemeralRunning(input: {
    id: string;
    kind: "verification" | "publication";
    projectID: string;
    ticketID?: string | null | undefined;
    revision: string;
    repository: string;
    actorName: string;
    spec: WorkspaceSpec;
    template: { metadata: { name: string } } & Record<string, unknown>;
  }): Promise<string> {
    const atespace = projectAtespaceName(input.projectID);
    const created = await createActor(
      atespace,
      input.projectID,
      input.actorName,
      input.template,
      input.spec.workerSelector,
    );
    if (!isNativeActor(created)) throw new Error("Native Actor response is invalid");
    ephemeralActors.set({
      id: input.id,
      kind: input.kind,
      projectID: input.projectID,
      revision: input.revision,
      repository: input.repository,
      atespace,
      actorName: input.actorName,
      actorUID: created.metadata.uid,
      spec: input.spec,
    });
    await setEphemeralState(
      database.db,
      input.kind,
      input.id,
      input.projectID,
      input.ticketID,
      "starting",
      input.actorName,
    );
    const ref = { atespace, name: input.actorName };
    await ensureEgress(ref, input.spec, null, input.kind === "publication");
    allow(input.id, created.metadata.uid);
    if (created.status.state !== "ACTOR_STATE_RUNNING") await editor.resumeActor(ref);
    return input.id;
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
    )
      allow(row.id, actor.metadata.uid);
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
    ensureEphemeralRunning,
    seedWarmBaseTag,
    stopIn,
    get: (id: string): Promise<SubstrateActorObservation> =>
      lockOwner(id, async (db) => {
        const row = await findWorkspace(db, id);
        if (row) return observeWorkspace(db, row);
        const { live, dbRow, actorName, atespace } = await resolveEphemeral(db, id, false);
        if (!actorName || !atespace) throw new CommandError("not-found", "Runtime not found");
        if (dbRow?.actorState === "stopped" && !live)
          return { engine: "substrate", state: "deleted" };
        const actor = await editor.getActor({ atespace, name: actorName });
        return actor ? substrateActorView(actor) : { engine: "substrate", state: "pending" };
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
        if (row) return stopIn(db, row);
        const { live, dbRow, actorName, projectID, atespace } = await resolveEphemeral(
          db,
          id,
          true,
        );
        if (!actorName || !projectID || !atespace) return void ephemeralActors.delete(id);
        if (dbRow?.actorState === "stopped" && !live) return;
        hub.suspend(id);
        hub.revoke(id);
        await editor.deleteActor(
          { atespace, name: actorName },
          { uid: live?.actorUID, throwOnError: true },
        );
        ephemeralActors.delete(id);
        if (dbRow)
          await setEphemeralState(db, dbRow.kind, id, projectID, dbRow.ticketID, "stopped");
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
