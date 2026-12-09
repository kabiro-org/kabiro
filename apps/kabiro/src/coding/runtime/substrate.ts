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
  notExists,
  or,
} from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  developmentWorkspace,
  installationSetting,
  operation as operationTable,
  runtimeAttempt,
  substrateProvision,
} from "#db/schema";
import { personalWorkspaceIdentity } from "#domain/digests";
import {
  nativeActor,
  nativeSnapshot,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import type { CodingRuntimeShutdown, PendingWriterHandoff } from "../../agents/agent/api";
import { templateInitialSourceRole } from "../../platform/access/api";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "./hub";
import { trackNativeOperation } from "./native-lock";
import {
  actorRPCIn,
  actorRPCOrigin,
  allow,
  binding,
  createSubstrateExecContext,
  currentGrant,
  type Database,
  egress,
  getActor,
  insertAttemptIntentIn,
  locked,
  noNewerWorkspaceAttempt,
  observe,
  profile,
  remember,
  requireDurableROOTFS,
  requireResumeContinuity,
  requireSettledBootstrap,
  retainedTicketPause,
  type SubstrateConfiguration,
  type SubstrateExecContext,
  type SubstrateIsolatedConfiguration,
  type SubstrateVerificationConfiguration,
  validateObservation,
} from "./substrate-exec-actor";
import {
  createIsolatedStartIntentIn,
  createVerificationStartIntentIn,
  resumeActorIn,
  stopIn,
  suspendIn,
} from "./substrate-exec-lifecycle";
import {
  substrateRetainedSourceIn,
  substrateRuntimePrincipalIn,
  substrateWorkspaceGrantIn,
  substrateWorkspaceRevisionIn,
} from "./substrate-grant";
import { substrateIsolatedPrincipalIn } from "./substrate-isolated-grant";
import { substrateVerificationPrincipalIn } from "./substrate-verification-grant";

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
      or(
        ctx.workspaceID ? eq(runtimeAttempt.workspaceId, ctx.workspaceID) : undefined,
        eq(runtimeAttempt.id, ctx.attemptID),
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
            substrateProvision,
            and(
              eq(substrateProvision.ownerId, developmentWorkspace.id),
              eq(substrateProvision.kind, "workspace"),
              eq(substrateProvision.generation, ctx.config.generation),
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

async function createWorkspaceAttemptIntentIn(
  ctx: SubstrateExecContext,
  tx: ExecTx,
  userID: string,
  sourceOnly = false,
) {
  if (!ctx.workspaceID) throw new Error("Native Workspace identity is missing");
  const db = drizzleTransaction(tx);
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
    .select({ revision: expression<string>`${substrateProvision.intent}->>'revision'` })
    .from(substrateProvision)
    .where(
      and(
        eq(substrateProvision.ownerId, ctx.workspaceID),
        eq(substrateProvision.kind, "workspace"),
        eq(substrateProvision.generation, ctx.config.generation),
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
    const db = drizzleTransaction(tx);
    if (ctx.verificationID)
      await createVerificationStartIntentIn(ctx, tx, ctx.verificationID, userID);
    else if (ctx.isolated) await createIsolatedStartIntentIn(ctx, tx, ctx.isolated, userID);
    else await createWorkspaceAttemptIntentIn(ctx, tx, userID, sourceOnly);
    if (ctx.config.environment) {
      const environment =
        "isolatedID" in ctx.config ? ctx.config.environment.environment : "development";
      if (
        ctx.isolated?.isolatedKind === "publication" &&
        (environment !== "development" ||
          ctx.config.environment.version !== 0 ||
          ctx.config.environment.secretKey !== null)
      )
        throw new Error("Publication cannot inherit Project environments");
      const nextEnvironmentIntent = {
        environment,
        version: ctx.config.environment.version,
        secretKey: ctx.config.environment.secretKey,
      };
      await db
        .update(runtimeAttempt)
        .set({
          meta: expression`${runtimeAttempt.meta} || jsonb_build_object('environmentIntent', ${JSON.stringify(nextEnvironmentIntent)}::jsonb)`,
        })
        .where(
          and(
            eq(runtimeAttempt.id, ctx.attemptID),
            expression`NULLIF(${runtimeAttempt.meta}->'environmentIntent', 'null'::jsonb) IS NULL`,
          ),
        );
    }
    if (ctx.config.declaredApps)
      await db
        .update(runtimeAttempt)
        .set({ declaredApps: ctx.config.declaredApps })
        .where(eq(runtimeAttempt.id, ctx.attemptID));
    if (changeID)
      await db
        .update(change)
        .set({
          runtimeAttemptId: ctx.attemptID,
          state: "starting",
          failure: null,
          version: expression`${change.version}+1`,
        })
        .where(eq(change.id, changeID));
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
  await drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set({
      meta: expression`${runtimeAttempt.meta} || jsonb_build_object('createAttemptedAt', now()::text)`,
    })
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        expression`(${runtimeAttempt.meta}->>'createAttemptedAt') IS NULL`,
      ),
    );
  const saved = await binding(ctx, sql);
  // Persisted above before dispatch. Errors remain unknown, not a second Create.
  let created: unknown;
  try {
    created = await ctx.call("CreateActor", {
      actor: {
        metadata: ctx.ref,
        actorTemplate: { atespace: ctx.atespace, name: ctx.templateName },
        workerSelector: { matchLabels: ctx.retainedIntent.actorSelector },
      },
    });
  } catch (error) {
    if (
      error instanceof SubstrateRPCError &&
      ["AlreadyExists", "InvalidArgument"].includes(error.code)
    )
      await drizzleTransaction(sql)
        .update(runtimeAttempt)
        .set({
          meta: expression`${runtimeAttempt.meta} || '{"createRejected":true}'::jsonb`,
        })
        .where(eq(runtimeAttempt.id, ctx.attemptID));
    throw error;
  }
  await remember(ctx, sql, saved, created);
  return binding(ctx, sql);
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
    if (saved.stopping || saved.deleting || saved.deleted)
      throw new Error("Native name is retired; it cannot be recreated");
    await profile(ctx);
    if (!saved.attemptedAt) saved = await createNativeActorOnce(ctx, sql, userID, grantMode);
    let actor = await observe(ctx, sql, saved);
    await requireSettledBootstrap(ctx, sql, saved, actor.status.lastAssignedGeneration);
    await egress(ctx);
    const markStarting = (clearFailure: boolean) =>
      drizzleTransaction(sql)
        .update(runtimeAttempt)
        .set({
          state: "starting",
          ...(clearFailure ? { failure: null } : {}),
          updatedAt: expression`now()`,
        })
        .where(
          and(
            eq(runtimeAttempt.id, ctx.attemptID),
            eq(runtimeAttempt.state, "create-intended"),
            isNull(runtimeAttempt.stopIntendedAt),
          ),
        );
    await markStarting(false);
    // Create produces a natively SUSPENDED Actor. Resume uses that same
    // original identity; no source hooks, prompts or model queues are replayed.
    actor = await resumeActorIn(ctx, sql, saved, actor, userID, grantMode);
    if (actor.status.state === "ACTOR_STATE_RUNNING") {
      await markStarting(true);
      allow(ctx, actor.metadata.uid);
    }
    return ctx.attemptID;
  });
}

function getExecution(ctx: SubstrateExecContext) {
  return locked(ctx, async (sql) => {
    const saved = await binding(ctx, sql);
    if (saved.deleted)
      return {
        engine: "substrate" as const,
        state: "deleted",
        coldRestart: true as const,
        portable: false as const,
      };
    const actor = await observe(ctx, sql, saved);
    if (actor.status.state === "ACTOR_STATE_CRASHED") {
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
    if (actor.status.state === "ACTOR_STATE_SUSPENDED" && saved.checkpoint) {
      // Independently re-observe the exact recorded durable ROOTFS checkpoint.
      requireDurableROOTFS(actor, saved, nativeSnapshot.parse(saved.checkpoint));
    }
    return {
      engine: "substrate" as const,
      actorUID: actor.metadata.uid,
      state: actor.status.state,
      version: actor.metadata.version,
      coldRestart: true as const,
      portable: false as const,
    };
  });
}

function resumeExecution(ctx: SubstrateExecContext, userID: string, sourceOnly = false) {
  return locked(ctx, async (sql) => {
    await currentGrant(ctx, sql, userID, true, sourceOnly);
    const saved = await binding(ctx, sql);
    if (saved.stopping || saved.deleting || saved.deleted)
      throw new Error("Native Actor is stopping");
    const before = await observe(ctx, sql, saved);
    await requireSettledBootstrap(ctx, sql, saved, before.status.lastAssignedGeneration);
    await resumeActorIn(ctx, sql, saved, before, userID, sourceOnly);
  });
}

const suspendExecution = (ctx: SubstrateExecContext) => locked(ctx, (sql) => suspendIn(ctx, sql));

const stopExecution = (ctx: SubstrateExecContext, handoff?: PendingWriterHandoff) =>
  locked(ctx, (sql) => stopIn(ctx, sql, handoff));

// The maintenance caller holds the installation fence and this Workspace's
// transaction lock. This permits retaining stopped work across an upgrade,
// not confirming Stop or dispatching any cleanup, lifecycle or inference.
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
        isNull(runtimeAttempt.stopIntendedAt),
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
        notExists(
          db
            .select({ id: operationTable.id })
            .from(operationTable)
            .where(
              and(
                eq(operationTable.kind, "runtime.actor_rpc"),
                eq(operationTable.scopeType, "runtime_attempt"),
                eq(operationTable.scopeId, expression`${runtimeAttempt.id}::text`),
                isNull(operationTable.result),
              ),
            ),
        ),
        noNewerWorkspaceAttempt(db, developmentWorkspace.id),
      ),
    );
  if (!retained) return false;
  const saved = await binding(ctx, sql);
  if (saved.stopping || saved.deleting || saved.deleted || !saved.actorUID || !saved.attemptedAt)
    return false;
  const actor = await observe(ctx, sql, saved);
  if (retained.state === "ready")
    return retained.readyAt !== null && actor.status.state === "ACTOR_STATE_RUNNING";
  if (!saved.checkpoint) return false;
  requireDurableROOTFS(actor, saved, nativeSnapshot.parse(saved.checkpoint));
  return true;
}

