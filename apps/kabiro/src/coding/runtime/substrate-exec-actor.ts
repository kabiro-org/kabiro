import { createHmac } from "node:crypto";
import { and, eq, sql as expression, inArray, isNull, notInArray, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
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
  type SubstrateCall,
  SubstrateRPCError,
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
  substrateIsolatedGrantIn,
  substrateIsolatedPrincipalIn,
  substrateRetainedSourceIn,
  substrateRuntimePrincipalIn,
  substrateVerificationGrantIn,
  substrateVerificationPrincipalIn,
  substrateWorkspaceGrantIn,
  withRuntimeSingleflight,
} from "./substrate-authority";
import {
  absentBoundNativeResource,
  ensureActorEgressPolicy,
  ensureProjectBaseTag,
  isSourceTagFallbackRPC,
  projectAtespaceName,
  type SubstrateWorkspaceConfiguration,
} from "./substrate-configuration";
import {
  requireDurableROOTFS,
  requireSubstrateActor,
  toRuntimeActorObservation,
} from "./substrate-observation";
import { substrateResourceReservation } from "./substrate-resources";
import { substrateTemplateSHA256 } from "./substrate-template";

export { substrateTemplateSHA256 };
export type Database = ReturnType<typeof createDatabase>;

type BaseSubstrateExecutionConfig = {
  deployment: "owned-test" | "fresh-workspaces";
  database: string;
  projectID: string;
  generation: number;
  connection: SubstrateWorkspaceConfiguration["connection"];
  connectorURL: string;
  atespace?: string | undefined;
  templateName?: string | undefined;
  sourceTag?: { atespace: string; name: string } | undefined;
  atespaceUID: string;
  templateUID: string;
  templateVersion: string;
  templateSHA256: string;
  profile: string;
  runtime: SubstrateWorkspaceConfiguration["runtime"];
  resources?: { cpuMilli: number; memoryMiB: number } | undefined;
  workerSelector?: Record<string, string> | undefined;
  egressHosts?: string[] | undefined;
  openRegistryEgress?: boolean | undefined;
  environment?: { version: number; secretKey: string | null } | undefined;
  declaredApps?: string[] | undefined;
};

export type SubstrateConfiguration = BaseSubstrateExecutionConfig & { workspaceID: string };
export type SubstrateVerificationConfiguration = BaseSubstrateExecutionConfig & {
  verificationID: string;
};
export type SubstrateIsolatedConfiguration = Omit<BaseSubstrateExecutionConfig, "environment"> & {
  isolatedID: string;
  isolatedKind: "staging" | "publication";
  promotionID: string | null;
  environment: {
    environment: "development" | "main-preview";
    version: number;
    secretKey: string | null;
  };
};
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
  deleted: boolean;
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
  egressRules: Array<{ tlsPassthrough: { hostnames: string[]; ports: { numbers: number[] } } }>;
};

export const substrateActorSelector = (secret: string, attemptID: string) => ({
  "kabiro.dev/binding": createHmac("sha256", secret)
    .update(`substrate-create:${attemptID}`)
    .digest("hex")
    .slice(0, 48),
});

