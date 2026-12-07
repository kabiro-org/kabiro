import { isDeepStrictEqual } from "node:util";
import {
  and,
  eq,
  exists,
  sql as expression,
  gt,
  inArray,
  isNotNull,
  isNull,
  notExists,
  or,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { developmentWorkspace, runtimeAttempt, substrateSource } from "#db/schema";
import { nativeActor } from "#runtime-kubernetes/substrate-control";
import { requireStoppedAgentInputsIn } from "../agent/api";
import { trackNativeOperation } from "./native-lock";
import {
  allow,
  binding,
  currentGrant,
  getActor,
  locked,
  observe,
  profile,
  retainedTicketPause,
  validateObservation,
} from "./substrate-exec-actor";
import { requireResumeContinuity, type SubstrateExecContext } from "./substrate-exec-helpers";
import { resumeActorIn } from "./substrate-exec-resume";
import { stopHandoffIn, stopIn, suspendIn } from "./substrate-exec-suspend";
import { substrateRetainedSourceIn, substrateRuntimePrincipalIn } from "./substrate-grant";
import { nativeInputStopIn } from "./substrate-input-stop";
import { substrateIsolatedPrincipalIn } from "./substrate-isolated-grant";
import { actorRPCIn, actorRPCOrigin } from "./substrate-rpc-facts";
import { substrateVerificationPrincipalIn } from "./substrate-verification-grant";

type ExecSQL = SubstrateExecContext["database"]["client"];

function resolveExecutionPrincipal(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  allowRetainedSource: boolean,
) {
  return sql.begin((tx) => {
    if (ctx.verificationID) return substrateVerificationPrincipalIn(tx, ctx.attemptID);
    if (ctx.isolated) return substrateIsolatedPrincipalIn(tx, ctx.attemptID);
    return substrateRuntimePrincipalIn(tx, ctx.attemptID, allowRetainedSource);
  });
}

async function recoverRunningExecutionIn(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  actorUID: string,
) {
  if (await nativeInputStopIn(sql, ctx.attemptID)) {
    allow(ctx, actorUID);
    return;
  }
  if (await retainedTicketPause(ctx, sql)) {
    allow(ctx, actorUID);
    // Admission precedes reconnect. Only the authenticated, advertising
    // original Parent can continue this same checkpoint after it returns.
    if (ctx.hub.sourceConnected(ctx.attemptID)) await suspendIn(ctx, sql);
    return;
  }
  const db = drizzleTransaction(sql);
  const [attempt] = await db
    .select({ userID: runtimeAttempt.createdBy })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        or(
          inArray(runtimeAttempt.state, ["starting", "ready"]),
          and(
            expression`${Boolean(ctx.workspaceID && ctx.sources)}`,
            inArray(runtimeAttempt.state, ["failed", "pausing"]),
            exists(
              db
                .select({ workspaceID: developmentWorkspace.id })
                .from(developmentWorkspace)
                .innerJoin(
                  substrateSource,
                  and(
                    eq(substrateSource.workspaceId, developmentWorkspace.id),
                    eq(runtimeAttempt.actorUid, substrateSource.actorUid),
                  ),
                )
                .where(
                  and(
                    eq(developmentWorkspace.id, runtimeAttempt.workspaceId),
                    eq(developmentWorkspace.kind, "personal"),
                    eq(substrateSource.owner, "actor"),
                    or(
                      and(isNull(runtimeAttempt.readyAt), isNotNull(runtimeAttempt.failure)),
                      and(
                        eq(runtimeAttempt.state, "pausing"),
                        isNotNull(runtimeAttempt.readyAt),
                        eq(substrateSource.writable, false),
                        isNotNull(substrateSource.checkpointId),
                      ),
                    ),
                  ),
                ),
            ),
          ),
        ),
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    );
  if (!attempt) return;
  const principal = await resolveExecutionPrincipal(
    ctx,
    sql,
    Boolean(ctx.workspaceID && ctx.sources),
  );
  await currentGrant(ctx, sql, principal);
  allow(ctx, actorUID);
}