function supportsInitialSourceRole(ctx: SubstrateExecContext, sql: DatabaseTransaction) {
  return trackNativeOperation(
    (async () => {
      if (!ctx.workspaceID || ctx.config.deployment !== "fresh-workspaces") return false;
      const [db] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
      if (db?.name !== ctx.config.database)
        throw new Error("Native adapter is limited to its explicitly owned database");
      const saved = await binding(ctx, sql);
      if (saved.deleting || saved.deleted || !saved.actorUID || saved.checkpoint) return false;
      const [provision] = await drizzleTransaction(sql)
        .select({
          workloadImage: expression<
            string | null
          >`${substrateProvision.intent}#>>'{configuration,workloadImage}'`,
        })
        .from(substrateProvision)
        .where(
          and(
            eq(substrateProvision.ownerId, ctx.workspaceID),
            eq(substrateProvision.kind, "workspace"),
            eq(substrateProvision.generation, ctx.config.generation),
          ),
        );
      if (!provision?.workloadImage) return false;
      return templateInitialSourceRole(await profile(ctx), {
        workspaceID: ctx.workspaceID,
        attemptID: ctx.attemptID,
        generation: ctx.config.generation,
        projectID: ctx.config.projectID,
        workloadImage: provision.workloadImage,
      });
    })(),
  );
}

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
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    );
  if (!attempt) return;
  try {
    const principal = await resolveExecutionPrincipal(ctx, sql, Boolean(ctx.workspaceID));
    await currentGrant(ctx, sql, principal);
  } catch (cause) {
    if (!attempt.sourceOnlyStart) throw cause;
    await currentGrant(ctx, sql, attempt.userID, false, "start");
  }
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
    if (saved.deleting || saved.stopping) return stopIn(ctx, sql);
    if (saved.deleted || !saved.attemptedAt) return;
    const actor = await observe(ctx, sql, saved);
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
        .where(
          and(
            eq(runtimeAttempt.id, ctx.attemptID),
            eq(runtimeAttempt.state, "pausing"),
            isNull(runtimeAttempt.stopIntendedAt),
          ),
        );
      if (pausing) await suspendIn(ctx, sql);
      return;
    }
    if (actor.status.state === "ACTOR_STATE_RUNNING")
      await recoverRunningExecutionIn(ctx, sql, actor.metadata.uid);
  });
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
    resumed.actorUID !== actorUID ||
    !isDeepStrictEqual(resumed.originCheckpoint, saved.checkpoint) ||
    (await actorRPCIn(sql, ctx.attemptID, "suspend", origin))
  )
    return false;
  const actor = await allocation();
  if (
    !(await sql.begin((tx) => substrateRetainedSourceIn(tx, workspaceID, ctx.attemptID))) ||
    (await actorRPCIn(sql, ctx.attemptID, "suspend", origin))
  )
    return false;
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

