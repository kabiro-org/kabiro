import {
  and,
  desc,
  eq,
  exists,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyChangeById, notifyInvalidation } from "#db/invalidation";
import {
  agentTurn,
  change,
  developmentWorkspace,
  installationSetting,
  project,
  projectRelease,
  runtimeAttempt,
  verification,
} from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import {
  type NativeActor,
  nativeActor,
  nativeSnapshot,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
import type { CodingRuntimeShutdown } from "../../agents/agent/api";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "./hub";
import { isResourceExhaustedError, resumeWithIdlePreemption } from "./idle";
import { trackNativeOperation } from "./native-lock";
import {
  boundNativeCreateRejected,
  invalidateVerifiedSubstrateMetadata,
  type SubstrateActorObservation,
  substrateActorView,
} from "./substrate-configuration";
import {
  allow,
  authorizeWithPrincipalFallback,
  type Binding,
  binding,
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
  profile,
  recordCrashedAttemptIn,
  remember,
  requireDurableROOTFS,
  requireROOTFSSnapshot,
  requireSettledBootstrap,
  resolveExecutionPrincipal,
  retainedTicketPause,
  runtimeActorObservationSchema,
  type SubstrateConfiguration,
  type SubstrateExecContext,
  type SubstrateIsolatedConfiguration,
  type SubstrateVerificationConfiguration,
  stopIn,
  suspendIn,
  toRuntimeActorObservation,
  updateAttemptIn,
  validateObservation,
} from "./substrate-exec-actor";
import {
  latestWorkspaceAttemptWhere,
  substrateRetainedSourceIn,
  substrateWorkspaceGrantIn,
  substrateWorkspaceRevisionIn,
} from "./substrate-grant";
import { substrateIsolatedGrantIn } from "./substrate-isolated-grant";
import { matchesSourceTag } from "./substrate-observation";
import { substrateVerificationGrantIn } from "./substrate-verification-grant";

export {
  requireDurableROOTFS,
  requireSubstrateActor,
  type SubstrateConfiguration,
  type SubstrateIsolatedConfiguration,
  type SubstrateVerificationConfiguration,
  substrateActorSelector,
  substrateTemplateSHA256,
} from "./substrate-exec-actor";

type ExecSQL = SubstrateExecContext["database"]["client"];
type ExecTx = DatabaseTransaction;

async function assertWorkspaceSuccessorEligible(ctx: SubstrateExecContext, sql: ExecSQL) {
  const [prior] = await drizzleTransaction(sql)
    .select({
      id: runtimeAttempt.id,
      generation: runtimeAttempt.generation,
      state: runtimeAttempt.state,
      actorUID: runtimeAttempt.actorUid,
      deleted: expression<boolean>`${runtimeAttempt.deletedAt} IS NOT NULL`,
    })
    .from(runtimeAttempt)
    .where(
      and(
        ne(runtimeAttempt.state, "provisioning"),
        or(
          ctx.workspaceID ? eq(runtimeAttempt.workspaceId, ctx.workspaceID) : undefined,
          eq(runtimeAttempt.id, ctx.attemptID),
        ),
      ),
    )
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1);
  if (!prior) {
    if (ctx.workspaceID && ctx.config.generation !== 1)
      throw new Error("Native Workspace begins with generation one");
    return;
  }
  const [retained] =
    ctx.workspaceID && prior.actorUID
      ? await drizzleTransaction(sql)
          .select({ workspaceID: developmentWorkspace.id })
          .from(developmentWorkspace)
          .innerJoin(
            runtimeAttempt,
            and(
              eq(runtimeAttempt.id, ctx.attemptID),
              eq(runtimeAttempt.workspaceId, developmentWorkspace.id),
              eq(runtimeAttempt.generation, ctx.config.generation),
              isNotNull(runtimeAttempt.provisionIntent),
            ),
          )
          .where(eq(developmentWorkspace.id, ctx.workspaceID))
      : [];
  if (
    !retained ||
    prior.id === ctx.attemptID ||
    prior.generation + 1 !== ctx.config.generation ||
    prior.state !== "stopped" ||
    !prior.deleted
  )
    throw new Error("Native Workspace successor requires confirmed cleanup of its predecessor");
}

