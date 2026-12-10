import { isDeepStrictEqual } from "node:util";
import {
  and,
  desc,
  eq,
  exists,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  or,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  change,
  changeCommitOperation,
  operation as operationTable,
  project,
  runtimeAttempt,
  stagingPromotion,
  verification,
} from "#db/schema";
import {
  type NativeActor,
  nativeActor,
  nativeSnapshot,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { type PendingWriterHandoff, requireStoppedAgentInputsIn } from "../../agents/agent/api";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import { removeRuntimeRepository } from "./git-http";
import {
  type ActorRPC,
  actorRPCIn,
  actorRPCOrigin,
  allow,
  assertUnchangedPauseSnapshot,
  type Binding,
  binding,
  currentGrant,
  type Database,
  dispatchActorRPCIn,
  egress,
  getActor,
  insertAttemptIntentIn,
  intendActorRPCIn,
  noNewerWorkspaceAttempt,
  observe,
  observeActorRPCIn,
  profile,
  type RecordedPauseSnapshot,
  remember,
  requireDurableROOTFS,
  requireRecordedPause,
  requireResumeContinuity,
  requireSubstrateActor,
  retainedBootstrap,
  retainedPauseProgress,
  type SubstrateExecContext,
  type SubstrateIsolatedConfiguration,
} from "./substrate-exec-actor";
import { substrateUnsettledBootstrapIn, substrateWorkspaceGrantIn } from "./substrate-grant";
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
      .update(operationTable)
      .set({
        payload: expression`jsonb_set(${operationTable.payload}, '{runtimeAttemptId}', to_jsonb(${ctx.attemptID}::text))`,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(operationTable.id, isolated.isolatedID),
          eq(operationTable.kind, "releases.attempt"),
          expression`(${operationTable.payload}->>'runtimeAttemptId') IS NULL`,
          eq(operationTable.state, "running"),
        ),
      )
      .returning({ id: operationTable.id });
    if (linked.length !== 1) throw new Error("Publication execution owner changed before binding");
  } else if (isolated.promotionID) {
    const linked = await db
      .update(stagingPromotion)
      .set({
        replacementRuntimeAttemptId: ctx.attemptID,
        state: "starting",
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(stagingPromotion.id, isolated.promotionID),
          isNull(stagingPromotion.replacementRuntimeAttemptId),
          eq(stagingPromotion.state, "pending"),
        ),
      )
      .returning({ id: stagingPromotion.id });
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

async function isUnassignedResumeRPC(
  ctx: SubstrateExecContext,
  sql: DatabaseTransaction,
  saved: Binding,
  actor: NativeActor,
  operation: ActorRPC,
  origin: string,
) {
  return (
    !saved.deleting &&
    !saved.deleted &&
    operation.action === "resume" &&
    operation.attempted &&
    !operation.outcome &&
    operation.originKey === origin &&
    isDeepStrictEqual(operation.originCheckpoint, saved.checkpoint) &&
    operation.actorUID === saved.actorUID &&
    actor.metadata.uid === operation.actorUID &&
    actor.metadata.version === operation.nativeVersion &&
    actor.status.state === "ACTOR_STATE_SUSPENDED" &&
    !actor.status.workerAssignment &&
    actor.sourceTag === undefined &&
    !(await actorRPCIn(sql, ctx.attemptID, "suspend", origin))
  );
}

async function requireResumeContinuationIn(
  ctx: SubstrateExecContext,
  sql: DatabaseTransaction,
  saved: Binding,
  actor: NativeActor,
  operation: ActorRPC,
  userID: string,
  waiting: boolean,
  sourceOnly: boolean | "start",
) {
  const db = drizzleTransaction(sql);
  if (ctx.workspaceID) {
    const origin = actorRPCOrigin(saved.checkpoint);
    if (!(await isUnassignedResumeRPC(ctx, sql, saved, actor, operation, origin)))
      throw new CommandError(
        "unavailable",
        "Native capacity continuation differs from its original unassigned Workspace",
      );
    if (saved.checkpoint)
      requireDurableROOTFS(actor, saved, nativeSnapshot.parse(saved.checkpoint));
    else if (actor.status.lastAssignedGeneration || actor.status.snapshots?.length)
      throw new CommandError("unavailable", "Initial Workspace acquired an unrecorded checkpoint");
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
          noNewerWorkspaceAttempt(db),
          or(
            expression`NOT ${waiting}`,
            expression`${runtimeAttempt.meta}->>'computeWaitReason' = 'compute-capacity'`,
          ),
        ),
      );
    if (!current)
      throw new CommandError(
        "unavailable",
        "Recorded native Resume remains unconfirmed; its RPC was not repeated",
      );
    if (sourceOnly) await currentGrant(ctx, sql, userID, true, sourceOnly);
    else await substrateWorkspaceGrantIn(ctx.database, sql, ctx.workspaceID, userID, true);
    return;
  }
  if (
    !ctx.verificationID ||
    saved.checkpoint !== null ||
    actor.status.lastAssignedGeneration ||
    actor.status.snapshots?.length ||
    !(await isUnassignedResumeRPC(ctx, sql, saved, actor, operation, "initial"))
  )
    throw new CommandError(
      "unavailable",
      "Initial native Verification Resume differs from its original unassigned Actor",
    );
  await substrateVerificationGrantIn(
    sql,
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
        eq(
          verification.commitSha,
          db
            .select({ commitSHA: changeCommitOperation.commitSha })
            .from(changeCommitOperation)
            .where(
              and(
                eq(changeCommitOperation.changeId, change.id),
                eq(changeCommitOperation.state, "succeeded"),
              ),
            )
            .orderBy(desc(changeCommitOperation.sequence))
            .limit(1),
        ),
      ),
    );
  if (!current)
    throw new CommandError(
      "conflict",
      "Current never-started exact-commit Verification is required for native continuation",
    );
}

