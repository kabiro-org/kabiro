import { and, eq, sql as expression, isNull, notInArray } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById, notifyInvalidation } from "#db/invalidation";
import { change, runtimeAttempt, verification } from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import {
  type NativeActor,
  nativeActor,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
import type { CodingRuntimeShutdown } from "../../agents/agent/api";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "./hub";
import { isResourceExhaustedError, resumeWithIdlePreemption } from "./idle";
import { trackNativeOperation } from "./native-lock";
import {
  bindStagingPromotionAttemptIn,
  substrateIsolatedGrantIn,
  substrateRetainedSourceIn,
  substrateVerificationGrantIn,
  substrateWorkspaceGrantIn,
  substrateWorkspaceRevisionIn,
} from "./substrate-authority";
import { type SubstrateActorObservation, substrateActorView } from "./substrate-configuration";
import {
  allow,
  authorizeWithPrincipalFallback,
  type Binding,
  binding,
  createNativeActorOnce,
  createSubstrateExecContext,
  currentGrant,
  type Database,
  egress,
  getActor,
  insertAttemptIntentIn,
  isRetiredBinding,
  locked,
  observe,
  patchAttemptMetaIn,
  recordCrashedAttemptIn,
  resolveExecutionPrincipal,
  type SubstrateConfiguration,
  type SubstrateExecContext,
  type SubstrateIsolatedConfiguration,
  type SubstrateVerificationConfiguration,
  type SuspendDurability,
  stopIn,
  suspendIn,
  updateAttemptIn,
} from "./substrate-exec-actor";
import { extractPauseSnapshot } from "./substrate-observation";

export {
  type SubstrateConfiguration,
  type SubstrateIsolatedConfiguration,
  type SubstrateVerificationConfiguration,
  substrateActorSelector,
  substrateTemplateSHA256,
} from "./substrate-exec-actor";

type ExecSQL = SubstrateExecContext["database"]["client"];

async function assertWorkspaceSuccessorEligible(ctx: SubstrateExecContext, sql: ExecSQL) {
  const [prior] = await sql<
    { id: string; generation: number; state: string; actorUID: string | null }[]
  >`
    SELECT id, generation::int AS generation, state, actor_uid AS "actorUID" FROM kabiro.runtime_attempt
    WHERE state <> 'provisioning' AND (${ctx.workspaceID ? sql`workspace_id=${ctx.workspaceID} OR id=${ctx.attemptID}` : sql`id=${ctx.attemptID}`})
    ORDER BY generation DESC LIMIT 1`;
  if (!prior) {
    if (ctx.workspaceID && ctx.config.generation !== 1)
      throw new Error("Native Workspace begins with generation one");
    return;
  }
  const [retained] =
    ctx.workspaceID && prior.actorUID
      ? await sql<{ id: string }[]>`
          SELECT w.id FROM kabiro.development_workspace w
          JOIN kabiro.runtime_attempt a ON a.id=${ctx.attemptID} AND a.workspace_id=w.id
            AND a.generation=${ctx.config.generation} AND a.provision_intent IS NOT NULL
          WHERE w.id=${ctx.workspaceID}`
      : [];
  if (
    !retained ||
    prior.id === ctx.attemptID ||
    prior.generation + 1 !== ctx.config.generation ||
    prior.state !== "stopped"
  )
    throw new Error("Native Workspace successor requires confirmed cleanup of its predecessor");
}

async function linkIsolatedOwnerIn(
  ctx: SubstrateExecContext,
  tx: DatabaseTransaction,
  isolated: SubstrateIsolatedConfiguration,
  revision: string,
) {
  const pid = ctx.config.projectID;
  if (isolated.isolatedKind === "publication") {
    const linked = await tx<{ id: string }[]>`
      UPDATE kabiro.project_release
      SET attempt = attempt || jsonb_build_object('runtimeAttemptId', ${ctx.attemptID}::text, 'updatedAt', now()::text)
      WHERE attempt IS NOT NULL AND (id=${isolated.isolatedID} OR attempt->>'id'=${isolated.isolatedID})
        AND (attempt->>'runtimeAttemptId') IS NULL AND attempt->>'state'='running'
      RETURNING id`;
    if (linked.length !== 1) throw new Error("Publication execution owner changed before binding");
    await notifyInvalidation(tx, [
      { projectId: pid, scope: "system" },
      { projectId: pid, scope: "releases" },
    ]);
    return;
  }
  if (isolated.promotionID) {
    const changeId = await bindStagingPromotionAttemptIn(
      tx,
      pid,
      isolated.promotionID,
      ctx.attemptID,
    );
    await notifyChangeById(tx, changeId, { releases: true });
    return;
  }
  const linked = await tx<{ id: string }[]>`
    UPDATE kabiro.project
    SET staging_preview = jsonb_set(jsonb_set(staging_preview, '{state}', '"attached"'::jsonb), '{runtimeAttemptId}', to_jsonb(${ctx.attemptID}::text)),
        updated_at = now()
    WHERE id=${pid} AND staging_preview IS NOT NULL AND staging_preview->>'revision'=${revision}
      AND ((staging_preview->>'runtimeAttemptId') IS NULL
        OR EXISTS(SELECT 1 FROM kabiro.runtime_attempt p WHERE p.id=(staging_preview->>'runtimeAttemptId')::uuid AND p.state='stopped'))
    RETURNING id`;
  if (linked.length !== 1) throw new Error("Staging Preview changed before binding");
  await notifyInvalidation(tx, { projectId: pid, scope: "lifecycle" });
}

async function createStartIntentIn(
  ctx: SubstrateExecContext,
  tx: DatabaseTransaction,
  userID: string,
  sourceOnly = false,
) {
  const projectId = ctx.config.projectID;
  if (ctx.verificationID) {
    const grant = await substrateVerificationGrantIn(
      tx,
      projectId,
      ctx.verificationID,
      ctx.attemptID,
      userID,
    );
    await insertAttemptIntentIn(ctx, tx, {
      projectId,
      verificationId: ctx.verificationID,
      isolatedKind: "verification",
      revision: grant.revision,
      userID,
    });
    const [bound] = await drizzleTransaction(tx)
      .update(verification)
      .set({
        runtimeAttemptId: ctx.attemptID,
        state: "runner-starting",
        updatedAt: expression`now()`,
      })
      .where(and(eq(verification.id, ctx.verificationID), isNull(verification.runtimeAttemptId)))
      .returning({ changeId: verification.changeId });
    if (bound) await notifyChangeById(tx, bound.changeId);
    return;
  }
  if (ctx.isolated) {
    const grant = await substrateIsolatedGrantIn(
      tx,
      projectId,
      ctx.isolated,
      ctx.attemptID,
      userID,
    );
    await insertAttemptIntentIn(ctx, tx, {
      projectId,
      isolatedOwnerId: ctx.isolated.isolatedID,
      isolatedKind: ctx.isolated.isolatedKind,
      revision: grant.revision,
      userID,
    });
    await linkIsolatedOwnerIn(ctx, tx, ctx.isolated, grant.revision);
    return;
  }
  if (!ctx.workspaceID) throw new Error("Native Workspace identity is missing");
  const grant = await substrateWorkspaceGrantIn(
    ctx.database,
    tx,
    ctx.workspaceID,
    userID,
    true,
    sourceOnly,
  );
  const revision = await substrateWorkspaceRevisionIn(tx, ctx.workspaceID);
  const [provision] = await tx<{ revision: string }[]>`
    SELECT provision_intent->>'revision' AS revision FROM kabiro.runtime_attempt
    WHERE id=${ctx.attemptID} AND workspace_id=${ctx.workspaceID} AND generation=${ctx.config.generation} AND provision_intent IS NOT NULL`;
  if (provision && provision.revision !== revision)
    throw new CommandError(
      "conflict",
      "Workspace execution revision differs from its native provisioning intent",
    );
  await insertAttemptIntentIn(ctx, tx, {
    projectId: grant.projectID,
    workspaceId: ctx.workspaceID,
    changeId: grant.changeID,
    revision,
    userID,
    ...(sourceOnly ? { sourceOnlyStart: true } : {}),
  });
}

async function recordCapacityWaitOnExhausted(ctx: SubstrateExecContext, sql: ExecSQL) {
  if (!ctx.workspaceID && !ctx.verificationID) return false;
  try {
    if (
      await patchAttemptMetaIn(
        sql,
        ctx.attemptID,
        expression`${runtimeAttempt.meta} || '{"computeWaitReason":"compute-capacity"}'::jsonb`,
        [
          eq(runtimeAttempt.state, "starting"),
          expression`(${runtimeAttempt.meta}->>'computeWaitReason') IS NULL`,
        ],
        true,
        true,
      )
    )
      return true;
    const [hold] = await sql<{ reason: string | null }[]>`
      SELECT meta->>'computeWaitReason' AS reason FROM kabiro.runtime_attempt WHERE id=${ctx.attemptID} AND state='starting'`;
    return hold?.reason === "compute-capacity";
  } catch {
    return false;
  }
}

async function dispatchResumeRPC(ctx: SubstrateExecContext, sql: ExecSQL, userID: string | null) {
  const canWait = Boolean((ctx.verificationID || ctx.workspaceID) && userID);
  const canPreempt = Boolean(
    canWait || ctx.verificationID || ctx.isolated?.isolatedKind === "staging",
  );
  try {
    await resumeWithIdlePreemption(
      () => ctx.call("ResumeActor", { actor: ctx.ref }),
      ctx.attemptID,
      canPreempt,
      ctx.hub,
    );
  } catch (cause) {
    if (
      canWait &&
      userID &&
      isResourceExhaustedError(cause) &&
      (await recordCapacityWaitOnExhausted(ctx, sql)) &&
      ctx.workspaceID
    )
      throw new CommandError(
        "unavailable",
        "Waiting for available compute capacity — will start automatically when a slot frees up.",
      );
    if (ctx.isolated?.isolatedKind === "staging" && isResourceExhaustedError(cause)) {
      await updateAttemptIn(
        sql,
        ctx.attemptID,
        {
          state: "failed",
          failure:
            "Staging could not start because native execution capacity was exhausted. Its original resources are retained; stop them before explicitly retrying.",
          updatedAt: expression`now()`,
        },
        [eq(runtimeAttempt.state, "starting"), isNull(runtimeAttempt.readyAt)],
      ).catch(() => {});
    }
    try {
      const value = await getActor(ctx);
      const parsed = value ? nativeActor.safeParse(value) : null;
      if (parsed?.success && parsed.data.status.state === "ACTOR_STATE_CRASHED")
        await recordCrashedAttemptIn(ctx, sql, await observe(ctx, sql, await binding(ctx, sql)));
    } catch {
      /* Preserve the original ResumeActor error if re-observation fails. */
    }
    throw cause;
  }
  const observed = await observe(ctx, sql, await binding(ctx, sql));
  await recordCrashedAttemptIn(ctx, sql, observed);
  return observed;
}

async function resumeActorIn(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  initialSaved: Binding,
  initialBefore: NativeActor,
  userID: string | null,
  sourceOnly: boolean | "start" = false,
) {
  let saved = initialSaved;
  let before = initialBefore;
  if (before.status.state === "ACTOR_STATE_SUSPENDED" && before.status.lastAssignedGeneration) {
    const savedUUID = (saved.checkpoint as { uuid?: string } | null)?.uuid ?? null;
    const actual = extractPauseSnapshot(before);
    if (actual && actual.uuid !== savedUUID) {
      await suspendIn(ctx, sql);
      saved = await binding(ctx, sql);
      before = await observe(ctx, sql, saved);
    }
  }
  if (before.status.state === "ACTOR_STATE_RUNNING") {
    allow(ctx, before.metadata.uid);
    return before;
  }
  if (before.status.state === "ACTOR_STATE_RESUMING") {
    if (userID) {
      await currentGrant(ctx, sql, userID, true, sourceOnly);
      await egress(ctx);
      allow(ctx, before.metadata.uid);
      await ctx.call("ResumeActor", { actor: ctx.ref });
      return observe(ctx, sql, await binding(ctx, sql));
    }
    allow(ctx, before.metadata.uid);
    return before;
  }
  if (before.status.state === "ACTOR_STATE_CRASHED") await recordCrashedAttemptIn(ctx, sql, before);
  if (before.status.state !== "ACTOR_STATE_SUSPENDED")
    throw new CommandError("unavailable", "Native Actor is not suspended; cannot resume right now");
  if (userID) await currentGrant(ctx, sql, userID, true, sourceOnly);
  await egress(ctx);
  await updateAttemptIn(
    sql,
    ctx.attemptID,
    {
      state: "starting",
      failure: null,
      meta: expression`${runtimeAttempt.meta} - 'computeWaitReason'`,
      updatedAt: expression`now()`,
    },
    [notInArray(runtimeAttempt.state, ["stopping", "stopped"])],
  );
  allow(ctx, before.metadata.uid);
  return dispatchResumeRPC(ctx, sql, userID);
}

function startExecution(ctx: SubstrateExecContext, userID: string, sourceOnly = false) {
  const grantMode = sourceOnly ? ("start" as const) : false;
  return locked(ctx, async (sql) => {
    const workspace = await currentGrant(ctx, sql, userID, false, grantMode);
    if (
      ctx.workspaceID &&
      !workspace.changeID &&
      (!("ownerID" in workspace) ||
        !workspace.ownerID ||
        personalWorkspaceIdentity(ctx.config.projectID, workspace.ownerID).workspaceID !==
          ctx.workspaceID)
    )
      throw new CommandError("forbidden", "Native owned Workspace identity differs");
    const [existing] = await sql<{ id: string }[]>`
      SELECT id FROM kabiro.runtime_attempt WHERE id=${ctx.attemptID} AND atespace IS NOT NULL`;
    if (!existing) {
      await assertWorkspaceSuccessorEligible(ctx, sql);
      await sql.begin(async (tx) => {
        await createStartIntentIn(ctx, tx, userID, sourceOnly);
        if (workspace.changeID) {
          await drizzleTransaction(tx)
            .update(change)
            .set({
              runtimeAttemptId: ctx.attemptID,
              state: "starting",
              failure: null,
              version: expression`${change.version}+1`,
            })
            .where(eq(change.id, workspace.changeID));
          await notifyChangeById(tx, workspace.changeID);
        }
      });
    }
    let saved = await binding(ctx, sql);
    if (isRetiredBinding(saved)) throw new Error("Native name is retired; it cannot be recreated");
    if (!saved.actorUID) saved = await createNativeActorOnce(ctx, sql, userID, grantMode);
    let actor = await observe(ctx, sql, saved);
    await egress(ctx);
    const markStarting = (clearFailure: boolean) =>
      updateAttemptIn(
        sql,
        ctx.attemptID,
        {
          state: "starting",
          ...(clearFailure ? { failure: null } : {}),
          updatedAt: expression`now()`,
        },
        [eq(runtimeAttempt.state, "create-intended")],
      );
    await markStarting(false);
    actor = await resumeActorIn(ctx, sql, saved, actor, userID, grantMode);
    if (actor.status.state === "ACTOR_STATE_RUNNING") {
      await markStarting(true);
      allow(ctx, actor.metadata.uid);
    }
    return ctx.attemptID;
  });
}

function getExecution(ctx: SubstrateExecContext): Promise<SubstrateActorObservation> {
  return locked(ctx, async (sql) => {
    const saved = await binding(ctx, sql);
    if (saved.deleted)
      return { engine: "substrate", state: "deleted", coldRestart: true, portable: false };
    const actor = await observe(ctx, sql, saved);
    await recordCrashedAttemptIn(ctx, sql, actor);
    return substrateActorView(actor);
  });
}

function resumeExecution(ctx: SubstrateExecContext, userID: string, sourceOnly = false) {
  return locked(ctx, async (sql) => {
    await currentGrant(ctx, sql, userID, true, sourceOnly);
    const saved = await binding(ctx, sql);
    if (isRetiredBinding(saved)) throw new Error("Native Actor is stopping");
    const actor = await resumeActorIn(
      ctx,
      sql,
      saved,
      await observe(ctx, sql, saved),
      userID,
      sourceOnly,
    );
    await recordCrashedAttemptIn(ctx, sql, actor);
    return substrateActorView(actor);
  });
}

async function stoppedWorkRetainedIn(
  ctx: SubstrateExecContext,
  sql: DatabaseTransaction,
  stopID: string,
) {
  const [retained] = await sql<{ state: string; readyAt: Date | null }[]>`
    SELECT a.state, a.ready_at AS "readyAt"
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace w ON w.id=a.workspace_id AND w.project_id=a.project_id AND w.change_id=a.change_id AND w.kind='ticket'
    JOIN kabiro.change c ON c.id=a.change_id AND c.runtime_attempt_id=a.id AND c.session_runtime_attempt_id=a.id
    JOIN kabiro.agent_turn t ON t.id=(c.meta->>'sessionStopTurnId')::uuid AND t.change_id=c.id
      AND t.coding_runtime_attempt_id=a.id AND t.coding_session_id=c.opencode_session_id AND t.coding_prompt_id IS NOT NULL
    WHERE a.id=${ctx.attemptID} AND a.state IN ('paused','ready')
      AND EXISTS(SELECT 1 FROM kabiro.installation_setting WHERE key='maintenance' AND state='enabled')
      AND c.session_state='stopped' AND c.session_stop_pending
      AND (c.meta->>'sessionStopId')::uuid=${stopID}::uuid
      AND (c.meta->>'sessionNativeSessionConfirmedAt') IS NOT NULL
      AND t.state IN ('failed','stopped','completed')
      AND NOT EXISTS(SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=w.id AND n.generation>a.generation AND n.state<>'provisioning')`;
  if (!retained) return false;
  const saved = await binding(ctx, sql);
  if (isRetiredBinding(saved) || !saved.actorUID) return false;
  const actor = await observe(ctx, sql, saved);
  return retained.state === "ready"
    ? retained.readyAt !== null && actor.status.state === "ACTOR_STATE_RUNNING"
    : Boolean(saved.checkpoint) && actor.status.state === "ACTOR_STATE_SUSPENDED";
}

async function authorizeLiveAttempt(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  retainedSourceParent: boolean,
  requireGeneration: boolean,
) {
  const [attempt] = await sql<{ userID: string; sourceOnlyStart: boolean }[]>`
    SELECT a.created_by AS "userID", COALESCE((a.meta->>'sourceOnlyStart')::boolean, false) AS "sourceOnlyStart"
    FROM kabiro.runtime_attempt a
    WHERE a.id=${ctx.attemptID}
      AND (${!requireGeneration} OR (a.generation=${ctx.config.generation} AND NOT EXISTS(
        SELECT 1 FROM kabiro.runtime_attempt n WHERE n.workspace_id=a.workspace_id AND n.generation>a.generation AND n.state<>'provisioning')))
      AND (a.state IN ('starting','ready') OR (${retainedSourceParent} AND a.state IN ('failed','pausing') AND (${requireGeneration} OR EXISTS(
        SELECT 1 FROM kabiro.development_workspace w WHERE w.id=a.workspace_id AND w.kind='personal'
          AND ((a.ready_at IS NULL AND a.failure IS NOT NULL) OR (a.state='pausing' AND a.ready_at IS NOT NULL))))))`;
  if (!attempt) return false;
  const workspaceID = ctx.workspaceID;
  if (
    requireGeneration &&
    retainedSourceParent &&
    workspaceID &&
    (await sql.begin((tx) => substrateRetainedSourceIn(tx, workspaceID, ctx.attemptID)))
  )
    return true;
  await authorizeWithPrincipalFallback(
    ctx,
    sql,
    retainedSourceParent,
    attempt.sourceOnlyStart ? attempt.userID : null,
  );
  return true;
}

function recoverExecution(ctx: SubstrateExecContext) {
  return locked(ctx, async (sql) => {
    const [present] = await sql<{ id: string }[]>`
      SELECT id FROM kabiro.runtime_attempt WHERE id=${ctx.attemptID} AND atespace IS NOT NULL`;
    if (!present) return;
    const saved = await binding(ctx, sql);
    if (saved.stopping) return stopIn(ctx, sql);
    if (saved.deleted || !saved.actorUID) return;
    const actor = await observe(ctx, sql, saved);
    if (actor.status.state === "ACTOR_STATE_CRASHED")
      return recordCrashedAttemptIn(ctx, sql, actor);
    const workspaceID = ctx.workspaceID;
    if (
      workspaceID &&
      actor.status.state === "ACTOR_STATE_RUNNING" &&
      (await sql.begin((tx) => substrateRetainedSourceIn(tx, workspaceID, ctx.attemptID)))
    ) {
      allow(ctx, actor.metadata.uid);
      return;
    }
    if (actor.status.state === "ACTOR_STATE_RESUMING") {
      await resumeActorIn(
        ctx,
        sql,
        saved,
        actor,
        await resolveExecutionPrincipal(ctx, sql, Boolean(ctx.workspaceID)),
      );
      return;
    }
    if (["ACTOR_STATE_SUSPENDING", "ACTOR_STATE_SUSPENDED"].includes(actor.status.state)) {
      const [pausing] = await sql<
        { id: string }[]
      >`SELECT id FROM kabiro.runtime_attempt WHERE id=${ctx.attemptID} AND state='pausing'`;
      if (pausing) await suspendIn(ctx, sql);
      return;
    }
    if (
      actor.status.state === "ACTOR_STATE_RUNNING" &&
      (await authorizeLiveAttempt(ctx, sql, Boolean(ctx.workspaceID), false))
    )
      allow(ctx, actor.metadata.uid);
  });
}

function authorizeConnectorRequest(ctx: SubstrateExecContext, request: Request) {
  if (
    request.headers.get("x-kabiro-runtime-attempt") !== ctx.attemptID ||
    request.headers.get("x-kabiro-runtime-generation") !== String(ctx.config.generation)
  )
    return false;
  const authorize = async () => {
    const sql = ctx.database.client;
    const saved = await binding(ctx, sql);
    if (
      !saved.actorUID ||
      saved.stopping ||
      saved.deleted ||
      request.headers.get("x-kabiro-runtime-actor-uid") !== saved.actorUID
    )
      return false;
    const retainedSourceParent = Boolean(
      ctx.workspaceID && request.headers.get("x-kabiro-connector-role") === "parent",
    );
    return authorizeLiveAttempt(ctx, sql, retainedSourceParent, true);
  };
  return trackNativeOperation(authorize()).catch(() => false);
}

export function createSubstrateExecution(
  database: Database,
  hub: RuntimeHub,
  secret: string,
  input:
    | SubstrateConfiguration
    | SubstrateVerificationConfiguration
    | SubstrateIsolatedConfiguration,
  shutdownCoding: CodingRuntimeShutdown,
  rpc?: SubstrateCall,
) {
  const ctx = createSubstrateExecContext(database, hub, secret, input, shutdownCoding, rpc);
  return {
    stoppedWorkRetainedIn: (sql: DatabaseTransaction, stopID: string) =>
      stoppedWorkRetainedIn(ctx, sql, stopID),
    recover: () => recoverExecution(ctx),
    start: (userID: string, sourceOnly = false) => startExecution(ctx, userID, sourceOnly),
    get: () => getExecution(ctx),
    resume: (userID: string, sourceOnly = false) => resumeExecution(ctx, userID, sourceOnly),
    suspend: (options?: { durability?: SuspendDurability }) =>
      locked(ctx, (sql) => suspendIn(ctx, sql, options)),
    stop: () => locked(ctx, (sql) => stopIn(ctx, sql)),
    authorizeConnector: (request: Request) => authorizeConnectorRequest(ctx, request),
  };
}
