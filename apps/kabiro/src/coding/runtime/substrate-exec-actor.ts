import { createHmac } from "node:crypto";
import {
  and,
  eq,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  type SQL,
} from "drizzle-orm";
import type { AnyPgColumn, PgUpdateSetSource } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { type RuntimeActorObservation, runtimeAttempt } from "#db/schema";
import {
  hashConnectorToken,
  resolveActorEgressRules,
  runtimeConnectorTokens,
  runtimeIdentity,
} from "#domain/runtime";
import {
  createPersistentSubstrateControl,
  type NativeActor,
  nativeActor,
  nativeRuntime,
  type SubstrateCall,
  substrateConnection,
} from "#runtime-kubernetes/substrate-control";
import { type CodingRuntimeShutdown, requireStoppedAgentInputsIn } from "../../agents/agent/api";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { assertUntrashedChangeTicketIn } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn } from "../../platform/usage/compute";
import { CommandError } from "../../shared/command-error";
import { removeRuntimeRepository } from "./git-http";
import type { RuntimeHub } from "./hub";
import { trackNativeOperation } from "./native-lock";
import {
  activeAgentTurnExistsSQL,
  activeChangeSessionExistsSQL,
  hasUnsettledBootstrapIn,
  substrateBootstrapContinuationBlocked,
  substrateIsolatedGrantIn,
  substrateIsolatedPrincipalIn,
  substrateRetainedSourceIn,
  substrateRuntimePrincipalIn,
  substrateTicketSourcePauseIn,
  substrateVerificationGrantIn,
  substrateVerificationPrincipalIn,
  substrateWorkspaceGrantIn,
  withRuntimeSingleflight,
} from "./substrate-authority";
import {
  absentBoundNativeResource,
  boundNativeCreateRejected,
  ensureProjectBaseTag,
  invalidateCachedBaseTag,
  invalidateVerifiedSubstrateMetadata,
  isSourceTagFallbackRPC,
  projectAtespaceName,
  verifySubstrateEgress,
  verifySubstrateProfile,
} from "./substrate-configuration";
import {
  requireDurableROOTFS,
  requireRecordedPause,
  requireROOTFSSnapshot,
  requireSubstrateActor,
  retainedPauseProgress,
  runtimeActorObservationSchema,
  toRuntimeActorObservation,
  validateObservation,
} from "./substrate-observation";
import { substrateResourceReservation, substrateResources } from "./substrate-resources";
import { substrateTemplateSHA256 } from "./substrate-template";

export {
  requireDurableROOTFS,
  requireROOTFSSnapshot,
  requireSubstrateActor,
  runtimeActorObservationSchema,
  substrateTemplateSHA256,
  toRuntimeActorObservation,
  validateObservation,
};
export type Database = ReturnType<typeof createDatabase>;

const configurationSchema = z.strictObject({
  deployment: z.enum(["owned-test", "fresh-workspaces"]),
  database: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  projectID: z.uuid(),
  workspaceID: z.uuid(),
  generation: z.number().int().positive(),
  connection: substrateConnection,
  connectorURL: z.url().refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "wss:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/internal/runtime-connect"
    );
  }, "Native Connector requires an exact WSS Kabiro endpoint"),
  atespace: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
    .optional(),
  templateName: z
    .string()
    .regex(/^(?:runtime(?:-[a-f0-9]{32})?|tpl-[a-f0-9]{8,58})$/)
    .optional(),
  sourceTag: z
    .strictObject({
      atespace: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
      name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    })
    .optional(),
  atespaceUID: z.uuid(),
  templateUID: z.uuid(),
  templateVersion: z.string().regex(/^[1-9][0-9]*$/),
  templateSHA256: z.string().regex(/^[a-f0-9]{64}$/),
  profile: z.string().min(1).max(63),
  runtime: nativeRuntime,
  resources: substrateResources.optional(),
  workerSelector: z.record(z.string(), z.string()).optional(),
  egressHosts: z.array(z.string().regex(/^[a-z0-9.-]+$/)).optional(),
  openRegistryEgress: z.boolean().optional(),
  environment: z
    .object({ version: z.number().int().nonnegative(), secretKey: z.string().nullable() })
    .optional(),
  declaredApps: z.array(z.string()).optional(),
});
export type SubstrateConfiguration = z.infer<typeof configurationSchema>;

