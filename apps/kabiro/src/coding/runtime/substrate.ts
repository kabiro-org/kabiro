import { sql as expression, type SQL } from "drizzle-orm";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import type { RuntimeAttemptSpec } from "#db/schema";
import {
  hashConnectorToken,
  resolveActorEgressRules,
  runtimeConnectorTokens,
} from "#domain/runtime";
import {
  asSubstrateControl,
  isNativeActor,
  type NativeActor,
  type SubstrateCall,
  type SubstrateControl,
} from "#runtime-kubernetes/substrate-control";
import {
  type CodingRuntimeShutdown,
  createCodingRuntimeShutdown,
  requireStoppedAgentInputsIn,
} from "../../agents/agent/api";
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";
import type { RuntimeHub } from "./hub";
import {
  type IdlePreemptHandler,
  isResourceExhaustedError,
  resumeWithIdlePreemption,
} from "./idle";
import {
  cachedPersistentControl,
  ensureProjectBaseTag,
  ensureSubstrateResources,
  isSourceTagFallbackRPC,
  resolveProjectBaseTag,
  type SubstrateActorObservation,
  type SubstrateInstallationConfiguration,
  substrateActorView,
  trackNativeOperation,
} from "./substrate-config";
import { substrateActorSelector } from "./substrate-template";

export { substrateStagingOwner } from "./substrate-config";
export { substrateActorSelector, substrateTemplateSHA256 } from "./substrate-template";

type Database = ReturnType<typeof createDatabase>;

export type AttemptRow = {
  id: string;
  projectID: string;
  workspaceID: string | null;
  changeID: string | null;
  verificationID: string | null;
  isolatedOwnerID: string | null;
  isolatedKind: "staging" | "verification" | "publication" | null;
  generation: number;
  revision: string;
  state: string;
  readyAt: Date | null;
  oomCrashed: boolean;
  atespace: string;
  actorName: string;
  actorUID: string | null;
  templateName: string;
  sourceTagName: string | null;
  spec: RuntimeAttemptSpec | null;
  workspaceKind: "personal" | "ticket" | null;
};

const STAGING_CAPACITY_FAILURE =
  "Staging could not start because native execution capacity was exhausted. Its original resources are retained; stop them before explicitly retrying.";

const ATTEMPT_SELECT = expression`
  SELECT a.id, a.project_id AS "projectID", a.workspace_id AS "workspaceID", a.change_id AS "changeID",
    a.verification_id AS "verificationID", a.isolated_owner_id AS "isolatedOwnerID",
    a.isolated_kind AS "isolatedKind", a.generation::int AS generation, a.revision, a.state,
    a.ready_at AS "readyAt", a.oom_crashed AS "oomCrashed", a.atespace, a.actor_name AS "actorName",
    a.actor_uid AS "actorUID", a.template_name AS "templateName", a.source_tag_name AS "sourceTagName",
    a.spec, w.kind AS "workspaceKind"
  FROM kabiro.runtime_attempt a
  LEFT JOIN kabiro.development_workspace w ON w.id=a.workspace_id`;

const attemptOwnerID = (
  row: Pick<AttemptRow, "workspaceID" | "verificationID" | "isolatedOwnerID">,
) => {
  const id = row.workspaceID ?? row.verificationID ?? row.isolatedOwnerID;
  if (!id) throw new Error("Native execution owner is missing");
  return id;
};