async function createStartIntentIn(
  ctx: SubstrateExecContext,
  tx: ExecTx,
  userID: string,
  sourceOnly = false,
) {
  const db = drizzleTransaction(tx);
  if (ctx.verificationID) {
    const grant = await substrateVerificationGrantIn(
      tx,
      ctx.config.projectID,
      ctx.verificationID,
      ctx.attemptID,
      userID,
    );
    await insertAttemptIntentIn(ctx, tx, {
      projectId: ctx.config.projectID,
      verificationId: ctx.verificationID,
      isolatedKind: "verification",
      revision: grant.revision,
      userID,
    });
    const [bound] = await db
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
    const isolated = ctx.isolated;
    const projectId = ctx.config.projectID;
    const grant = await substrateIsolatedGrantIn(tx, projectId, isolated, ctx.attemptID, userID);
    await insertAttemptIntentIn(ctx, tx, {
      projectId,
      isolatedOwnerId: isolated.isolatedID,
      isolatedKind: isolated.isolatedKind,
      revision: grant.revision,
      userID,
    });
    if (isolated.isolatedKind === "publication") {
      const linked = await db
        .update(projectRelease)
        .set({
          attempt: expression`${projectRelease.attempt} || jsonb_build_object('runtimeAttemptId', ${ctx.attemptID}::text, 'updatedAt', now()::text)`,
        })
        .where(
          and(
            isNotNull(projectRelease.attempt),
            expression`${projectRelease.attempt}->>'id' = ${isolated.isolatedID}`,
            expression`(${projectRelease.attempt}->>'runtimeAttemptId') IS NULL`,
            expression`${projectRelease.attempt}->>'state' = 'running'`,
          ),
        )
        .returning({ id: projectRelease.id });
      if (linked.length !== 1)
        throw new Error("Publication execution owner changed before binding");
      const pid = ctx.config.projectID;
      await notifyInvalidation(tx, [
        { projectId: pid, scope: "system" },
        { projectId: pid, scope: "releases" },
      ]);
    } else if (isolated.promotionID) {
      const linked = await db
        .update(change)
        .set({
          stagingPromotions: expression`(
            SELECT COALESCE(jsonb_agg(
              CASE
                WHEN el->>'id' = ${isolated.promotionID}
                  AND (el->>'replacementRuntimeAttemptId') IS NULL
                  AND el->>'state' = 'pending'
                THEN el || jsonb_build_object('replacementRuntimeAttemptId', ${ctx.attemptID}::text, 'state', 'starting', 'updatedAt', now())
                ELSE el
              END ORDER BY idx
            ), '[]'::jsonb)
            FROM jsonb_array_elements(${change.stagingPromotions}) WITH ORDINALITY AS t(el, idx)
          )`,
        })
        .where(
          and(
            eq(change.projectId, ctx.config.projectID),
            expression`EXISTS (SELECT 1 FROM jsonb_array_elements(${change.stagingPromotions}) AS el WHERE el->>'id' = ${isolated.promotionID} AND (el->>'replacementRuntimeAttemptId') IS NULL AND el->>'state' = 'pending')`,
          ),
        )
        .returning({ id: change.id });
      if (linked.length !== 1) throw new Error("Promotion execution owner changed before binding");
      if (linked[0]) await notifyChangeById(tx, linked[0].id, { releases: true });
    } else {
      const predecessor = alias(runtimeAttempt, "predecessor");
      const linked = await db
        .update(project)
        .set({
          stagingPreview: expression`jsonb_set(jsonb_set(${project.stagingPreview}, '{state}', '"attached"'::jsonb), '{runtimeAttemptId}', to_jsonb(${ctx.attemptID}::text))`,
          updatedAt: expression`now()`,
        })
        .where(
          and(
            eq(project.id, ctx.config.projectID),
            isNotNull(project.stagingPreview),
            expression`${project.stagingPreview}->>'revision' = ${grant.revision}`,
            or(
              expression`(${project.stagingPreview}->>'runtimeAttemptId') IS NULL`,
              exists(
                db
                  .select({ id: predecessor.id })
                  .from(predecessor)
                  .where(
                    and(
                      eq(
                        predecessor.id,
                        expression`(${project.stagingPreview}->>'runtimeAttemptId')::uuid`,
                      ),
                      eq(predecessor.state, "stopped"),
                      isNotNull(predecessor.deletedAt),
                    ),
                  ),
              ),
            ),
          ),
        )
        .returning({ projectID: project.id });
      if (linked.length !== 1) throw new Error("Staging Preview changed before binding");
      await notifyInvalidation(tx, { projectId: ctx.config.projectID, scope: "lifecycle" });
    }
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
  const [provision] = await db
    .select({ revision: expression<string>`${runtimeAttempt.provisionIntent}->>'revision'` })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        eq(runtimeAttempt.workspaceId, ctx.workspaceID),
        eq(runtimeAttempt.generation, ctx.config.generation),
        isNotNull(runtimeAttempt.provisionIntent),
      ),
    );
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