export function createSubstrateExecContext(
  database: Database,
  hub: RuntimeHub,
  secret: string,
  input: SubstrateExecutionConfig,
  shutdownCoding: CodingRuntimeShutdown,
  rpc?: SubstrateCall,
): SubstrateExecContext {
  const config = { ...input };
  const workspaceID = "workspaceID" in config ? config.workspaceID : undefined;
  const verificationID = "verificationID" in config ? config.verificationID : undefined;
  const isolated = "isolatedID" in config ? config : undefined;
  const ownerID = workspaceID ?? verificationID ?? isolated?.isolatedID;
  if (!ownerID) throw new Error("Native execution owner is missing");
  const attemptID = runtimeIdentity(ownerID, config.generation).attemptID;
  const atespace = config.atespace ?? projectAtespaceName(config.projectID);
  const actorName = `runtime-${attemptID.replaceAll("-", "")}`;
  const endpoint = new URL(config.connectorURL);
  return {
    database,
    hub,
    shutdownCoding,
    config,
    call: rpc ?? createPersistentSubstrateControl(config.connection),
    workspaceID,
    verificationID,
    isolated,
    ownerID,
    attemptID,
    atespace,
    templateName: config.templateName ?? "runtime",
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
const NOTIFIED_COLUMNS = [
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
): Promise<boolean> {
  const updated = await drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set(values)
    .where(and(eq(runtimeAttempt.id, attemptID), ...extraWhere))
    .returning({ id: runtimeAttempt.id });
  if (updated.length > 0 && (forceNotify || NOTIFIED_COLUMNS.some((c) => c in values)))
    await notifyRuntimeAttemptById(sql, attemptID);
  return updated.length > 0;
}

export const patchAttemptMetaIn = (
  sql: Database["client"] | DatabaseTransaction,
  attemptID: string,
  metaExpr: SQL,
  extraWhere: SQL[] = [],
  touchUpdatedAt = false,
  notify = false,
) =>
  updateAttemptIn(
    sql,
    attemptID,
    { meta: metaExpr, ...(touchUpdatedAt ? { updatedAt: expression`now()` } : {}) },
    extraWhere,
    notify,
  );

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
  if (fields.changeId) await assertUntrashedChangeTicketIn(drizzleTransaction(tx), fields.changeId);
  const environmentIntent = resolveEnvironmentIntent(ctx);
  const declaredApps = ctx.config.declaredApps ?? [];
  const meta = {
    parentConnectorTokenHash: hashConnectorToken(ctx.tokens.parent),
    actorName: ctx.actorName,
    bindingIntent: ctx.retainedIntent as Record<string, unknown>,
    ...(environmentIntent ? { environmentIntent } : {}),
    ...(fields.sourceOnlyStart ? { sourceOnlyStart: true } : {}),
  };
  const [promoted] = await tx<{ id: string }[]>`
    UPDATE kabiro.runtime_attempt
    SET state='create-intended', atespace=${ctx.atespace}, declared_apps=${JSON.stringify(declaredApps)}::jsonb,
        revision=${fields.revision}, created_by=${fields.userID}, meta=${JSON.stringify(meta)}::jsonb, updated_at=now()
    WHERE id=${ctx.attemptID} AND project_id=${fields.projectId} AND generation=${ctx.config.generation} AND state='provisioning'
      AND workspace_id IS NOT DISTINCT FROM ${fields.workspaceId ?? null}::uuid
      AND change_id IS NOT DISTINCT FROM ${fields.changeId ?? null}::uuid
      AND verification_id IS NOT DISTINCT FROM ${fields.verificationId ?? null}::uuid
      AND isolated_owner_id IS NOT DISTINCT FROM ${fields.isolatedOwnerId ?? null}::uuid
      AND isolated_kind IS NOT DISTINCT FROM ${fields.isolatedKind ?? null}
    RETURNING id`;
  if (!promoted) {
    await drizzleTransaction(tx)
      .insert(runtimeAttempt)
      .values({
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
  ensureActorEgressPolicy(ctx.call, ctx.ref, ctx.egressRules);

export async function binding(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction = ctx.database.client,
): Promise<LoadedBinding> {
  const [row] = await sql<
    {
      atespace: string | null;
      actorName: string | null;
      actorUID: string | null;
      stopping: boolean;
      deleted: boolean;
      checkpoint: unknown;
      observation: RuntimeActorObservation | null;
    }[]
  >`
    SELECT atespace, meta->>'actorName' AS "actorName", actor_uid AS "actorUID",
      state IN ('stopping','stopped') AS stopping, deleted_at IS NOT NULL AS deleted,
      NULLIF(meta->'checkpoint','null'::jsonb) AS checkpoint, observation
    FROM kabiro.runtime_attempt WHERE id=${ctx.attemptID} AND atespace IS NOT NULL`;
  if (
    !row?.atespace ||
    !row.actorName ||
    row.atespace !== ctx.atespace ||
    row.actorName !== ctx.actorName
  )
    throw new Error("Native current configuration differs from binding");
  return { ...row, atespace: row.atespace, actorName: row.actorName, intent: ctx.retainedIntent };
}

export const locked = <T>(
  ctx: SubstrateExecContext,
  action: (sql: Database["client"]) => Promise<T>,
) =>
  trackNativeOperation(
    withRuntimeSingleflight(`runtime:${ctx.ownerID}`, () => action(ctx.database.client)),
  );

export const getActor = (ctx: SubstrateExecContext) =>
  absentBoundNativeResource(ctx.call, "GetActor", { actor: ctx.ref });

async function remember(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction,
  saved: Binding,
  value: unknown,
) {
  const actor = requireSubstrateActor(value, saved);
  const res = await sql<{ id: string }[]>`
    UPDATE kabiro.runtime_attempt
    SET actor_uid = COALESCE(actor_uid, ${actor.metadata.uid}::uuid),
        observation = ${JSON.stringify(toRuntimeActorObservation(actor))}::jsonb
    WHERE id=${ctx.attemptID} AND deleted_at IS NULL AND (actor_uid IS NULL OR actor_uid=${actor.metadata.uid}::uuid)
    RETURNING id`;
  if (res.length !== 1) throw new Error("Native current Actor UID binding changed");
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
  let saved = await binding(ctx, sql);
  const createOrGet = async (includeSourceTag: boolean) => {
    try {
      return await ctx.call("CreateActor", {
        actor: {
          metadata: ctx.ref,
          actorTemplate: { atespace: ctx.atespace, name: ctx.templateName },
          workerSelector: { matchLabels: ctx.retainedIntent.actorSelector },
          ...(includeSourceTag && ctx.config.sourceTag ? { sourceTag: ctx.config.sourceTag } : {}),
        },
      });
    } catch (error) {
      if (error instanceof SubstrateRPCError && error.code === "AlreadyExists") {
        const existing = await getActor(ctx);
        if (existing) return existing;
      }
      throw error;
    }
  };
  let created: unknown;
  try {
    created = await createOrGet(true);
  } catch (error) {
    if (!ctx.config.sourceTag || !isSourceTagFallbackRPC(error)) throw error;
    delete ctx.config.sourceTag;
    delete ctx.retainedIntent.sourceTag;
    await sql`
      UPDATE kabiro.runtime_attempt
      SET meta=jsonb_set(meta,'{bindingIntent}',COALESCE(meta->'bindingIntent','{}'::jsonb)-'sourceTag',false),
          provision_intent=CASE WHEN provision_intent IS NOT NULL THEN provision_intent-'sourceTag' ELSE NULL END
      WHERE id=${ctx.attemptID}`;
    saved = await binding(ctx, sql);
    created = await createOrGet(false);
  }
  await remember(ctx, sql, saved, created);
  return binding(ctx, sql);
}

export async function observe(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction,
  saved: Binding,
) {
  const value = await getActor(ctx);
  if (!value) throw new Error("Original native Actor not observed");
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

export const currentGrant = (
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction,
  userID: string,
  newExecution = false,
  sourceOnly: boolean | "start" = false,
) => sql.begin((tx) => currentGrantIn(ctx, tx, userID, newExecution, sourceOnly));

const resolveExecutionPrincipalIn = (
  ctx: SubstrateExecContext,
  tx: DatabaseTransaction,
  allowRetainedSource: boolean,
) =>
  ctx.verificationID
    ? substrateVerificationPrincipalIn(tx, ctx.attemptID)
    : ctx.isolated
      ? substrateIsolatedPrincipalIn(tx, ctx.attemptID)
      : substrateRuntimePrincipalIn(tx, ctx.attemptID, allowRetainedSource);

export const resolveExecutionPrincipal = (
  ctx: SubstrateExecContext,
  sql: Database["client"],
  allowRetainedSource: boolean,
) => sql.begin((tx) => resolveExecutionPrincipalIn(ctx, tx, allowRetainedSource));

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

export type SuspendDurability = "asynchronous" | "synchronous";

export async function suspendIn(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  options?: { durability?: SuspendDurability },
) {
  const saved = await binding(ctx, sql);
  if (isRetiredBinding(saved)) throw new Error("Native Actor is stopping");
  const before = await observe(ctx, sql, saved);
  const [recorded] = await sql<{ state: string; readyAt: Date | null; changeId: string | null }[]>`
    SELECT state, ready_at AS "readyAt", change_id AS "changeId" FROM kabiro.runtime_attempt WHERE id=${ctx.attemptID}`;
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
  const wasHealthy =
    recorded?.readyAt !== null &&
    (recorded?.state === "ready" || (recorded?.state === "pausing" && !alreadySuspended));
  const envVersion = ctx.config.environment?.version;
  // Only shared Ticket Workspaces may publish a project-wide base tag; never personal workspaces.
  const tagEnvVersion =
    ctx.workspaceID !== undefined &&
    recorded?.changeId != null &&
    !ctx.isolated &&
    !ctx.verificationID &&
    wasHealthy &&
    ctx.atespace.startsWith("proj-") &&
    ctx.templateName.startsWith("tpl-") &&
    envVersion != null
      ? envVersion
      : null;
  const durability: SuspendDurability =
    options?.durability ?? (tagEnvVersion !== null ? "synchronous" : "asynchronous");
  if (before.status.state === "ACTOR_STATE_RUNNING" && ctx.workspaceID) {
    const [active] = await sql<{ id: string }[]>`
      SELECT a.id FROM kabiro.runtime_attempt a WHERE a.id=${ctx.attemptID}
        AND (EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=a.change_id AND t.state IN ('pending','dispatching','running','uncertain'))
          OR EXISTS(SELECT 1 FROM kabiro.change s WHERE s.session_runtime_attempt_id=a.id AND (s.session_stop_pending OR s.session_state IN ('starting','working'))))`;
    if (active)
      throw new CommandError(
        "conflict",
        "Stop Coding before pausing this Workspace. File access may resume compute, never AI work.",
      );
  }
  await updateAttemptIn(sql, ctx.attemptID, { state: "pausing", updatedAt: expression`now()` }, [
    notInArray(runtimeAttempt.state, ["stopping", "stopped"]),
  ]);
  ctx.hub.revoke(ctx.attemptID);
  const boundActor = { ...saved, actorUID: before.metadata.uid };
  const returned = alreadySuspended
    ? before
    : requireSubstrateActor(
        (
          (await ctx.call("SuspendActor", {
            actor: ctx.ref,
            options: {
              mode:
                durability === "synchronous"
                  ? "DURABILITY_MODE_SYNCHRONOUS"
                  : "DURABILITY_MODE_ASYNCHRONOUS",
            },
          })) as { actor?: unknown }
        )?.actor,
        boundActor,
      );
  const checkpoint = requireDurableROOTFS(returned, boundActor, {
    allowPendingDurable: durability === "asynchronous",
  });
  if (
    before.status.state === "ACTOR_STATE_RUNNING" &&
    checkpoint.generation <= (before.status.lastAssignedGeneration ?? 0)
  )
    throw new Error("Suspend did not produce the next snapshot generation");
  const nextObservation = alreadySuspended ? undefined : toRuntimeActorObservation(returned);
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

export async function stopIn(ctx: SubstrateExecContext, sql: Database["client"]) {
  let saved = await binding(ctx, sql);
  if (!saved.deleted) {
    if (ctx.workspaceID) await requireStoppedAgentInputsIn(sql, ctx.attemptID);
    await updateAttemptIn(sql, ctx.attemptID, { state: "stopping", updatedAt: expression`now()` });
    await ctx.shutdownCoding(ctx.attemptID);
    ctx.hub.suspend(ctx.attemptID);
    ctx.hub.revoke(ctx.attemptID);
    saved = await binding(ctx, sql);
    if (ctx.workspaceID) await requireStoppedAgentInputsIn(sql, ctx.attemptID);
    const value = await getActor(ctx);
    if (value) {
      const actor = await remember(ctx, sql, saved, value);
      try {
        await ctx.call("DeleteActor", {
          actor: ctx.ref,
          options: { uid: actor.metadata.uid, version: actor.metadata.version },
        });
      } catch (error) {
        if (!(error instanceof SubstrateRPCError && error.code === "NotFound")) throw error;
      }
    }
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