const verificationConfiguration = configurationSchema
  .omit({ workspaceID: true })
  .extend({ verificationID: z.uuid() });
export type SubstrateVerificationConfiguration = z.infer<typeof verificationConfiguration>;

const isolatedConfiguration = configurationSchema.omit({ workspaceID: true }).extend({
  isolatedID: z.uuid(),
  isolatedKind: z.enum(["staging", "publication"]),
  promotionID: z.uuid().nullable(),
  environment: z.object({
    environment: z.enum(["development", "main-preview"]),
    version: z.number().int().nonnegative(),
    secretKey: z.string().nullable(),
  }),
});
export type SubstrateIsolatedConfiguration = z.infer<typeof isolatedConfiguration>;

export type SubstrateExecutionConfig =
  | SubstrateConfiguration
  | SubstrateVerificationConfiguration
  | SubstrateIsolatedConfiguration;

type RetainedIntent = SubstrateExecutionConfig & { actorSelector: Record<string, string> };

export type Binding = {
  intent: RetainedIntent;
  atespace: string;
  actorName: string;
  actorUID: string | null;
  attemptedAt: string | null;
  deleted: boolean;
  createRejected: boolean;
  checkpoint: unknown;
  observation: RuntimeActorObservation | null;
};

export type LoadedBinding = Binding & { stopping: boolean };

export type SubstrateExecContext = {
  database: Database;
  hub: RuntimeHub;
  shutdownCoding: CodingRuntimeShutdown;
  config: SubstrateExecutionConfig;
  call: SubstrateCall;
  workspaceID: string | undefined;
  verificationID: string | undefined;
  isolated: SubstrateIsolatedConfiguration | undefined;
  ownerID: string;
  attemptID: string;
  atespace: string;
  templateName: string;
  actorName: string;
  ref: { atespace: string; name: string };
  tokens: ReturnType<typeof runtimeConnectorTokens>;
  retainedIntent: RetainedIntent;
  egressRules: Array<{
    tlsPassthrough: { hostnames: string[]; ports: { numbers: number[] } };
  }>;
};

export function substrateActorSelector(secret: string, attemptID: string) {
  return {
    "kabiro.dev/binding": createHmac("sha256", secret)
      .update(`substrate-create:${attemptID}`)
      .digest("hex")
      .slice(0, 48),
  };
}

export function createSubstrateExecContext(
  database: Database,
  hub: RuntimeHub,
  secret: string,
  input: SubstrateExecutionConfig,
  shutdownCoding: CodingRuntimeShutdown,
  rpc?: SubstrateCall,
): SubstrateExecContext {
  const config = z
    .union([configurationSchema, verificationConfiguration, isolatedConfiguration])
    .parse(input);
  const call = rpc ?? createPersistentSubstrateControl(config.connection);
  const workspaceID = "workspaceID" in config ? config.workspaceID : undefined;
  const verificationID = "verificationID" in config ? config.verificationID : undefined;
  const isolated = "isolatedID" in config ? config : undefined;
  const ownerID = workspaceID ?? verificationID ?? isolated?.isolatedID;
  if (!ownerID) throw new Error("Native execution owner is missing");
  const attemptID = runtimeIdentity(ownerID, config.generation).attemptID;
  const compactID = attemptID.replaceAll("-", "");
  const atespace = config.atespace ?? projectAtespaceName(config.projectID);
  const templateName =
    config.templateName ?? (config.atespace ? `runtime-${compactID}` : "runtime");
  const actorName = `runtime-${compactID}`;
  const endpoint = new URL(config.connectorURL);
  return {
    database,
    hub,
    shutdownCoding,
    config,
    call,
    workspaceID,
    verificationID,
    isolated,
    ownerID,
    attemptID,
    atespace,
    templateName,
    actorName,
    ref: { atespace, name: actorName },
    tokens: runtimeConnectorTokens(secret, attemptID, config.generation),
    retainedIntent: {
      ...config,
      actorSelector: config.workerSelector ?? substrateActorSelector(secret, attemptID),
    },
    egressRules: resolveActorEgressRules({
      connectorHost: endpoint.hostname,
      connectorPort: Number(endpoint.port || 443),
      egressHosts: config.egressHosts,
      openRegistryEgress: config.openRegistryEgress,
      isolated: Boolean(isolated || verificationID),
    }),
  };
}