async function persistInitialStartIntentIn(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  userID: string,
  changeID: string | null,
  sourceOnly = false,
) {
  await assertWorkspaceSuccessorEligible(ctx, sql);
  await sql.begin(async (tx) => {
    await createStartIntentIn(ctx, tx, userID, sourceOnly);
    if (changeID) {
      await drizzleTransaction(tx)
        .update(change)
        .set({
          runtimeAttemptId: ctx.attemptID,
          state: "starting",
          failure: null,
          version: expression`${change.version}+1`,
        })
        .where(eq(change.id, changeID));
      await notifyChangeById(tx, changeID);
    }
  });
}

async function createNativeActorOnce(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  userID: string,
  grantMode: boolean | "start" = false,
) {
  await currentGrant(ctx, sql, userID, true, grantMode);
  if (await getActor(ctx)) throw new Error("Foreign or already-existing Actor was not adopted");
  await patchAttemptMetaIn(
    sql,
    ctx.attemptID,
    expression`${runtimeAttempt.meta} || jsonb_build_object('createAttemptedAt', now()::text)`,
    [expression`(${runtimeAttempt.meta}->>'createAttemptedAt') IS NULL`],
  );
  const saved = await binding(ctx, sql);
  invalidateVerifiedSubstrateMetadata(ctx.atespace, ctx.actorName, "actor");
  let created: unknown;
  try {
    created = await ctx.call("CreateActor", {
      actor: {
        metadata: ctx.ref,
        actorTemplate: { atespace: ctx.atespace, name: ctx.templateName },
        workerSelector: { matchLabels: ctx.retainedIntent.actorSelector },
        ...(ctx.config.sourceTag ? { sourceTag: ctx.config.sourceTag } : {}),
      },
    });
  } catch (error) {
    if (boundNativeCreateRejected(error))
      await patchAttemptMetaIn(
        sql,
        ctx.attemptID,
        expression`${runtimeAttempt.meta} || '{"createRejected":true}'::jsonb`,
      );
    throw error;
  }
  await remember(ctx, sql, saved, created);
  return binding(ctx, sql);
}