export async function authorizeRuntimeSourceIn(tx: DbExecutor, attemptID: string): Promise<string> {
  const [row] = await tx.execute<{ repository: string }>(expression`
    SELECT p.repository_url AS repository FROM kabiro.runtime_attempt a JOIN kabiro.project p ON p.id=a.project_id
    LEFT JOIN kabiro.change c ON c.id=a.change_id LEFT JOIN kabiro.ticket t ON t.id=c.ticket_id
    WHERE a.id=${attemptID} AND a.spec IS NOT NULL AND a.actor_uid IS NOT NULL AND a.state IN ('starting','ready') AND a.ready_at IS NULL
      AND (a.change_id IS NULL OR (c.id IS NOT NULL AND c.cancel_requested_at IS NULL AND t.trashed_at IS NULL))
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.generation>a.generation AND ((a.workspace_id IS NOT NULL AND n.workspace_id=a.workspace_id) OR (a.isolated_owner_id IS NOT NULL AND n.isolated_owner_id=a.isolated_owner_id)))`);
  if (!row) throw new CommandError("forbidden", "Current native Source grant required");
  return row.repository;
}

export type SubstrateLifecycleDeps = {
  database: Database;
  hub: RuntimeHub;
  secret: string;
  installation: SubstrateInstallationConfiguration;
  editor?: SubstrateCall | SubstrateControl | undefined;
  owner?: SubstrateCall | SubstrateControl | undefined;
  shutdownCoding?: CodingRuntimeShutdown | undefined;
  preemptIdle?: IdlePreemptHandler | undefined;
};