export const isRetiredBinding = (saved: LoadedBinding) => saved.stopping || saved.deleted;

const NOTIFIED_ATTEMPT_COLUMNS = [
  "state",
  "failure",
  "readyAt",
  "appReadyAt",
  "declaredApps",
  "deletedAt",
  "revision",
  "previewDesktop",
] as const;

export async function updateAttemptIn(
  sql: Database["client"] | DatabaseTransaction,
  attemptID: string,
  values: PgUpdateSetSource<typeof runtimeAttempt>,
  extraWhere: SQL[] = [],
  forceNotify = false,
) {
  const updated = await drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set(values)
    .where(and(eq(runtimeAttempt.id, attemptID), ...extraWhere))
    .returning({ id: runtimeAttempt.id });
  if (
    updated.length > 0 &&
    (forceNotify || NOTIFIED_ATTEMPT_COLUMNS.some((column) => column in values))
  ) {
    await notifyRuntimeAttemptById(sql, attemptID);
  }
}

export function patchAttemptMetaIn(
  sql: Database["client"] | DatabaseTransaction,
  attemptID: string,
  metaExpr: SQL,
  extraWhere: SQL[] = [],
  touchUpdatedAt = false,
  notify = false,
) {
  return updateAttemptIn(
    sql,
    attemptID,
    { meta: metaExpr, ...(touchUpdatedAt ? { updatedAt: expression`now()` } : {}) },
    extraWhere,
    notify,
  );
}

function resolveEnvironmentIntent(ctx: SubstrateExecContext) {
  if (!ctx.config.environment) return undefined;
  const environment =
    "isolatedID" in ctx.config ? ctx.config.environment.environment : "development";
  if (
    ctx.isolated?.isolatedKind === "publication" &&
    (environment !== "development" ||
      ctx.config.environment.version !== 0 ||
      ctx.config.environment.secretKey !== null)
  )
    throw new Error("Publication cannot inherit Project environments");
  return {
    environment,
    version: ctx.config.environment.version,
    secretKey: ctx.config.environment.secretKey,
  };
}