export function recoverExecution(ctx: SubstrateExecContext) {
  return locked(ctx, async (sql) => {
    const [present] = await drizzleTransaction(sql)
      .select({ attemptID: runtimeAttempt.id })
      .from(runtimeAttempt)
      .where(and(eq(runtimeAttempt.id, ctx.attemptID), isNotNull(runtimeAttempt.atespace)));
    if (!present) return;
    const saved = await binding(ctx, sql);
    if (saved.deleting || saved.stopping) return stopIn(ctx, sql);
    if (saved.deleted || !saved.attemptedAt) return;
    const actor = await observe(ctx, sql, saved);
    const workspaceID = ctx.workspaceID;
    if (
      workspaceID &&
      ctx.sources &&
      actor.status.state === "ACTOR_STATE_RUNNING" &&
      (await sql.begin((tx) => substrateRetainedSourceIn(tx, workspaceID, ctx.attemptID)))
    ) {
      // Reconnect only the retained Source control owner. Observation does
      // not replay an uncertain Resume or acquire a completed Ticket writer.
      allow(ctx, actor.metadata.uid);
      return;
    }
    if (actor.status.state === "ACTOR_STATE_RESUMING") {
      const principal = await resolveExecutionPrincipal(
        ctx,
        sql,
        Boolean(ctx.workspaceID && ctx.sources),
      );
      await resumeActorIn(ctx, sql, saved, actor, principal);
      return;
    }
    if (["ACTOR_STATE_SUSPENDING", "ACTOR_STATE_SUSPENDED"].includes(actor.status.state)) {
      const [pausing] = await drizzleTransaction(sql)
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.id, ctx.attemptID),
            eq(runtimeAttempt.state, "pausing"),
            isNull(runtimeAttempt.stopIntendedAt),
          ),
        );
      // Continue only the recorded native Pause, not an uncertain Resume or
      // inference. suspendIn requires its original dispatch and snapshot,
      // and still independently confirms durability before Source handoff.
      if (pausing) await suspendIn(ctx, sql);
      return;
    }
    if (actor.status.state !== "ACTOR_STATE_RUNNING") return;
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
  const actor = await validateObservation(ctx, sql, saved, value);
  if (
    actor.status.state === "ACTOR_STATE_RESUMING" &&
    saved.observation &&
    nativeActor.parse(saved.observation).status.state === "ACTOR_STATE_SUSPENDED"
  ) {
    // Source bootstrap needs the observed allocation, but admission
    // must never overwrite a later lifecycle/Stop observation.
    await drizzleTransaction(sql)
      .update(runtimeAttempt)
      .set({ observation: actor })
      .where(
        and(
          eq(runtimeAttempt.id, ctx.attemptID),
          eq(runtimeAttempt.actorUid, actorUID),
          eq(runtimeAttempt.observation, saved.observation),
          isNull(runtimeAttempt.deleteIntendedAt),
          isNull(runtimeAttempt.deletedAt),
        ),
      );
  }
  return actor;
}

async function authorizeRetainedSourceReconnect(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  workspaceID: string,
  saved: Awaited<ReturnType<typeof binding>>,
  actorUID: string,
  allocation: () => Promise<Awaited<ReturnType<typeof validateObservation>>>,
) {
  const origin = actorRPCOrigin(saved.checkpoint);
  const resumed = await actorRPCIn(sql, ctx.attemptID, "resume", origin);
  if (
    !resumed?.attempted ||
    resumed.stopID ||
    resumed.actorUID !== actorUID ||
    !isDeepStrictEqual(resumed.originCheckpoint, saved.checkpoint)
  )
    return false;
  if (await actorRPCIn(sql, ctx.attemptID, "suspend", origin)) return false;
  const actor = await allocation();
  if (!(await sql.begin((tx) => substrateRetainedSourceIn(tx, workspaceID, ctx.attemptID))))
    return false;
  if (await actorRPCIn(sql, ctx.attemptID, "suspend", origin)) return false;
  if (!resumed.outcome) requireResumeContinuity(actor, saved, resumed);
  else {
    const completed = z
      .object({
        actorUID: z.literal(actorUID),
        state: z.literal("ACTOR_STATE_RUNNING"),
        version: z.string().regex(/^\d+$/),
      })
      .safeParse(resumed.outcome);
    if (
      !completed.success ||
      actor.status.state !== "ACTOR_STATE_RUNNING" ||
      BigInt(actor.metadata.version) < BigInt(completed.data.version)
    )
      return false;
  }
  return ["ACTOR_STATE_RUNNING", "ACTOR_STATE_RESUMING"].includes(actor.status.state);
}

async function authorizeStoppingSourceCleanup(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  actorUID: string,
  allocation: () => Promise<Awaited<ReturnType<typeof validateObservation>>>,
): Promise<boolean | null> {
  const db = drizzleTransaction(sql);
  const newer = alias(runtimeAttempt, "newer");
  const [cleanup] = await db
    .select({ id: runtimeAttempt.id })
    .from(runtimeAttempt)
    .innerJoin(substrateSource, eq(substrateSource.workspaceId, runtimeAttempt.workspaceId))
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        eq(runtimeAttempt.state, "stopping"),
        isNotNull(runtimeAttempt.stopIntendedAt),
        eq(substrateSource.actorUid, actorUID),
        eq(substrateSource.owner, "actor"),
        notExists(
          db
            .select({ id: newer.id })
            .from(newer)
            .where(
              and(
                eq(newer.workspaceId, runtimeAttempt.workspaceId),
                gt(newer.generation, runtimeAttempt.generation),
              ),
            ),
        ),
      ),
    );
  if (!cleanup) return null;
  await requireStoppedAgentInputsIn(sql, ctx.attemptID, await stopHandoffIn(ctx, sql));
  return (await allocation()).status.state === "ACTOR_STATE_RUNNING";
}