async function authorizeStandardConnector(
  ctx: SubstrateExecContext,
  sql: ExecSQL,
  saved: Awaited<ReturnType<typeof binding>>,
  retainedSourceParent: boolean,
  sourceOnlyUserID: string | null,
  allocation: () => Promise<Awaited<ReturnType<typeof validateObservation>>>,
) {
  let grantMode: boolean | "start" = false;
  let principal: string;
  try {
    principal = await resolveExecutionPrincipal(ctx, sql, retainedSourceParent);
    await currentGrant(ctx, sql, principal);
  } catch (cause) {
    if (!sourceOnlyUserID) throw cause;
    principal = sourceOnlyUserID;
    grantMode = "start";
    await currentGrant(ctx, sql, principal, false, grantMode);
  }
  const actor = await allocation();
  await currentGrant(ctx, sql, principal, false, grantMode);
  if (actor.status.state === "ACTOR_STATE_RUNNING") return true;
  if (actor.status.state !== "ACTOR_STATE_RESUMING") return false;
  const origin = actorRPCOrigin(saved.checkpoint);
  const resumed = await actorRPCIn(sql, ctx.attemptID, "resume", origin);
  if (!resumed?.attempted || (await actorRPCIn(sql, ctx.attemptID, "suspend", origin)))
    return false;
  requireResumeContinuity(actor, saved, resumed);
  return true;
}