async function requireCurrentStartAttemptIn(ctx: SubstrateExecContext, sql: Database["client"]) {
  const db = drizzleTransaction(sql);
  const [current] = await db
    .select({ id: runtimeAttempt.id })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        eq(runtimeAttempt.state, "starting"),
        isNull(runtimeAttempt.stopIntendedAt),
        noNewerWorkspaceAttempt(db),
      ),
    );
  if (!current) throw new CommandError("conflict", "Original native startup is no longer current");
}

async function recordCapacityWaitOnExhausted(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  userID: string,
  sourceOnly: boolean | "start",
) {
  let waiting = false;
  try {
    const currentBinding = await binding(ctx, sql);
    const actor = await observe(ctx, sql, currentBinding);
    await sql.begin(async (tx) => {
      const dispatched = await actorRPCIn(
        tx,
        ctx.attemptID,
        "resume",
        actorRPCOrigin(currentBinding.checkpoint),
      );
      if (!dispatched) return;
      await requireResumeContinuationIn(
        ctx,
        tx,
        currentBinding,
        actor,
        dispatched,
        userID,
        false,
        sourceOnly,
      );
      const db = drizzleTransaction(tx);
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
  if (!actual || actual.uuid === actorRPCOrigin(saved.checkpoint)) return { saved, before };
  const pausing = await actorRPCIn(sql, ctx.attemptID, "suspend", actorRPCOrigin(saved.checkpoint));
  if (!pausing?.attempted)
    throw new CommandError(
      "unavailable",
      "Native checkpoint has no recorded Pause; no Resume was dispatched",
    );
  await suspendIn(ctx, sql);
  const nextSaved = await binding(ctx, sql);
  return { saved: nextSaved, before: await observe(ctx, sql, nextSaved) };
}

async function resumeAlreadyActiveActor(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  saved: Binding,
  before: NativeActor,
  userID: string | null,
  sourceOnly: boolean | "start",
) {
  const origin = actorRPCOrigin(saved.checkpoint);
  if (await actorRPCIn(sql, ctx.attemptID, "suspend", origin))
    throw new CommandError(
      "unavailable",
      "Recorded native Pause remains unconfirmed; its RPC was not repeated",
    );
  const recorded = await actorRPCIn(sql, ctx.attemptID, "resume", origin);
  if (!recorded?.attempted)
    throw new CommandError(
      "unavailable",
      "Native allocation has no recorded Resume; no operation was repeated",
    );
  if (before.status.state === "ACTOR_STATE_RESUMING" && userID) {
    requireResumeContinuity(before, saved, recorded);
    await requireCurrentStartAttemptIn(ctx, sql);
    await currentGrant(ctx, sql, userID, true, sourceOnly);
    await egress(ctx);
    await currentGrant(ctx, sql, userID, true, sourceOnly);
    await requireCurrentStartAttemptIn(ctx, sql);
    allow(ctx, before.metadata.uid);
    await ctx.call("ResumeActor", { actor: ctx.ref });
    return observe(ctx, sql, await binding(ctx, sql));
  }
  if (saved.actorUID) allow(ctx, saved.actorUID);
  return before;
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
      const observedAfterError = await observe(ctx, sql, await binding(ctx, sql));
      await recordCrashedAttemptIn(ctx, sql, observedAfterError);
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
  const reconciled = await reconcileUnfinishedPauseBeforeResume(
    ctx,
    sql,
    initialSaved,
    initialBefore,
  );
  const saved = reconciled.saved;
  const before = reconciled.before;
  if (["ACTOR_STATE_RUNNING", "ACTOR_STATE_RESUMING"].includes(before.status.state))
    return resumeAlreadyActiveActor(ctx, sql, saved, before, userID, sourceOnly);
  if (before.status.state === "ACTOR_STATE_CRASHED") {
    await recordCrashedAttemptIn(ctx, sql, before);
  }
  if (before.status.state !== "ACTOR_STATE_SUSPENDED")
    throw new CommandError(
      "unavailable",
      "Native Resume outcome is unsettled; its RPC was not repeated",
    );
  const operation = await intendActorRPCIn(sql, ctx.attemptID, "resume", saved.checkpoint, before);
  if (operation.attempted) {
    if (!userID)
      throw new CommandError("conflict", "Current native execution authority is required");
    await sql.begin((tx) =>
      requireResumeContinuationIn(ctx, tx, saved, before, operation, userID, true, sourceOnly),
    );
  }
  if (userID) await currentGrant(ctx, sql, userID, true, sourceOnly);
  await egress(ctx);
  if (userID) await currentGrant(ctx, sql, userID, true, sourceOnly);
  await sql.begin(async (tx) => {
    if (operation.attempted) {
      if (!userID)
        throw new CommandError("conflict", "Current native execution authority is required");
      await requireResumeContinuationIn(
        ctx,
        tx,
        saved,
        before,
        operation,
        userID,
        true,
        sourceOnly,
      );
      if (ctx.workspaceID)
        await drizzleTransaction(tx)
          .update(runtimeAttempt)
          .set({
            meta: expression`${runtimeAttempt.meta} - 'computeWaitReason'`,
            updatedAt: expression`now()`,
          })
          .where(
            and(
              eq(runtimeAttempt.id, ctx.attemptID),
              expression`${runtimeAttempt.meta}->>'computeWaitReason' = 'compute-capacity'`,
            ),
          );
    } else await dispatchActorRPCIn(tx, ctx.attemptID, operation);
    await drizzleTransaction(tx)
      .update(runtimeAttempt)
      .set({ state: "starting", failure: null, updatedAt: expression`now()` })
      .where(and(eq(runtimeAttempt.id, ctx.attemptID), isNull(runtimeAttempt.stopIntendedAt)));
  });
  allow(ctx, before.metadata.uid);
  return dispatchResumeRPC(ctx, sql, userID, sourceOnly);
}

async function resolveSuspendOperation(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  saved: Binding,
  before: NativeActor,
  flags: { reentering: boolean; completing: boolean },
  continuation: RecordedPauseSnapshot | undefined,
  retainedProgress: RecordedPauseSnapshot | undefined,
) {
  const origin = actorRPCOrigin(saved.checkpoint);
  let operation = await actorRPCIn(sql, ctx.attemptID, "suspend", origin);
  if (flags.reentering) {
    if (
      !continuation ||
      !operation?.attempted ||
      operation.outcome ||
      operation.actorUID !== before.metadata.uid ||
      BigInt(before.metadata.version) <= BigInt(operation.nativeVersion)
    )
      throw new CommandError(
        "unavailable",
        "Native pause continuation requires its original dispatched Actor and checkpoint",
      );
    if (retainedProgress) assertUnchangedPauseSnapshot(retainedProgress, continuation);
  } else if (!flags.completing) {
    if (operation?.attempted)
      throw new CommandError(
        "unavailable",
        "Recorded native Pause remains unconfirmed; its RPC was not repeated",
      );
    const resumed = await actorRPCIn(sql, ctx.attemptID, "resume", origin);
    if (!resumed?.attempted || !resumed.outcome)
      throw new CommandError("unavailable", "Native Pause requires its recorded original Resume");
    operation = await intendActorRPCIn(sql, ctx.attemptID, "suspend", saved.checkpoint, before);
  }
  if (flags.completing && !operation?.attempted)
    requireDurableROOTFS(before, saved, nativeSnapshot.parse(saved.checkpoint));
  if (flags.completing && operation?.attempted && !operation.outcome)
    requireRecordedPause(before, saved);
  return operation;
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
  const completing =
    before.status.state === "ACTOR_STATE_SUSPENDED" &&
    (recorded?.state === "pausing" || recorded?.state === "paused");
  const retainedProgress = reentering || completing ? retainedPauseProgress(saved) : undefined;
  const continuation = reentering ? requireRecordedPause(before, saved) : retainedProgress;
  const freshPause = !completing && !reentering;
  if (freshPause) await assertFreshPauseAllowed(ctx, sql);
  let operation = await resolveSuspendOperation(
    ctx,
    sql,
    saved,
    before,
    { reentering, completing },
    continuation,
    retainedProgress,
  );
  await drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set({ state: "pausing", updatedAt: expression`now()` })
    .where(and(eq(runtimeAttempt.id, ctx.attemptID), isNull(runtimeAttempt.stopIntendedAt)));
  ctx.hub.revoke(ctx.attemptID);
  if (freshPause) {
    if (!operation) throw new Error("Native Pause dispatch intent is unavailable");
    const pendingOperation = operation;
    await sql.begin((tx) => dispatchActorRPCIn(tx, ctx.attemptID, pendingOperation));
    operation = { ...pendingOperation, attempted: true };
  }
  const boundActor = { ...saved, actorUID: before.metadata.uid };
  const returned = completing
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
  if (operation?.attempted && completing && returnedSnapshot.uuid === operation.originKey)
    throw new Error("Native Pause did not produce its next ROOTFS checkpoint");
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
    if (operation?.attempted && !operation.outcome)
      await observeActorRPCIn(tx, ctx.attemptID, operation, actor, checkpoint);
  });
}

async function stopHandoffIn(ctx: SubstrateExecContext, sql: Database["client"]) {
  if (!ctx.workspaceID) return undefined;
  // Recover only the already commissioned handoff, never grant a new writer.
  const [pending] = await drizzleTransaction(sql)
    .select({
      turnID: expression<string | null>`${change.meta}->>'writerTurnId'`,
      epoch: expression<string>`${change.writerEpoch}::text`,
    })
    .from(change)
    .innerJoin(runtimeAttempt, eq(runtimeAttempt.changeId, change.id))
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        isNotNull(runtimeAttempt.stopIntendedAt),
        eq(change.writerState, "agent-preparing"),
        eq(change.writerFenceAttemptId, ctx.attemptID),
        expression`COALESCE((${change.meta}->>'writerFenceRequired')::boolean, false)`,
      ),
    );
  return pending?.turnID ? { turnID: pending.turnID, epoch: pending.epoch } : undefined;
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

export async function stopIn(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  handoff?: PendingWriterHandoff,
) {
  let saved = await binding(ctx, sql);
  const db = drizzleTransaction(sql);
  if (!saved.deleted) {
    const pendingHandoff = handoff ?? (await stopHandoffIn(ctx, sql));
    if (ctx.workspaceID) await requireStoppedAgentInputsIn(sql, ctx.attemptID, pendingHandoff);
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
    if (ctx.workspaceID) await requireStoppedAgentInputsIn(sql, ctx.attemptID, pendingHandoff);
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