async function authorizeStandardConnector(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  saved: Awaited<ReturnType<typeof binding>>,
  retainedSourceParent: boolean,
  allocation: () => Promise<Awaited<ReturnType<typeof validateObservation>>>,
) {
  const principal = await resolveExecutionPrincipal(ctx, sql, retainedSourceParent);
  await currentGrant(ctx, sql, principal);
  const actor = await allocation();
  await currentGrant(ctx, sql, principal);
  if (actor.status.state === "ACTOR_STATE_RUNNING") return true;
  if (actor.status.state !== "ACTOR_STATE_RESUMING") return false;
  const resumed = await actorRPCIn(sql, ctx.attemptID, "resume", actorRPCOrigin(saved.checkpoint));
  if (!resumed?.attempted || resumed.stopID) return false;
  if (await actorRPCIn(sql, ctx.attemptID, "suspend", actorRPCOrigin(saved.checkpoint)))
    return false;
  requireResumeContinuity(actor, saved, resumed);
  // The official Resume waits for the control wakeup. These original,
  // authenticated control channels must connect during that allocation;
  // Project entry and writable Source still require their separate grants.
  return true;
}

async function hasCurrentAuthorizeAttempt(
  sql: ExecSQL,
  ctx: SubstrateExecContext,
  retainedSourceParent: boolean,
) {
  const db = drizzleTransaction(sql);
  const newer = alias(runtimeAttempt, "newer");
  const [attempt] = await db
    .select({ userID: runtimeAttempt.createdBy })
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
        isNull(runtimeAttempt.stopIntendedAt),
        notExists(
          db
            .select({ id: newer.id })
            .from(newer)
            .where(
              and(
                eq(newer.workspaceId, runtimeAttempt.workspaceId),
                gt(newer.generation, runtimeAttempt.generation),
              ),
            ),
        ),
      ),
    );
  return Boolean(attempt);
}

async function authorizeRetainedSourceIfActive(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  saved: Awaited<ReturnType<typeof binding>>,
  actorUID: string,
  allocation: () => Promise<Awaited<ReturnType<typeof validateObservation>>>,
): Promise<boolean | null> {
  if (await retainedTicketPause(ctx, sql)) {
    return (await allocation()).status.state === "ACTOR_STATE_RUNNING";
  }
  const workspaceID = ctx.workspaceID;
  if (!workspaceID) return null;
  if (!(await sql.begin((tx) => substrateRetainedSourceIn(tx, workspaceID, ctx.attemptID)))) {
    return null;
  }
  return authorizeRetainedSourceReconnect(ctx, sql, workspaceID, saved, actorUID, allocation);
}

export function authorizeConnectorRequest(ctx: SubstrateExecContext, request: Request) {
  if (
    request.headers.get("x-kabiro-runtime-attempt") !== ctx.attemptID ||
    request.headers.get("x-kabiro-runtime-generation") !== String(ctx.config.generation)
  )
    return false;
  // Native Resume owns the lifecycle lock until its control wakeup passes.
  // Admission must validate independently or the authentic Parent can never
  // establish the very connection that completes that native operation.
  const authorize = async () => {
    const sql = ctx.database.client;
    const saved = await binding(ctx, sql);
    const actorUID = saved.actorUID;
    if (
      !actorUID ||
      saved.deleting ||
      saved.deleted ||
      request.headers.get("x-kabiro-runtime-actor-uid") !== actorUID
    )
      return false;
    const role = request.headers.get("x-kabiro-connector-role");
    const retainedSourceParent = Boolean(ctx.workspaceID && ctx.sources && role === "parent");
    const allocation = () => observeConnectorAllocation(ctx, sql, saved, actorUID);
    if (retainedSourceParent) {
      const cleanupResult = await authorizeStoppingSourceCleanup(ctx, sql, actorUID, allocation);
      if (cleanupResult !== null) return cleanupResult;
    }
    if (!(await hasCurrentAuthorizeAttempt(sql, ctx, retainedSourceParent))) return false;
    const stoppingInput = await nativeInputStopIn(sql, ctx.attemptID);
    if (stoppingInput) {
      if (role !== "parent" || !stoppingInput.resumed || stoppingInput.completed) return false;
      return (await allocation()).status.state === "ACTOR_STATE_RUNNING";
    }
    if (retainedSourceParent) {
      const retainedResult = await authorizeRetainedSourceIfActive(
        ctx,
        sql,
        saved,
        actorUID,
        allocation,
      );
      if (retainedResult !== null) return retainedResult;
    }
    return authorizeStandardConnector(ctx, sql, saved, retainedSourceParent, allocation);
  };
  return trackNativeOperation(authorize()).catch(() => false);
}