export async function insertAttemptIntentIn(
  ctx: SubstrateExecContext,
  tx: DatabaseTransaction,
  fields: {
    projectId: string;
    revision: string;
    userID: string;
    workspaceId?: string;
    changeId?: string | null;
    verificationId?: string;
    isolatedOwnerId?: string;
    isolatedKind?: "verification" | "staging" | "publication";
    sourceOnlyStart?: boolean;
  },
) {
  await admitComputeIn(tx, ctx.config.projectID, substrateResourceReservation(ctx.config));
  const db = drizzleTransaction(tx);
  if (fields.changeId) await assertUntrashedChangeTicketIn(db, fields.changeId);
  const environmentIntent = resolveEnvironmentIntent(ctx);
  const declaredApps = ctx.config.declaredApps ?? [];
  const meta = {
    parentConnectorTokenHash: hashConnectorToken(ctx.tokens.parent),
    actorName: ctx.actorName,
    bindingIntent: ctx.retainedIntent as Record<string, unknown>,
    ...(environmentIntent ? { environmentIntent } : {}),
    ...(fields.sourceOnlyStart ? { sourceOnlyStart: true } : {}),
  };
  const eqOrNull = (col: AnyPgColumn, value: string | null | undefined) =>
    value ? eq(col, value) : isNull(col);
  const [promoted] = await db
    .update(runtimeAttempt)
    .set({
      state: "create-intended",
      atespace: ctx.atespace,
      declaredApps,
      revision: fields.revision,
      createdBy: fields.userID,
      meta,
      updatedAt: expression`now()`,
    })
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        eq(runtimeAttempt.projectId, fields.projectId),
        eq(runtimeAttempt.generation, ctx.config.generation),
        eq(runtimeAttempt.state, "provisioning"),
        eqOrNull(runtimeAttempt.workspaceId, fields.workspaceId),
        eqOrNull(runtimeAttempt.changeId, fields.changeId),
        eqOrNull(runtimeAttempt.verificationId, fields.verificationId),
        eqOrNull(runtimeAttempt.isolatedOwnerId, fields.isolatedOwnerId),
        eqOrNull(runtimeAttempt.isolatedKind, fields.isolatedKind),
      ),
    )
    .returning({ id: runtimeAttempt.id });
  if (!promoted) {
    await db.insert(runtimeAttempt).values({
      id: ctx.attemptID,
      projectId: fields.projectId,
      ...(fields.workspaceId ? { workspaceId: fields.workspaceId } : {}),
      ...(fields.changeId !== undefined ? { changeId: fields.changeId } : {}),
      ...(fields.verificationId ? { verificationId: fields.verificationId } : {}),
      ...(fields.isolatedOwnerId ? { isolatedOwnerId: fields.isolatedOwnerId } : {}),
      ...(fields.isolatedKind ? { isolatedKind: fields.isolatedKind } : {}),
      declaredApps,
      generation: ctx.config.generation,
      revision: fields.revision,
      state: "create-intended",
      createdBy: fields.userID,
      atespace: ctx.atespace,
      meta,
    });
  }
  await notifyRuntimeAttemptById(tx, ctx.attemptID);
}

export const egress = (ctx: SubstrateExecContext) =>
  verifySubstrateEgress({
    call: ctx.call,
    atespace: ctx.atespace,
    actorName: ctx.actorName,
    templateName: ctx.templateName,
    templateVersion: ctx.config.templateVersion,
    templateUID: ctx.config.templateUID,
    ref: ctx.ref,
    egressRules: ctx.egressRules,
  });

const bindingIdentitySchema = z.object({
  projectID: z.string(),
  generation: z.number(),
  atespaceUID: z.string(),
  templateUID: z.string(),
});

export async function binding(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction = ctx.database.client,
): Promise<LoadedBinding> {
  const [row] = await drizzleTransaction(sql)
    .select({
      intent: expression<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
      atespace: runtimeAttempt.atespace,
      actorName: expression<string | null>`${runtimeAttempt.meta}->>'actorName'`,
      actorUID: runtimeAttempt.actorUid,
      attemptedAt: expression<string | null>`${runtimeAttempt.meta}->>'createAttemptedAt'`,
      createRejected: expression<boolean>`COALESCE((${runtimeAttempt.meta}->>'createRejected')::boolean, false)`,
      stopping: expression<boolean>`${runtimeAttempt.state} IN ('stopping', 'stopped')`,
      deleted: expression<boolean>`${runtimeAttempt.deletedAt} IS NOT NULL`,
      checkpoint: expression<unknown>`NULLIF(${runtimeAttempt.meta}->'checkpoint', 'null'::jsonb)`,
      observation: runtimeAttempt.observation,
    })
    .from(runtimeAttempt)
    .where(and(eq(runtimeAttempt.id, ctx.attemptID), isNotNull(runtimeAttempt.atespace)));
  const identity = bindingIdentitySchema.safeParse(row?.intent);
  if (
    !row?.atespace ||
    !row.actorName ||
    row.atespace !== ctx.atespace ||
    row.actorName !== ctx.actorName ||
    !identity.success ||
    identity.data.projectID !== ctx.config.projectID ||
    identity.data.generation !== ctx.config.generation ||
    identity.data.atespaceUID !== ctx.config.atespaceUID ||
    identity.data.templateUID !== ctx.config.templateUID
  )
    throw new Error("Native current configuration differs from immutable binding");
  return { ...row, atespace: row.atespace, actorName: row.actorName, intent: ctx.retainedIntent };
}