async function recordCapacityWaitOnExhausted(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  userID: string,
  sourceOnly: boolean | "start",
) {
  let waiting = false;
  try {
    const saved = await binding(ctx, sql);
    const actor = await observe(ctx, sql, saved);
    if (
      saved.stopping ||
      saved.deleted ||
      actor.status.state !== "ACTOR_STATE_SUSPENDED" ||
      actor.status.workerAssignment ||
      !matchesSourceTag(actor.sourceTag, saved.intent.sourceTag)
    )
      return false;
    const hasUnrecordedProgress =
      Boolean(actor.status.lastAssignedGeneration) || Boolean(actor.status.snapshots?.length);
    await sql.begin(async (tx) => {
      const db = drizzleTransaction(tx);
      const baseWhere = [
        eq(runtimeAttempt.id, ctx.attemptID),
        eq(runtimeAttempt.projectId, ctx.config.projectID),
        eq(runtimeAttempt.generation, ctx.config.generation),
        eq(runtimeAttempt.state, "starting"),
      ];
      if (ctx.workspaceID) {
        if (saved.checkpoint)
          requireDurableROOTFS(actor, saved, nativeSnapshot.parse(saved.checkpoint));
        else if (hasUnrecordedProgress) return;
        const [current] = await db
          .select({ id: runtimeAttempt.id })
          .from(runtimeAttempt)
          .where(
            and(
              ...baseWhere,
              eq(runtimeAttempt.workspaceId, ctx.workspaceID),
              or(expression`${saved.checkpoint !== null}`, isNull(runtimeAttempt.readyAt)),
              latestWorkspaceAttemptWhere(),
            ),
          );
        if (!current) return;
        if (sourceOnly) await currentGrant(ctx, tx, userID, true, sourceOnly);
        else await substrateWorkspaceGrantIn(ctx.database, tx, ctx.workspaceID, userID, true);
      } else if (ctx.verificationID) {
        if (saved.checkpoint !== null || hasUnrecordedProgress) return;
        await substrateVerificationGrantIn(
          tx,
          ctx.config.projectID,
          ctx.verificationID,
          ctx.attemptID,
          userID,
        );
        const [current] = await db
          .select({ id: runtimeAttempt.id })
          .from(runtimeAttempt)
          .innerJoin(verification, eq(verification.id, runtimeAttempt.verificationId))
          .innerJoin(change, eq(change.id, verification.changeId))
          .where(
            and(
              ...baseWhere,
              eq(runtimeAttempt.verificationId, ctx.verificationID),
              eq(runtimeAttempt.isolatedKind, "verification"),
              isNull(runtimeAttempt.workspaceId),
              isNull(runtimeAttempt.changeId),
              eq(runtimeAttempt.revision, verification.commitSha),
              isNull(runtimeAttempt.readyAt),
              inArray(verification.state, ["pending", "runner-starting"]),
              eq(verification.runtimeAttemptId, runtimeAttempt.id),
              eq(verification.commitSha, change.headSha),
            ),
          );
        if (!current) return;
      } else {
        return;
      }
      await patchAttemptMetaIn(
        tx,
        ctx.attemptID,
        expression`${runtimeAttempt.meta} || '{"computeWaitReason":"compute-capacity"}'::jsonb`,
        [expression`(${runtimeAttempt.meta}->>'computeWaitReason') IS NULL`],
        true,
        true,
      );
      const [hold] = await db
        .select({ reason: expression<string | null>`${runtimeAttempt.meta}->>'computeWaitReason'` })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, ctx.attemptID));
      waiting = hold?.reason === "compute-capacity";
    });
  } catch {
    // A lost observation, newer candidate, callback or Stop cannot turn
    // the rejected call into success or overwrite its original failure.
  }
  return waiting;
}