function authorizeConnectorRequest(ctx: SubstrateExecContext, request: Request) {
  if (
    request.headers.get("x-kabiro-runtime-attempt") !== ctx.attemptID ||
    request.headers.get("x-kabiro-runtime-generation") !== String(ctx.config.generation)
  )
    return false;
  const authorize = async () => {
    const sql = ctx.database.client;
    const db = drizzleTransaction(sql);
    const saved = await binding(ctx, sql);
    const actorUID = saved.actorUID;
    if (
      !actorUID ||
      saved.deleting ||
      saved.deleted ||
      request.headers.get("x-kabiro-runtime-actor-uid") !== actorUID
    )
      return false;
    const retainedSourceParent = Boolean(
      ctx.workspaceID && request.headers.get("x-kabiro-connector-role") === "parent",
    );
    const allocation = () => observeConnectorAllocation(ctx, sql, saved, actorUID);
    const [attempt] = await db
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
          isNull(runtimeAttempt.stopIntendedAt),
          noNewerWorkspaceAttempt(db),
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
      )
        return authorizeRetainedSourceReconnect(ctx, sql, workspaceID, saved, actorUID, allocation);
    }
    return authorizeStandardConnector(
      ctx,
      sql,
      saved,
      retainedSourceParent,
      attempt.sourceOnlyStart ? attempt.userID : null,
      allocation,
    );
  };
  return trackNativeOperation(authorize()).catch(() => false);
}

// One concrete facade. Substrate owns transitions; Kabiro retains only its
// existing Attempt intent, an immutable native binding, and observed outcomes.
// Construction performs no database writes or external calls.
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
    supportsInitialSourceRole: (sql: DatabaseTransaction) => supportsInitialSourceRole(ctx, sql),
    recover: () => recoverExecution(ctx),
    start: (userID: string, sourceOnly = false) => startExecution(ctx, userID, sourceOnly),
    get: () => getExecution(ctx),
    resume: (userID: string, sourceOnly = false) => resumeExecution(ctx, userID, sourceOnly),
    suspend: () => suspendExecution(ctx),
    stop: (handoff?: PendingWriterHandoff) => stopExecution(ctx, handoff),
    authorizeConnector: (request: Request) => authorizeConnectorRequest(ctx, request),
  };
}
