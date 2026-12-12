import { and, eq, exists, sql as expression, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { change, project, projectRelease, runtimeAttempt, verification } from "#db/schema";
import {
  type NativeActor,
  nativeActor,
  nativeSnapshot,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { requireStoppedAgentInputsIn } from "../../agents/agent/api";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { removeRuntimeRepository } from "./git-http";
import {
  allow,
  type Binding,
  binding,
  currentGrant,
  type Database,
  egress,
  getActor,
  insertAttemptIntentIn,
  observe,
  profile,
  remember,
  requireDurableROOTFS,
  requireRecordedPause,
  requireSubstrateActor,
  retainedBootstrap,
  retainedPauseProgress,
  type SubstrateExecContext,
  type SubstrateIsolatedConfiguration,
} from "./substrate-exec-actor";
import {
  latestWorkspaceAttemptWhere,
  substrateUnsettledBootstrapIn,
  substrateWorkspaceGrantIn,
} from "./substrate-grant";
import { substrateIsolatedGrantIn } from "./substrate-isolated-grant";
import { substrateVerificationGrantIn } from "./substrate-verification-grant";

export async function createVerificationStartIntentIn(
  ctx: SubstrateExecContext,
  tx: DatabaseTransaction,
  verificationID: string,
  userID: string,
) {
  const grant = await substrateVerificationGrantIn(
    tx,
    ctx.config.projectID,
    verificationID,
    ctx.attemptID,
    userID,
  );
  await insertAttemptIntentIn(ctx, tx, {
    projectId: ctx.config.projectID,
    verificationId: verificationID,
    isolatedKind: "verification",
    revision: grant.revision,
    userID,
  });
  await drizzleTransaction(tx)
    .update(verification)
    .set({
      runtimeAttemptId: ctx.attemptID,
      state: "runner-starting",
      updatedAt: expression`now()`,
    })
    .where(and(eq(verification.id, verificationID), isNull(verification.runtimeAttemptId)));
}

export async function createIsolatedStartIntentIn(
  ctx: SubstrateExecContext,
  tx: DatabaseTransaction,
  isolated: SubstrateIsolatedConfiguration,
  userID: string,
) {
  const db = drizzleTransaction(tx);
  const grant = await substrateIsolatedGrantIn(
    tx,
    ctx.config.projectID,
    isolated,
    ctx.attemptID,
    userID,
  );
  await insertAttemptIntentIn(ctx, tx, {
    projectId: ctx.config.projectID,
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
    if (linked.length !== 1) throw new Error("Publication execution owner changed before binding");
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
              THEN el || jsonb_build_object(
                'replacementRuntimeAttemptId', ${ctx.attemptID}::text,
                'state', 'starting',
                'updatedAt', now()
              )
              ELSE el
            END
            ORDER BY idx
          ), '[]'::jsonb)
          FROM jsonb_array_elements(${change.stagingPromotions}) WITH ORDINALITY AS t(el, idx)
        )`,
      })
      .where(
        and(
          eq(change.projectId, ctx.config.projectID),
          expression`EXISTS (
            SELECT 1 FROM jsonb_array_elements(${change.stagingPromotions}) AS el
            WHERE el->>'id' = ${isolated.promotionID}
              AND (el->>'replacementRuntimeAttemptId') IS NULL
              AND el->>'state' = 'pending'
          )`,
        ),
      )
      .returning({ id: change.id });
    if (linked.length !== 1) throw new Error("Promotion execution owner changed before binding");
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
  }
}

async function recordCapacityWaitOnExhausted(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  userID: string,
  sourceOnly: boolean | "start",
) {
  let waiting = false;
  try {
    const saved = await binding(ctx, sql);
    const actor = await observe(ctx, sql, saved);
    if (
      saved.deleting ||
      saved.deleted ||
      actor.status.state !== "ACTOR_STATE_SUSPENDED" ||
      actor.status.workerAssignment ||
      actor.sourceTag !== undefined
    )
      return false;
    await sql.begin(async (tx) => {
      const db = drizzleTransaction(tx);
      if (ctx.workspaceID) {
        if (saved.checkpoint)
          requireDurableROOTFS(actor, saved, nativeSnapshot.parse(saved.checkpoint));
        else if (actor.status.lastAssignedGeneration || actor.status.snapshots?.length) return;
        const [current] = await db
          .select({ id: runtimeAttempt.id })
          .from(runtimeAttempt)
          .where(
            and(
              eq(runtimeAttempt.id, ctx.attemptID),
              eq(runtimeAttempt.workspaceId, ctx.workspaceID),
              eq(runtimeAttempt.projectId, ctx.config.projectID),
              eq(runtimeAttempt.generation, ctx.config.generation),
              eq(runtimeAttempt.state, "starting"),
              isNull(runtimeAttempt.stopIntendedAt),
              or(expression`${saved.checkpoint !== null}`, isNull(runtimeAttempt.readyAt)),
              latestWorkspaceAttemptWhere(),
            ),
          );
        if (!current) return;
        if (sourceOnly) await currentGrant(ctx, tx, userID, true, sourceOnly);
        else await substrateWorkspaceGrantIn(ctx.database, tx, ctx.workspaceID, userID, true);
      } else if (ctx.verificationID) {
        if (
          saved.checkpoint !== null ||
          actor.status.lastAssignedGeneration ||
          actor.status.snapshots?.length
        )
          return;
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
              eq(runtimeAttempt.id, ctx.attemptID),
              eq(runtimeAttempt.projectId, ctx.config.projectID),
              eq(runtimeAttempt.verificationId, ctx.verificationID),
              eq(runtimeAttempt.isolatedKind, "verification"),
              isNull(runtimeAttempt.workspaceId),
              isNull(runtimeAttempt.changeId),
              eq(runtimeAttempt.generation, ctx.config.generation),
              eq(runtimeAttempt.revision, verification.commitSha),
              eq(runtimeAttempt.state, "starting"),
              isNull(runtimeAttempt.readyAt),
              isNull(runtimeAttempt.stopIntendedAt),
              inArray(verification.state, ["pending", "runner-starting"]),
              eq(verification.runtimeAttemptId, runtimeAttempt.id),
              eq(verification.commitSha, change.headSha),
            ),
          );
        if (!current) return;
      } else {
        return;
      }
      await db
        .update(runtimeAttempt)
        .set({
          meta: expression`${runtimeAttempt.meta} || '{"computeWaitReason":"compute-capacity"}'::jsonb`,
          updatedAt: expression`now()`,
        })
        .where(
          and(
            eq(runtimeAttempt.id, ctx.attemptID),
            expression`(${runtimeAttempt.meta}->>'computeWaitReason') IS NULL`,
          ),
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

async function reconcileUnfinishedPauseBeforeResume(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  saved: Binding,
  before: NativeActor,
): Promise<{ saved: Binding; before: NativeActor }> {
  if (before.status.state !== "ACTOR_STATE_SUSPENDED") return { saved, before };
  const actual =
    saved.checkpoint || before.status.lastAssignedGeneration
      ? requireDurableROOTFS(before, saved)
      : null;
  const savedCheckpointUUID = saved.checkpoint ? nativeSnapshot.parse(saved.checkpoint).uuid : null;
  if (!actual || actual.uuid === savedCheckpointUUID) return { saved, before };
  await suspendIn(ctx, sql);
  const nextSaved = await binding(ctx, sql);
  return { saved: nextSaved, before: await observe(ctx, sql, nextSaved) };
}

export async function recordCrashedAttemptIn(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  actor: NativeActor,
) {
  if (actor.status.state !== "ACTOR_STATE_CRASHED") return;
  const failure =
    actor.status.crash?.message === "killed for exceeding its memory limit"
      ? "Native execution exceeded its memory limit. Its latest filesystem state is not a confirmed recovery point; retained resources were not reverted or replaced."
      : "Native execution crashed. A pending snapshot is not a confirmed recovery point; retained resources were not reverted or replaced.";
  await drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set({ state: "failed", failure, updatedAt: expression`now()` })
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        inArray(runtimeAttempt.state, ["starting", "ready", "pausing", "paused", "failed"]),
        isNull(runtimeAttempt.stopIntendedAt),
        expression`(${runtimeAttempt.state}<>'failed' OR ${runtimeAttempt.failure} IS DISTINCT FROM ${failure})`,
      ),
    );
}

async function dispatchResumeRPC(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  userID: string | null,
  sourceOnly: boolean | "start",
) {
  try {
    await ctx.call("ResumeActor", { actor: ctx.ref });
  } catch (cause) {
    if (
      (ctx.verificationID || ctx.workspaceID) &&
      userID &&
      cause instanceof SubstrateRPCError &&
      cause.code === "ResourceExhausted"
    ) {
      const waiting = await recordCapacityWaitOnExhausted(ctx, sql, userID, sourceOnly);
      if (waiting && ctx.workspaceID)
        throw new CommandError(
          "unavailable",
          "Waiting for available compute capacity — no worker has room for this Workspace yet. Your files are safe; retry shortly.",
        );
    }
    try {
      const value = await getActor(ctx);
      const parsed = value ? nativeActor.safeParse(value) : null;
      if (parsed?.success && parsed.data.status.state === "ACTOR_STATE_CRASHED") {
        const observedAfterError = await observe(ctx, sql, await binding(ctx, sql));
        await recordCrashedAttemptIn(ctx, sql, observedAfterError);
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

export async function resumeActorIn(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  initialSaved: Binding,
  initialBefore: NativeActor,
  userID: string | null,
  sourceOnly: boolean | "start" = false,
) {
  const { saved, before } = await reconcileUnfinishedPauseBeforeResume(
    ctx,
    sql,
    initialSaved,
    initialBefore,
  );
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
  if (before.status.state === "ACTOR_STATE_CRASHED") {
    await recordCrashedAttemptIn(ctx, sql, before);
  }
  if (before.status.state !== "ACTOR_STATE_SUSPENDED")
    throw new CommandError("unavailable", "Native Actor is not suspended; cannot resume right now");
  if (saved.checkpoint) {
    requireDurableROOTFS(before, saved, nativeSnapshot.parse(saved.checkpoint));
  }
  if (userID) await currentGrant(ctx, sql, userID, true, sourceOnly);
  await egress(ctx);
  await drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set({
      state: "starting",
      failure: null,
      meta: expression`${runtimeAttempt.meta} - 'computeWaitReason'`,
      updatedAt: expression`now()`,
    })
    .where(and(eq(runtimeAttempt.id, ctx.attemptID), isNull(runtimeAttempt.stopIntendedAt)));
  allow(ctx, before.metadata.uid);
  return dispatchResumeRPC(ctx, sql, userID, sourceOnly);
}

async function assertFreshPauseAllowed(ctx: SubstrateExecContext, sql: Database["client"]) {
  const unsettledInitial =
    (await retainedBootstrap(ctx, sql)) ||
    Boolean(
      ctx.workspaceID && (await substrateUnsettledBootstrapIn(sql, ctx.workspaceID, ctx.attemptID)),
    );
  if (unsettledInitial && !ctx.hub.sourceConnected(ctx.attemptID))
    throw new CommandError(
      "unavailable",
      "Initial Source is unavailable. No native checkpoint was dispatched because workload liveness is unconfirmed.",
    );
  if (!ctx.workspaceID) return;
  const [active] = await sql`
    SELECT a.id FROM kabiro.runtime_attempt a WHERE a.id=${ctx.attemptID}
    AND (EXISTS(SELECT 1 FROM kabiro.agent_turn turn
      WHERE turn.change_id=a.change_id AND turn.state IN ('pending','dispatching','running','uncertain'))
      OR EXISTS(SELECT 1 FROM kabiro.change session
        WHERE session.session_runtime_attempt_id=a.id
          AND (session.session_stop_pending OR session.session_state IN ('starting','working'))))`;
  if (active)
    throw new CommandError(
      "conflict",
      "Stop Coding before pausing this Workspace. File access may resume compute, never AI work.",
    );
}

export async function suspendIn(ctx: SubstrateExecContext, sql: Database["client"]) {
  const saved = await binding(ctx, sql);
  if (saved.stopping || saved.deleting || saved.deleted)
    throw new Error("Native Actor is stopping");
  const before = await observe(ctx, sql, saved);
  const [recorded] = await drizzleTransaction(sql)
    .select({ state: runtimeAttempt.state })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.id, ctx.attemptID));
  const reentering =
    before.status.state === "ACTOR_STATE_SUSPENDING" && recorded?.state === "pausing";
  if (
    !["ACTOR_STATE_RUNNING", "ACTOR_STATE_SUSPENDED"].includes(before.status.state) &&
    !reentering
  )
    throw new CommandError(
      "unavailable",
      "Native pause outcome is unsettled; no operation was repeated",
    );
  const alreadySuspended = before.status.state === "ACTOR_STATE_SUSPENDED";
  const retainedProgress =
    reentering || alreadySuspended ? retainedPauseProgress(saved) : undefined;
  const continuation = reentering ? requireRecordedPause(before, saved) : retainedProgress;
  if (!alreadySuspended && !reentering) await assertFreshPauseAllowed(ctx, sql);
  await drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set({ state: "pausing", updatedAt: expression`now()` })
    .where(and(eq(runtimeAttempt.id, ctx.attemptID), isNull(runtimeAttempt.stopIntendedAt)));
  ctx.hub.revoke(ctx.attemptID);
  const boundActor = { ...saved, actorUID: before.metadata.uid };
  const returned = alreadySuspended
    ? before
    : requireSubstrateActor(
        z.object({ actor: nativeActor }).parse(
          await ctx.call("SuspendActor", {
            actor: ctx.ref,
            options: { mode: "DURABILITY_MODE_SYNCHRONOUS" },
          }),
        ).actor,
        boundActor,
      );
  const returnedSnapshot = requireDurableROOTFS(returned, boundActor, continuation);
  const actor = await observe(ctx, sql, await binding(ctx, sql));
  const checkpoint = requireDurableROOTFS(actor, boundActor, returnedSnapshot);
  if (
    before.status.state === "ACTOR_STATE_RUNNING" &&
    checkpoint.generation <= (before.status.lastAssignedGeneration ?? 0)
  )
    throw new Error("Suspend did not produce the next snapshot generation");
  await sql.begin(async (tx) => {
    const db = drizzleTransaction(tx);
    await db
      .update(runtimeAttempt)
      .set({
        meta: expression`${runtimeAttempt.meta} || jsonb_build_object('checkpoint', ${JSON.stringify(checkpoint)}::jsonb)`,
      })
      .where(eq(runtimeAttempt.id, ctx.attemptID));
    await db
      .update(runtimeAttempt)
      .set({
        state: "paused",
        failure: expression`CASE WHEN ${runtimeAttempt.readyAt} IS NULL THEN ${runtimeAttempt.failure} ELSE NULL END`,
        updatedAt: expression`now()`,
      })
      .where(and(eq(runtimeAttempt.id, ctx.attemptID), isNull(runtimeAttempt.stopIntendedAt)));
  });
}

async function deleteNativeActorAndTemplate(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  saved: Binding,
) {
  await profile(ctx);
  const value = await getActor(ctx);
  if (value) {
    if (!saved.actorUID) throw new Error("Delete requires previously observed original Actor UID");
    const actor = await remember(ctx, sql, saved, value);
    await ctx.call("DeleteActor", {
      actor: ctx.ref,
      options: { uid: saved.actorUID, version: actor.metadata.version },
    });
    if (await getActor(ctx)) throw new Error("Native Delete has not completed");
  } else if (!saved.actorUID && !saved.createRejected)
    throw new Error(
      "Unknown create outcome retained; absent Actor without an original UID is not confirmed deletion",
    );
  if (!ctx.config.atespace || ctx.templateName === "runtime") return;
  try {
    await ctx.call("DeleteActorTemplate", {
      actorTemplate: { atespace: ctx.atespace, name: ctx.templateName },
      options: { uid: ctx.config.templateUID, version: ctx.config.templateVersion },
    });
  } catch (error) {
    if (!(error instanceof SubstrateRPCError && error.code === "NotFound")) throw error;
  }
}

export async function stopIn(ctx: SubstrateExecContext, sql: Database["client"]) {
  let saved = await binding(ctx, sql);
  const db = drizzleTransaction(sql);
  if (!saved.deleted) {
    if (ctx.workspaceID) await requireStoppedAgentInputsIn(sql, ctx.attemptID);
    await db
      .update(runtimeAttempt)
      .set({
        stopIntendedAt: expression`COALESCE(${runtimeAttempt.stopIntendedAt},now())`,
        state: "stopping",
        updatedAt: expression`now()`,
      })
      .where(eq(runtimeAttempt.id, ctx.attemptID));
    await ctx.shutdownCoding(ctx.attemptID);
    ctx.hub.suspend(ctx.attemptID);
    await db
      .update(runtimeAttempt)
      .set({ deleteIntendedAt: expression`COALESCE(${runtimeAttempt.deleteIntendedAt},now())` })
      .where(eq(runtimeAttempt.id, ctx.attemptID));
    ctx.hub.revoke(ctx.attemptID);
    saved = await binding(ctx, sql);
    if (ctx.workspaceID) await requireStoppedAgentInputsIn(sql, ctx.attemptID);
    await deleteNativeActorAndTemplate(ctx, sql, saved);
    await removeRuntimeRepository(ctx.attemptID).catch(
      reportFailure("Runtime repository cleanup failed"),
    );
    await db
      .update(runtimeAttempt)
      .set({ deletedAt: expression`now()` })
      .where(and(eq(runtimeAttempt.id, ctx.attemptID), isNull(runtimeAttempt.deletedAt)));
  }
  await db
    .update(runtimeAttempt)
    .set({ state: "stopped", updatedAt: expression`now()` })
    .where(
      and(eq(runtimeAttempt.id, ctx.attemptID), expression`${runtimeAttempt.state}<>'stopped'`),
    );
}