export function createSubstrateLifecycle(deps: SubstrateLifecycleDeps) {
  const { database, hub, secret, installation, preemptIdle } = deps;
  const editor = deps.editor
    ? asSubstrateControl(deps.editor)
    : cachedPersistentControl(installation.connection);
  const owner = deps.owner
    ? asSubstrateControl(deps.owner)
    : cachedPersistentControl(installation.provisioner);
  const shutdownCoding = deps.shutdownCoding ?? createCodingRuntimeShutdown(database, hub);

  const refOf = (row: Pick<AttemptRow, "atespace" | "actorName">) => ({
    atespace: row.atespace,
    name: row.actorName,
  });

  const lockOwner = <T>(ownerID: string, action: (db: DbExecutor) => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`runtime:${ownerID}`, () => action(database.db)));

  const findAttempt = async (db: DbExecutor, attemptID: string): Promise<AttemptRow | null> =>
    (await db.execute<AttemptRow>(expression`${ATTEMPT_SELECT} WHERE a.id=${attemptID}`))[0] ??
    null;

  const loadAttempt = async (db: DbExecutor, attemptID: string): Promise<AttemptRow> => {
    const row = await findAttempt(db, attemptID);
    if (!row) throw new CommandError("not-found", "Runtime Attempt not found");
    return row;
  };

  const withAttemptLock = async <T>(
    attemptID: string,
    action: (db: DbExecutor, row: AttemptRow) => Promise<T>,
  ): Promise<T> => {
    const initial = await loadAttempt(database.db, attemptID);
    return lockOwner(attemptOwnerID(initial), async (db) =>
      action(db, await loadAttempt(db, attemptID)),
    );
  };

  const updateAttempt = async (db: DbExecutor, attemptID: string, query: SQL) => {
    const rows = await db.execute<{ id: string }>(query);
    if (rows.length) await notifyRuntimeAttemptById(db, attemptID);
  };

  const allow = (row: Pick<AttemptRow, "id" | "generation">, uid: string) => {
    const tokens = runtimeConnectorTokens(secret, row.id, row.generation);
    hub.allow(
      row.id,
      row.generation,
      hashConnectorToken(tokens.parent),
      hashConnectorToken(tokens.child),
      uid,
    );
  };

  const ensureEgress = (row: AttemptRow) => {
    if (row.readyAt != null) return Promise.resolve();
    const connectorURL = row.spec?.connectorURL ?? installation.connectorURL;
    const endpoint = new URL(connectorURL);
    const rules = resolveActorEgressRules({
      connectorHost: endpoint.hostname,
      connectorPort: Number(endpoint.port || 443),
      egressHosts: row.spec?.egressHosts ?? installation.egressHosts,
      openRegistryEgress: row.spec?.openRegistryEgress ?? installation.openRegistryEgress,
      isolated: row.isolatedKind === "publication",
    });
    return editor.ensureActorEgressPolicy(refOf(row), rules);
  };

  async function remember(db: DbExecutor, row: AttemptRow, value: unknown): Promise<NativeActor> {
    if (!isNativeActor(value)) throw new Error("Native Actor response is invalid");
    if (row.actorUID && row.actorUID !== value.metadata.uid)
      throw new Error("Native current Actor UID binding changed");
    if (!row.actorUID) {
      const [res] = await db.execute<{ id: string }>(expression`
        UPDATE kabiro.runtime_attempt
        SET actor_uid = COALESCE(actor_uid, ${value.metadata.uid}::uuid)
        WHERE id=${row.id} AND state <> 'stopped' AND (actor_uid IS NULL OR actor_uid=${value.metadata.uid}::uuid)
        RETURNING id`);
      if (!res) throw new Error("Native current Actor UID binding changed");
    }
    return value;
  }

  async function observeValue(db: DbExecutor, row: AttemptRow, value: unknown, clearWait = true) {
    const actor = await remember(db, row, value);
    if (
      clearWait &&
      (row.verificationID || row.workspaceID) &&
      (actor.status.state === "ACTOR_STATE_RESUMING" ||
        actor.status.state === "ACTOR_STATE_RUNNING")
    )
      await updateAttempt(
        db,
        row.id,
        expression`UPDATE kabiro.runtime_attempt SET compute_wait_reason = NULL, updated_at = now()
          WHERE id=${row.id} AND compute_wait_reason = 'compute-capacity' AND state IN ('starting','ready') RETURNING id`,
      );
    return actor;
  }

  async function observe(db: DbExecutor, row: AttemptRow): Promise<NativeActor> {
    const value = await editor.getActor(refOf(row));
    if (!value) throw new Error("Original native Actor not observed");
    return observeValue(db, row, value);
  }

  async function recordCrash(db: DbExecutor, row: AttemptRow, actor: NativeActor) {
    if (actor.status.state !== "ACTOR_STATE_CRASHED") return;
    const failure =
      actor.status.crash?.message === "killed for exceeding its memory limit"
        ? "Native execution exceeded its memory limit. Its latest filesystem state is not a confirmed recovery point; retained resources were not reverted or replaced."
        : "Native execution crashed. A pending snapshot is not a confirmed recovery point; retained resources were not reverted or replaced.";
    await updateAttempt(
      db,
      row.id,
      expression`UPDATE kabiro.runtime_attempt SET state='failed', oom_crashed=true, failure=${failure}, updated_at=now()
        WHERE id=${row.id} AND state IN ('starting','ready','paused','failed')
          AND (state <> 'failed' OR failure IS DISTINCT FROM ${failure}) RETURNING id`,
    );
  }

  async function createActorOnce(db: DbExecutor, row: AttemptRow) {
    const ref = refOf(row);
    const selector = row.spec?.workerSelector ?? substrateActorSelector(secret, row.id);
    const create = (includeTag: boolean) =>
      editor.ensureActor(ref, {
        metadata: ref,
        actorTemplate: { atespace: row.atespace, name: row.templateName },
        workerSelector: { matchLabels: selector },
        ...(includeTag && row.sourceTagName
          ? { sourceTag: { atespace: row.atespace, name: row.sourceTagName } }
          : {}),
      });
    let created: NativeActor;
    try {
      created = await create(true);
    } catch (error) {
      if (!row.sourceTagName || !isSourceTagFallbackRPC(error)) throw error;
      await db.execute(
        expression`UPDATE kabiro.runtime_attempt SET source_tag_name = NULL WHERE id=${row.id}`,
      );
      created = await create(false);
    }
    const actor = await remember(db, row, created);
    return { row: { ...row, actorUID: actor.metadata.uid }, actor };
  }

  async function assertNoActiveCoding(db: DbExecutor, attemptID: string) {
    const [active] = await db.execute<{ id: string }>(expression`
      SELECT a.id FROM kabiro.runtime_attempt a WHERE a.id=${attemptID}
        AND (EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=a.change_id AND t.state IN ('pending','dispatching','running'))
          OR EXISTS(SELECT 1 FROM kabiro.change s WHERE s.session_runtime_attempt_id=a.id AND s.session_state IN ('starting','working')))`);
    if (active)
      throw new CommandError(
        "conflict",
        "Stop Coding before pausing this Workspace. File access may resume compute, never AI work.",
      );
  }

  async function resolveBaseTagPublish(row: AttemptRow, fast: boolean) {
    if (fast || row.sourceTagName || row.readyAt === null || row.state !== "ready") return null;
    if (!row.atespace.startsWith("proj-") || !row.templateName.startsWith("tpl-")) return null;
    const envVersion = row.spec?.environment?.version;
    if (envVersion == null) return null;
    const scope =
      row.isolatedKind === "staging"
        ? ("main-preview" as const)
        : row.workspaceID && (row.workspaceKind === "ticket" || row.workspaceKind === "personal")
          ? ("development" as const)
          : null;
    if (!scope) return null;
    const existing = await resolveProjectBaseTag(
      editor,
      row.atespace,
      row.templateName,
      envVersion,
      undefined,
      scope,
    );
    return existing ? null : { scope, envVersion };
  }

  async function suspendIn(db: DbExecutor, row: AttemptRow, options?: { fast?: boolean }) {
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
    const alreadySuspended = before.status.state === "ACTOR_STATE_SUSPENDED";
    if (before.status.state === "ACTOR_STATE_RUNNING" && row.workspaceID)
      await assertNoActiveCoding(db, row.id);
    const publishTarget = await resolveBaseTagPublish(row, Boolean(options?.fast));
    hub.suspend(row.id);
    const returned = alreadySuspended
      ? before
      : await editor.suspendActor(
          refOf(row),
          publishTarget ? "DURABILITY_MODE_SYNCHRONOUS" : "DURABILITY_MODE_ASYNCHRONOUS",
        );
    if (returned?.status.state !== "ACTOR_STATE_SUSPENDED")
      throw new Error("Original native Actor is not suspended");
    hub.revoke(row.id);
    await updateAttempt(
      db,
      row.id,
      expression`UPDATE kabiro.runtime_attempt
        SET state='paused',
            failure = CASE WHEN ready_at IS NULL THEN failure ELSE NULL END,
            updated_at = now()
        WHERE id=${row.id} AND state <> 'stopped' RETURNING id`,
    );
    if (publishTarget) {
      void trackNativeOperation(
        ensureProjectBaseTag(editor, {
          atespace: row.atespace,
          templateName: row.templateName,
          envVersion: publishTarget.envVersion,
          actorName: row.actorName,
          scope: publishTarget.scope,
        }).catch(reportFailure("Project base tag creation failed")),
      );
    }
  }

  async function stopIn(db: DbExecutor, row: AttemptRow) {
    if (row.state !== "stopped") {
      if (row.workspaceID) await requireStoppedAgentInputsIn(db, row.id);
      await shutdownCoding(row.id);
      hub.suspend(row.id);
      hub.revoke(row.id);
      await editor.deleteActor(refOf(row), {
        uid: row.actorUID ?? undefined,
        onObserved: (v) => remember(db, row, v).then(() => {}),
        throwOnError: true,
      });
      await updateAttempt(
        db,
        row.id,
        expression`UPDATE kabiro.runtime_attempt
          SET state='stopped', updated_at=now()
          WHERE id=${row.id} RETURNING id`,
      );
    }
  }

  async function onResumeError(
    db: DbExecutor,
    row: AttemptRow,
    cause: unknown,
    canWait: boolean,
  ): Promise<never> {
    if (isResourceExhaustedError(cause)) {
      if (canWait) {
        await updateAttempt(
          db,
          row.id,
          expression`UPDATE kabiro.runtime_attempt SET compute_wait_reason='compute-capacity', updated_at=now()
            WHERE id=${row.id} AND state='starting' RETURNING id`,
        ).catch(() => {});
        if (row.workspaceID)
          throw new CommandError(
            "unavailable",
            "Waiting for available compute capacity — will start automatically when a slot frees up.",
          );
      }
      if (row.isolatedKind === "staging") {
        await updateAttempt(
          db,
          row.id,
          expression`UPDATE kabiro.runtime_attempt SET state='failed', failure=${STAGING_CAPACITY_FAILURE}, updated_at=now()
            WHERE id=${row.id} AND state='starting' AND ready_at IS NULL RETURNING id`,
        ).catch(() => {});
      }
    }
    try {
      const current = await editor.getActor(refOf(row));
      if (current?.status.state === "ACTOR_STATE_CRASHED")
        await recordCrash(db, row, await observeValue(db, row, current));
    } catch {
      /* Preserve original ResumeActor error if re-observation fails. */
    }
    throw cause;
  }

  const consumeResume = (
    db: DbExecutor,
    row: AttemptRow,
    returned: NativeActor | null,
    clearWait = true,
  ) => (returned ? observeValue(db, row, returned, clearWait) : observe(db, row));

  async function syncUnrecordedPause(db: DbExecutor, row: AttemptRow, before: NativeActor) {
    if (
      before.status.state !== "ACTOR_STATE_SUSPENDED" ||
      !before.status.lastAssignedGeneration ||
      row.state === "paused"
    )
      return before;
    await suspendIn(db, row, { fast: true });
    return observe(db, row);
  }

  async function resumeActor(
    db: DbExecutor,
    row: AttemptRow,
    initialBefore: NativeActor,
    hasUser: boolean,
    egressEnsured = false,
  ) {
    const before = await syncUnrecordedPause(db, row, initialBefore);
    if (before.status.state === "ACTOR_STATE_RUNNING") {
      allow(row, before.metadata.uid);
      return before;
    }
    if (before.status.state === "ACTOR_STATE_RESUMING") {
      if (!hasUser) {
        allow(row, before.metadata.uid);
        return before;
      }
      if (!egressEnsured) await ensureEgress(row);
      allow(row, before.metadata.uid);
      return consumeResume(db, row, await editor.resumeActor(refOf(row)));
    }
    if (before.status.state === "ACTOR_STATE_CRASHED") await recordCrash(db, row, before);
    if (before.status.state !== "ACTOR_STATE_SUSPENDED")
      throw new CommandError(
        "unavailable",
        "Native Actor is not suspended; cannot resume right now",
      );
    if (!egressEnsured) await ensureEgress(row);
    await updateAttempt(
      db,
      row.id,
      expression`UPDATE kabiro.runtime_attempt
        SET state='starting', failure=NULL, compute_wait_reason=NULL, updated_at=now()
        WHERE id=${row.id} AND state <> 'stopped' RETURNING id`,
    );
    allow(row, before.metadata.uid);
    const canWait = Boolean((row.verificationID || row.workspaceID) && hasUser);
    const canPreempt = Boolean(canWait || row.verificationID || row.isolatedKind === "staging");
    let res: NativeActor | null = null;
    try {
      res = await resumeWithIdlePreemption(
        () => editor.resumeActor(refOf(row)),
        row.id,
        canPreempt,
        preemptIdle,
      );
    } catch (cause) {
      return await onResumeError(db, row, cause, canWait);
    }
    const observed = await consumeResume(db, row, res, false);
    await recordCrash(db, row, observed);
    return observed;
  }

  async function ensureRunning(
    db: DbExecutor,
    initialRow: AttemptRow,
    template?: { metadata: { name: string } } & Record<string, unknown>,
    hasUser = true,
  ): Promise<string> {
    if (initialRow.state === "stopped")
      throw new Error("Native name is retired; it cannot be recreated");
    let row = initialRow;
    let actor: NativeActor;
    if (!row.actorUID) {
      if (template)
        await ensureSubstrateResources({
          atespace: row.atespace,
          projectID: row.projectID,
          editorPrincipal: installation.editorPrincipal,
          template,
          editor,
          owner,
        });
      ({ row, actor } = await createActorOnce(db, row));
    } else {
      actor = await observe(db, row);
    }
    await ensureEgress(row);
    actor = await resumeActor(db, row, actor, hasUser, true);
    if (actor.status.state === "ACTOR_STATE_RUNNING") allow(row, actor.metadata.uid);
    return row.id;
  }

  async function recoverIn(db: DbExecutor, row: AttemptRow) {
    if (row.state === "stopped" || !row.actorUID) return;
    const actor = await observe(db, row);
    switch (actor.status.state) {
      case "ACTOR_STATE_CRASHED":
        return recordCrash(db, row, actor);
      case "ACTOR_STATE_RESUMING":
        return void (await resumeActor(
          db,
          row,
          actor,
          row.state === "starting" || row.state === "ready",
        ));
      case "ACTOR_STATE_SUSPENDED":
        if (row.state === "ready") await suspendIn(db, row, { fast: true });
        return;
      case "ACTOR_STATE_RUNNING":
        if (row.state === "starting" || row.state === "ready" || (row.workspaceID && row.readyAt))
          allow(row, actor.metadata.uid);
        return;
    }
  }

  return {
    editor,
    owner,
    lockOwner,
    findAttempt,
    loadAttempt,
    ensureRunning,
    stopIn,
    get: (attemptID: string): Promise<SubstrateActorObservation> =>
      withAttemptLock(attemptID, async (db, row) => {
        if (row.state === "stopped") return { engine: "substrate", state: "deleted" };
        const actor = row.actorUID
          ? await observe(db, row)
          : await editor.getActor(refOf(row)).then((v) => (v ? remember(db, row, v) : null));
        if (!actor) return { engine: "substrate", state: "pending" };
        await recordCrash(db, row, actor);
        return substrateActorView(actor);
      }),
    resume: (attemptID: string) =>
      withAttemptLock(attemptID, async (db, row) => {
        if (row.state === "stopped") throw new Error("Native Actor is stopped");
        const actor = await resumeActor(db, row, await observe(db, row), true);
        await recordCrash(db, row, actor);
        return substrateActorView(actor);
      }),
    suspend: (attemptID: string, options?: { fast?: boolean }) =>
      withAttemptLock(attemptID, (db, row) => suspendIn(db, row, options)),
    stop: (attemptID: string) => withAttemptLock(attemptID, (db, row) => stopIn(db, row)),
    recoverAttempt: (attemptID: string) =>
      withAttemptLock(attemptID, (db, row) => recoverIn(db, row)),
    async recoverAll(onUncreatedIsolated?: (row: AttemptRow) => Promise<void>) {
      const rows = await database.db.execute<AttemptRow>(expression`
        ${ATTEMPT_SELECT}
        WHERE a.state IN ('starting','ready','paused')
           OR (a.workspace_id IS NOT NULL AND a.state='failed' AND a.ready_at IS NULL AND a.failure IS NOT NULL)
        ORDER BY a.created_at, a.id`);
      await runBounded(rows, 8, async (row) => {
        try {
          if (
            !row.actorUID &&
            row.isolatedOwnerID &&
            row.state === "starting" &&
            onUncreatedIsolated
          ) {
            await onUncreatedIsolated(row);
            return;
          }
          await lockOwner(attemptOwnerID(row), async (db) => {
            const fresh = await findAttempt(db, row.id);
            if (fresh) await recoverIn(db, fresh);
          });
        } catch (cause) {
          if (!row.workspaceID || !(cause instanceof CommandError))
            reportFailure("Native runtime recovery skipped an attempt")(cause);
        }
      });
    },
  };
}