async function dispatchResumeRPC(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  userID: string | null,
  sourceOnly: boolean | "start",
) {
  const canWait = Boolean((ctx.verificationID || ctx.workspaceID) && userID);
  try {
    await resumeWithIdlePreemption(
      () => ctx.call("ResumeActor", { actor: ctx.ref }),
      ctx.attemptID,
      canWait,
      ctx.hub,
    );
  } catch (cause) {
    if (canWait && userID && isResourceExhaustedError(cause)) {
      if ((await recordCapacityWaitOnExhausted(ctx, sql, userID, sourceOnly)) && ctx.workspaceID)
        throw new CommandError(
          "unavailable",
          "Waiting for available compute capacity — will start automatically when a slot frees up.",
        );
    }
    try {
      const value = await getActor(ctx);
      const parsed = value ? nativeActor.safeParse(value) : null;
      if (parsed?.success && parsed.data.status.state === "ACTOR_STATE_CRASHED") {
        await recordCrashedAttemptIn(ctx, sql, await observe(ctx, sql, await binding(ctx, sql)));
      }
    } catch {
      // Preserve the original ResumeActor error if re-observation fails.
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
  if (before.status.state === "ACTOR_STATE_SUSPENDED") {
    const actual =
      saved.checkpoint || before.status.lastAssignedGeneration
        ? requireDurableROOTFS(before, saved)
        : null;
    const savedUUID = saved.checkpoint ? nativeSnapshot.parse(saved.checkpoint).uuid : null;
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
  if (saved.checkpoint) requireDurableROOTFS(before, saved, nativeSnapshot.parse(saved.checkpoint));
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
  return dispatchResumeRPC(ctx, sql, userID, sourceOnly);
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
    const [existing] = await drizzleTransaction(sql)
      .select({ attemptID: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(and(eq(runtimeAttempt.id, ctx.attemptID), isNotNull(runtimeAttempt.atespace)));
    if (!existing)
      await persistInitialStartIntentIn(ctx, sql, userID, workspace.changeID, sourceOnly);
    let saved = await binding(ctx, sql);
    if (isRetiredBinding(saved)) throw new Error("Native name is retired; it cannot be recreated");
    await profile(ctx);
    if (!saved.attemptedAt) saved = await createNativeActorOnce(ctx, sql, userID, grantMode);
    let actor = await observe(ctx, sql, saved);
    await requireSettledBootstrap(ctx, sql, saved, actor.status.lastAssignedGeneration);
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
    if (actor.status.state === "ACTOR_STATE_CRASHED") await recordCrashedAttemptIn(ctx, sql, actor);
    if (actor.status.state === "ACTOR_STATE_SUSPENDED" && saved.checkpoint)
      requireDurableROOTFS(actor, saved, nativeSnapshot.parse(saved.checkpoint));
    return substrateActorView(actor);
  });
}

function resumeExecution(ctx: SubstrateExecContext, userID: string, sourceOnly = false) {
  return locked(ctx, async (sql) => {
    await currentGrant(ctx, sql, userID, true, sourceOnly);
    const saved = await binding(ctx, sql);
    if (isRetiredBinding(saved)) throw new Error("Native Actor is stopping");
    const before = await observe(ctx, sql, saved);
    await requireSettledBootstrap(ctx, sql, saved, before.status.lastAssignedGeneration);
    const actor = await resumeActorIn(ctx, sql, saved, before, userID, sourceOnly);
    if (actor.status.state === "ACTOR_STATE_CRASHED") await recordCrashedAttemptIn(ctx, sql, actor);
    return substrateActorView(actor);
  });
}

async function stoppedWorkRetainedIn(
  ctx: SubstrateExecContext,
  sql: DatabaseTransaction,
  stopID: string,
) {
  const db = drizzleTransaction(sql);
  const [retained] = await db
    .select({
      id: runtimeAttempt.id,
      state: runtimeAttempt.state,
      readyAt: runtimeAttempt.readyAt,
    })
    .from(runtimeAttempt)
    .innerJoin(
      developmentWorkspace,
      and(
        eq(developmentWorkspace.id, runtimeAttempt.workspaceId),
        eq(developmentWorkspace.projectId, runtimeAttempt.projectId),
        eq(developmentWorkspace.changeId, runtimeAttempt.changeId),
        eq(developmentWorkspace.kind, "ticket"),
      ),
    )
    .innerJoin(
      change,
      and(
        eq(change.id, runtimeAttempt.changeId),
        eq(change.runtimeAttemptId, runtimeAttempt.id),
        eq(change.sessionRuntimeAttemptId, runtimeAttempt.id),
      ),
    )
    .innerJoin(
      agentTurn,
      and(
        eq(agentTurn.id, expression`(${change.meta}->>'sessionStopTurnId')::uuid`),
        eq(agentTurn.changeId, change.id),
        eq(agentTurn.codingRuntimeAttemptId, runtimeAttempt.id),
        eq(agentTurn.codingSessionId, change.opencodeSessionId),
        isNotNull(agentTurn.codingPromptId),
      ),
    )
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        inArray(runtimeAttempt.state, ["paused", "ready"]),
        exists(
          db
            .select({ key: installationSetting.key })
            .from(installationSetting)
            .where(
              and(
                eq(installationSetting.key, "maintenance"),
                eq(installationSetting.state, "enabled"),
              ),
            ),
        ),
        eq(change.sessionState, "stopped"),
        eq(change.sessionStopPending, true),
        expression`(${change.meta}->>'sessionStopId')::uuid = ${stopID}::uuid`,
        expression`(${change.meta}->>'sessionNativeSessionConfirmedAt') IS NOT NULL`,
        inArray(agentTurn.state, ["failed", "stopped", "completed"]),
        latestWorkspaceAttemptWhere(runtimeAttempt, developmentWorkspace.id),
      ),
    );
  if (!retained) return false;
  const saved = await binding(ctx, sql);
  if (isRetiredBinding(saved) || !saved.actorUID || !saved.attemptedAt) return false;
  const actor = await observe(ctx, sql, saved);
  if (retained.state === "ready")
    return retained.readyAt !== null && actor.status.state === "ACTOR_STATE_RUNNING";
  if (!saved.checkpoint) return false;
  requireDurableROOTFS(actor, saved, nativeSnapshot.parse(saved.checkpoint));
  return true;
}

async function recoverRunningExecutionIn(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  actorUID: string,
) {
  if (await retainedTicketPause(ctx, sql)) {
    allow(ctx, actorUID);
    if (ctx.hub.sourceConnected(ctx.attemptID)) await suspendIn(ctx, sql);
    return;
  }
  const db = drizzleTransaction(sql);
  const [attempt] = await db
    .select({
      userID: runtimeAttempt.createdBy,
      sourceOnlyStart: expression<boolean>`COALESCE((${runtimeAttempt.meta}->>'sourceOnlyStart')::boolean, false)`,
    })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        or(
          inArray(runtimeAttempt.state, ["starting", "ready"]),
          and(
            expression`${Boolean(ctx.workspaceID)}`,
            inArray(runtimeAttempt.state, ["failed", "pausing"]),
            exists(
              db
                .select({ workspaceID: developmentWorkspace.id })
                .from(developmentWorkspace)
                .where(
                  and(
                    eq(developmentWorkspace.id, runtimeAttempt.workspaceId),
                    eq(developmentWorkspace.kind, "personal"),
                    or(
                      and(isNull(runtimeAttempt.readyAt), isNotNull(runtimeAttempt.failure)),
                      and(eq(runtimeAttempt.state, "pausing"), isNotNull(runtimeAttempt.readyAt)),
                    ),
                  ),
                ),
            ),
          ),
        ),
      ),
    );
  if (!attempt) return;
  await authorizeWithPrincipalFallback(
    ctx,
    sql,
    Boolean(ctx.workspaceID),
    attempt.sourceOnlyStart ? attempt.userID : null,
  );
  allow(ctx, actorUID);
}