export function locked<T>(
  ctx: SubstrateExecContext,
  action: (sql: Database["client"]) => Promise<T>,
) {
  return trackNativeOperation(
    withRuntimeSingleflight(`runtime:${ctx.ownerID}`, () => action(ctx.database.client)),
  );
}

export const profile = (ctx: SubstrateExecContext) =>
  verifySubstrateProfile({
    call: ctx.call,
    atespace: ctx.atespace,
    templateName: ctx.templateName,
    atespaceUID: ctx.config.atespaceUID,
    templateUID: ctx.config.templateUID,
    templateVersion: ctx.config.templateVersion,
    templateSHA256: ctx.config.templateSHA256,
  });

export const getActor = (ctx: SubstrateExecContext) =>
  absentBoundNativeResource(ctx.call, "GetActor", { actor: ctx.ref });

async function remember(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction,
  saved: Binding,
  value: unknown,
) {
  const actor = validateObservation(saved, value);
  const result = await drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set({
      actorUid: expression`COALESCE(${runtimeAttempt.actorUid},${actor.metadata.uid}::uuid)`,
      observation: toRuntimeActorObservation(actor, saved),
    })
    .where(
      and(
        eq(runtimeAttempt.id, ctx.attemptID),
        isNull(runtimeAttempt.deletedAt),
        or(isNull(runtimeAttempt.actorUid), eq(runtimeAttempt.actorUid, actor.metadata.uid)),
      ),
    )
    .returning({ attemptID: runtimeAttempt.id });
  if (result.length !== 1) throw new Error("Native current Actor UID binding changed");
  return actor;
}

export function allow(ctx: SubstrateExecContext, uid: string) {
  ctx.hub.allow(
    ctx.attemptID,
    ctx.config.generation,
    hashConnectorToken(ctx.tokens.parent),
    hashConnectorToken(ctx.tokens.child),
    uid,
  );
}