function recoverExecution(ctx: SubstrateExecContext) {
  return locked(ctx, async (sql) => {
    const [present] = await drizzleTransaction(sql)
      .select({ attemptID: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(and(eq(runtimeAttempt.id, ctx.attemptID), isNotNull(runtimeAttempt.atespace)));
    if (!present) return;
    const saved = await binding(ctx, sql);
    if (saved.stopping) return stopIn(ctx, sql);
    if (saved.deleted || !saved.attemptedAt) return;
    const actor = await observe(ctx, sql, saved);
    if (actor.status.state === "ACTOR_STATE_CRASHED") {
      await recordCrashedAttemptIn(ctx, sql, actor);
      return;
    }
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
      const principal = await resolveExecutionPrincipal(ctx, sql, Boolean(ctx.workspaceID));
      await resumeActorIn(ctx, sql, saved, actor, principal);
      return;
    }
    if (["ACTOR_STATE_SUSPENDING", "ACTOR_STATE_SUSPENDED"].includes(actor.status.state)) {
      const [pausing] = await drizzleTransaction(sql)
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(and(eq(runtimeAttempt.id, ctx.attemptID), eq(runtimeAttempt.state, "pausing")));
      if (pausing) await suspendIn(ctx, sql);
      return;
    }
    if (actor.status.state === "ACTOR_STATE_RUNNING")
      await recoverRunningExecutionIn(ctx, sql, actor.metadata.uid);
  });
}

async function observeConnectorAllocation(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  saved: Awaited<ReturnType<typeof binding>>,
  actorUID: string,
) {
  await profile(ctx);
  const value = await getActor(ctx);
  if (!value) throw new Error("Original native Actor not observed");
  const actor = validateObservation(saved, value);
  if (actor.status.state === "ACTOR_STATE_RESUMING") {
    if (!actor.status.workerAssignment)
      throw new Error("Native Resume allocation is missing worker assignment");
    if (saved.checkpoint === null) {
      if (actor.status.lastAssignedGeneration || actor.status.snapshots?.length)
        throw new Error("Initial native Resume acquired an unrecorded checkpoint");
    } else {
      requireROOTFSSnapshot(actor, saved, nativeSnapshot.parse(saved.checkpoint));
    }
    if (
      saved.observation &&
      runtimeActorObservationSchema.parse(saved.observation).state === "ACTOR_STATE_SUSPENDED"
    ) {
      await drizzleTransaction(sql)
        .update(runtimeAttempt)
        .set({ observation: toRuntimeActorObservation(actor, saved) })
        .where(
          and(
            eq(runtimeAttempt.id, ctx.attemptID),
            eq(runtimeAttempt.actorUid, actorUID),
            eq(runtimeAttempt.observation, saved.observation),
            notInArray(runtimeAttempt.state, ["stopping", "stopped"]),
            isNull(runtimeAttempt.deletedAt),
          ),
        );
    }
  }
  return actor;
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
    const actorUID = saved.actorUID;
    if (
      !actorUID ||
      saved.stopping ||
      saved.deleted ||
      request.headers.get("x-kabiro-runtime-actor-uid") !== actorUID
    )
      return false;
    const retainedSourceParent = Boolean(
      ctx.workspaceID && request.headers.get("x-kabiro-connector-role") === "parent",
    );
    const allocation = () => observeConnectorAllocation(ctx, sql, saved, actorUID);
    const [attempt] = await drizzleTransaction(sql)
      .select({
        userID: runtimeAttempt.createdBy,
        sourceOnlyStart: expression<boolean>`COALESCE((${runtimeAttempt.meta}->>'sourceOnlyStart')::boolean, false)`,
      })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, ctx.attemptID),
          eq(runtimeAttempt.generation, ctx.config.generation),
          or(
            inArray(runtimeAttempt.state, ["starting", "ready"]),
            and(
              expression`${retainedSourceParent}`,
              inArray(runtimeAttempt.state, ["failed", "pausing"]),
            ),
          ),
          latestWorkspaceAttemptWhere(),
        ),
      );
    if (!attempt) return false;
    if (retainedSourceParent) {
      if (await retainedTicketPause(ctx, sql))
        return (await allocation()).status.state === "ACTOR_STATE_RUNNING";
      const workspaceID = ctx.workspaceID;
      if (
        workspaceID &&
        (await sql.begin((tx) => substrateRetainedSourceIn(tx, workspaceID, ctx.attemptID)))
      ) {
        const actor = await allocation();
        if (!(await sql.begin((tx) => substrateRetainedSourceIn(tx, workspaceID, ctx.attemptID))))
          return false;
        return ["ACTOR_STATE_RUNNING", "ACTOR_STATE_RESUMING"].includes(actor.status.state);
      }
    }
    const { principal, grantMode } = await authorizeWithPrincipalFallback(
      ctx,
      sql,
      retainedSourceParent,
      attempt.sourceOnlyStart ? attempt.userID : null,
    );
    const actor = await allocation();
    await currentGrant(ctx, sql, principal, false, grantMode);
    return ["ACTOR_STATE_RUNNING", "ACTOR_STATE_RESUMING"].includes(actor.status.state);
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
    suspend: () => locked(ctx, (sql) => suspendIn(ctx, sql)),
    stop: () => locked(ctx, (sql) => stopIn(ctx, sql)),
    authorizeConnector: (request: Request) => authorizeConnectorRequest(ctx, request),
  };
}