export async function createNativeActorOnce(
  ctx: SubstrateExecContext,
  sql: Database["client"],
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
  let saved = await binding(ctx, sql);
  invalidateVerifiedSubstrateMetadata(ctx.atespace, ctx.actorName, "actor");
  const createActor = (includeSourceTag: boolean) =>
    ctx.call("CreateActor", {
      actor: {
        metadata: ctx.ref,
        actorTemplate: { atespace: ctx.atespace, name: ctx.templateName },
        workerSelector: { matchLabels: ctx.retainedIntent.actorSelector },
        ...(includeSourceTag && ctx.config.sourceTag ? { sourceTag: ctx.config.sourceTag } : {}),
      },
    });
  let created: unknown;
  try {
    try {
      created = await createActor(true);
    } catch (error) {
      if (!ctx.config.sourceTag || !isSourceTagFallbackRPC(error)) throw error;
      invalidateCachedBaseTag(ctx.config.sourceTag.atespace, ctx.config.sourceTag.name);
      delete ctx.config.sourceTag;
      delete ctx.retainedIntent.sourceTag;
      await drizzleTransaction(sql)
        .update(runtimeAttempt)
        .set({
          meta: expression`jsonb_set(${runtimeAttempt.meta}, '{bindingIntent}', COALESCE(${runtimeAttempt.meta}->'bindingIntent', '{}'::jsonb) - 'sourceTag', false)`,
          provisionIntent: expression`CASE WHEN ${runtimeAttempt.provisionIntent} IS NOT NULL THEN ${runtimeAttempt.provisionIntent} - 'sourceTag' ELSE NULL END`,
        })
        .where(eq(runtimeAttempt.id, ctx.attemptID));
      saved = await binding(ctx, sql);
      created = await createActor(false);
    }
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

export async function observe(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction,
  saved: Binding,
  options?: { profileVerified?: boolean },
) {
  if (saved.createRejected)
    throw new Error("Native Create was rejected; an existing Actor is never adopted");
  if (!options?.profileVerified) await profile(ctx);
  const value = await getActor(ctx);
  if (!value) throw new Error("Original native Actor not observed; create is never replayed");
  const actor = await remember(ctx, sql, saved, value);
  if (
    (ctx.verificationID || ctx.workspaceID) &&
    ["ACTOR_STATE_RESUMING", "ACTOR_STATE_RUNNING"].includes(actor.status.state)
  ) {
    await patchAttemptMetaIn(
      sql,
      ctx.attemptID,
      expression`${runtimeAttempt.meta} - 'computeWaitReason'`,
      [
        expression`${runtimeAttempt.meta}->>'computeWaitReason' = 'compute-capacity'`,
        inArray(runtimeAttempt.state, ["starting", "ready"]),
      ],
      true,
      true,
    );
  }
  return actor;
}

async function currentGrantIn(
  ctx: SubstrateExecContext,
  tx: DatabaseTransaction,
  userID: string,
  newExecution = false,
  sourceOnly: boolean | "start" = false,
) {
  if (sourceOnly === true) {
    if (!ctx.workspaceID || ctx.verificationID || ctx.isolated)
      throw new CommandError("forbidden", "Current Workspace Source grant required");
    const workspace = await workspaceAuthorityIn(tx, ctx.workspaceID, userID, true);
    const retained = await substrateRetainedSourceIn(tx, ctx.workspaceID, ctx.attemptID);
    if (!retained || retained.projectID !== ctx.config.projectID)
      throw new CommandError("conflict", "Current retained Actor Source grant required");
    return workspace;
  }
  if (ctx.verificationID)
    return substrateVerificationGrantIn(
      tx,
      ctx.config.projectID,
      ctx.verificationID,
      ctx.attemptID,
      userID,
    );
  if (ctx.isolated)
    return substrateIsolatedGrantIn(tx, ctx.config.projectID, ctx.isolated, ctx.attemptID, userID);
  if (!ctx.workspaceID) throw new Error("Native Workspace identity is missing");
  const workspace = await substrateWorkspaceGrantIn(
    ctx.database,
    tx,
    ctx.workspaceID,
    userID,
    newExecution,
    sourceOnly === "start",
  );
  if (workspace.projectID !== ctx.config.projectID)
    throw new CommandError("forbidden", "Native Workspace Project differs from its grant");
  return workspace;
}

export async function currentGrant(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction,
  userID: string,
  newExecution = false,
  sourceOnly: boolean | "start" = false,
) {
  return sql.begin((tx) => currentGrantIn(ctx, tx, userID, newExecution, sourceOnly));
}

function resolveExecutionPrincipalIn(
  ctx: SubstrateExecContext,
  tx: DatabaseTransaction,
  allowRetainedSource: boolean,
) {
  if (ctx.verificationID) return substrateVerificationPrincipalIn(tx, ctx.attemptID);
  if (ctx.isolated) return substrateIsolatedPrincipalIn(tx, ctx.attemptID);
  return substrateRuntimePrincipalIn(tx, ctx.attemptID, allowRetainedSource);
}

export function resolveExecutionPrincipal(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  allowRetainedSource: boolean,
) {
  return sql.begin((tx) => resolveExecutionPrincipalIn(ctx, tx, allowRetainedSource));
}

export async function authorizeWithPrincipalFallback(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  allowRetainedSource: boolean,
  sourceOnlyUserID: string | null,
): Promise<{ principal: string; grantMode: boolean | "start" }> {
  try {
    return await sql.begin(async (tx) => {
      const principal = await resolveExecutionPrincipalIn(ctx, tx, allowRetainedSource);
      await currentGrantIn(ctx, tx, principal);
      return { principal, grantMode: false as const };
    });
  } catch (cause) {
    if (!sourceOnlyUserID) throw cause;
    await currentGrant(ctx, sql, sourceOnlyUserID, false, "start");
    return { principal: sourceOnlyUserID, grantMode: "start" };
  }
}

export const retainedTicketPause = (ctx: SubstrateExecContext, sql: Database["client"]) =>
  ctx.workspaceID ? sql.begin((tx) => substrateTicketSourcePauseIn(tx, ctx.attemptID)) : null;

export async function requireSettledBootstrap(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  saved: Binding,
  generation = 0,
) {
  if (
    (saved.checkpoint || generation > 0) &&
    (await hasUnsettledBootstrapIn(sql, ctx.config.deployment, ctx.workspaceID, ctx.attemptID))
  )
    throw new CommandError("conflict", substrateBootstrapContinuationBlocked);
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
  await updateAttemptIn(
    sql,
    ctx.attemptID,
    { state: "failed", failure, updatedAt: expression`now()` },
    [
      inArray(runtimeAttempt.state, ["starting", "ready", "pausing", "paused", "failed"]),
      expression`(${runtimeAttempt.state}<>'failed' OR ${runtimeAttempt.failure} IS DISTINCT FROM ${failure})`,
    ],
  );
}

async function assertFreshPauseAllowed(ctx: SubstrateExecContext, sql: Database["client"]) {
  if (
    (await hasUnsettledBootstrapIn(sql, ctx.config.deployment, ctx.workspaceID, ctx.attemptID)) &&
    !ctx.hub.sourceConnected(ctx.attemptID)
  )
    throw new CommandError(
      "unavailable",
      "Initial Source is unavailable. No native checkpoint was dispatched because workload liveness is unconfirmed.",
    );
  if (!ctx.workspaceID) return;
  const [active] = await drizzleTransaction(sql).execute<{ id: string }>(expression`
    SELECT a.id FROM kabiro.runtime_attempt a WHERE a.id=${ctx.attemptID}
    AND (${activeAgentTurnExistsSQL(expression`a.change_id`)}
      OR ${activeChangeSessionExistsSQL(expression`a.id`)})`);
  if (active)
    throw new CommandError(
      "conflict",
      "Stop Coding before pausing this Workspace. File access may resume compute, never AI work.",
    );
}

export type SuspendDurability = "asynchronous" | "synchronous";

// Only shared Ticket Workspaces (changeId !== null) may publish a project-wide base tag;
// Personal Workspaces may consume it, but must never leak personal state to other users or background agents.
function baseTagEnvVersion(
  ctx: SubstrateExecContext,
  changeId: string | null | undefined,
  wasHealthy: boolean,
): number | null {
  const envVersion = ctx.config.environment?.version;
  if (
    ctx.workspaceID === undefined ||
    changeId == null ||
    ctx.isolated ||
    ctx.verificationID ||
    !wasHealthy ||
    !ctx.atespace.startsWith("proj-") ||
    !ctx.templateName.startsWith("tpl-") ||
    envVersion == null
  )
    return null;
  return envVersion;
}

function canAcceptPendingDurable(
  durability: SuspendDurability,
  continuation: ReturnType<typeof requireRecordedPause> | ReturnType<typeof retainedPauseProgress>,
) {
  const state =
    continuation && "durableSnapshot" in continuation
      ? continuation.durableSnapshot.state
      : continuation?.state;
  return durability === "asynchronous" && state !== "SNAPSHOT_STORAGE_STATE_COMPLETED";
}

export async function suspendIn(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  options?: { durability?: SuspendDurability },
) {
  const saved = await binding(ctx, sql);
  if (isRetiredBinding(saved)) throw new Error("Native Actor is stopping");
  const before = await observe(ctx, sql, saved);
  const [recorded] = await drizzleTransaction(sql)
    .select({
      state: runtimeAttempt.state,
      readyAt: runtimeAttempt.readyAt,
      changeId: runtimeAttempt.changeId,
    })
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
  const wasHealthy =
    recorded?.readyAt !== null &&
    (recorded?.state === "ready" || (recorded?.state === "pausing" && !alreadySuspended));
  const tagEnvVersion = baseTagEnvVersion(ctx, recorded?.changeId, wasHealthy);
  const durability: SuspendDurability =
    options?.durability ?? (tagEnvVersion !== null ? "synchronous" : "asynchronous");
  const continuation = reentering
    ? requireRecordedPause(before, saved)
    : alreadySuspended
      ? retainedPauseProgress(saved)
      : undefined;
  const allowPendingDurable = canAcceptPendingDurable(durability, continuation);
  if (!alreadySuspended && !reentering) await assertFreshPauseAllowed(ctx, sql);
  await updateAttemptIn(sql, ctx.attemptID, { state: "pausing", updatedAt: expression`now()` }, [
    notInArray(runtimeAttempt.state, ["stopping", "stopped"]),
  ]);
  ctx.hub.revoke(ctx.attemptID);
  const boundActor = { ...saved, actorUID: before.metadata.uid };
  const returned = alreadySuspended
    ? before
    : requireSubstrateActor(
        z.object({ actor: nativeActor }).parse(
          await ctx.call("SuspendActor", {
            actor: ctx.ref,
            options: {
              mode:
                durability === "synchronous"
                  ? "DURABILITY_MODE_SYNCHRONOUS"
                  : "DURABILITY_MODE_ASYNCHRONOUS",
            },
          }),
        ).actor,
        boundActor,
      );
  if (!alreadySuspended && BigInt(returned.metadata.version) < BigInt(before.metadata.version))
    throw new Error("Stale native resource version");
  const checkpoint = requireDurableROOTFS(returned, boundActor, continuation, {
    allowPendingDurable,
  });
  if (
    before.status.state === "ACTOR_STATE_RUNNING" &&
    checkpoint.generation <= (before.status.lastAssignedGeneration ?? 0)
  )
    throw new Error("Suspend did not produce the next snapshot generation");
  const nextObservation = alreadySuspended
    ? undefined
    : toRuntimeActorObservation(returned, boundActor);
  await sql.begin(async (tx) => {
    await patchAttemptMetaIn(
      tx,
      ctx.attemptID,
      expression`${runtimeAttempt.meta} || jsonb_build_object('checkpoint', ${JSON.stringify(checkpoint)}::jsonb)`,
    );
    await updateAttemptIn(
      tx,
      ctx.attemptID,
      {
        state: "paused",
        ...(nextObservation ? { observation: nextObservation } : {}),
        failure: expression`CASE WHEN ${runtimeAttempt.readyAt} IS NULL THEN ${runtimeAttempt.failure} ELSE NULL END`,
        updatedAt: expression`now()`,
      },
      [notInArray(runtimeAttempt.state, ["stopping", "stopped"])],
    );
  });
  if (
    tagEnvVersion !== null &&
    checkpoint.durableSnapshot.state === "SNAPSHOT_STORAGE_STATE_COMPLETED"
  ) {
    await ensureProjectBaseTag(ctx.call, {
      atespace: ctx.atespace,
      templateName: ctx.templateName,
      envVersion: tagEnvVersion,
      actorName: ctx.actorName,
    }).catch(reportFailure("Project base tag creation failed"));
  }
}

async function deleteNativeActor(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  saved: Binding,
) {
  const value = await getActor(ctx);
  invalidateVerifiedSubstrateMetadata(ctx.atespace, ctx.actorName, "actor");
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
}

export async function stopIn(ctx: SubstrateExecContext, sql: Database["client"]) {
  let saved = await binding(ctx, sql);
  if (!saved.deleted) {
    if (ctx.workspaceID) await requireStoppedAgentInputsIn(sql, ctx.attemptID);
    await updateAttemptIn(sql, ctx.attemptID, {
      state: "stopping",
      updatedAt: expression`now()`,
    });
    await ctx.shutdownCoding(ctx.attemptID);
    ctx.hub.suspend(ctx.attemptID);
    ctx.hub.revoke(ctx.attemptID);
    saved = await binding(ctx, sql);
    if (ctx.workspaceID) await requireStoppedAgentInputsIn(sql, ctx.attemptID);
    await deleteNativeActor(ctx, sql, saved);
    await removeRuntimeRepository(ctx.attemptID).catch(
      reportFailure("Runtime repository cleanup failed"),
    );
    await updateAttemptIn(sql, ctx.attemptID, { deletedAt: expression`now()` }, [
      isNull(runtimeAttempt.deletedAt),
    ]);
  }
  await updateAttemptIn(sql, ctx.attemptID, { state: "stopped", updatedAt: expression`now()` }, [
    expression`${runtimeAttempt.state}<>'stopped'`,
  ]);
}
