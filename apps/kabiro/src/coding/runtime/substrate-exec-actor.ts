import { createHmac } from "node:crypto";
import { and, eq, sql as expression, inArray, isNotNull, isNull, or, type SQL } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { runtimeAttempt } from "#db/schema";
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
  nativeMetadata,
  nativeRuntime,
  nativeSnapshot,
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
import { absentBoundNativeResource, isNotFoundRPC } from "./substrate-configuration";
import {
  hasUnsettledBootstrapIn,
  substrateBootstrapContinuationBlocked,
  substrateRetainedSourceIn,
  substrateRuntimePrincipalIn,
  substrateTicketSourcePauseIn,
  substrateWorkspaceGrantIn,
  withRuntimeSingleflight,
} from "./substrate-grant";
import { substrateIsolatedGrantIn, substrateIsolatedPrincipalIn } from "./substrate-isolated-grant";
import { substrateResourceReservation, substrateResources } from "./substrate-resources";
import { canonicalSubstrateJSON, substrateTemplateSHA256 } from "./substrate-template";
import {
  substrateVerificationGrantIn,
  substrateVerificationPrincipalIn,
} from "./substrate-verification-grant";

export { substrateTemplateSHA256 };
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
    .regex(/^runtime(?:-[a-f0-9]{32})?$/)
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
  deleting: boolean;
  deleted: boolean;
  createRejected: boolean;
  checkpoint: unknown;
  observation: unknown;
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
  if (config.deployment === "owned-test" && !/^owned_[a-f0-9]{32}$/.test(config.database))
    throw new Error("Owned native proof requires its explicitly owned database");
  const call = rpc ?? createPersistentSubstrateControl(config.connection);
  const workspaceID = "workspaceID" in config ? config.workspaceID : undefined;
  const verificationID = "verificationID" in config ? config.verificationID : undefined;
  const isolated = "isolatedID" in config ? config : undefined;
  const ownerID = workspaceID ?? verificationID ?? isolated?.isolatedID;
  if (!ownerID) throw new Error("Native execution owner is missing");
  const attemptID = runtimeIdentity(ownerID, config.generation).attemptID;
  const compactID = attemptID.replaceAll("-", "");
  const atespace = config.atespace ?? `fa-${compactID}`;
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

export const isRetiredBinding = (saved: LoadedBinding) =>
  saved.stopping || saved.deleting || saved.deleted;

export function updateAttemptIn(
  sql: Database["client"] | DatabaseTransaction,
  attemptID: string,
  values: PgUpdateSetSource<typeof runtimeAttempt>,
  extraWhere: SQL[] = [],
) {
  return drizzleTransaction(sql)
    .update(runtimeAttempt)
    .set(values)
    .where(and(eq(runtimeAttempt.id, attemptID), ...extraWhere));
}

export function patchAttemptMetaIn(
  sql: Database["client"] | DatabaseTransaction,
  attemptID: string,
  metaExpr: SQL,
  extraWhere: SQL[] = [],
  touchUpdatedAt = false,
) {
  return updateAttemptIn(
    sql,
    attemptID,
    { meta: metaExpr, ...(touchUpdatedAt ? { updatedAt: expression`now()` } : {}) },
    extraWhere,
  );
}

function compatibleSandboxRuntime(
  actual: z.infer<typeof nativeRuntime>,
  expected: z.infer<typeof nativeRuntime>,
) {
  if (actual.sandboxClass !== expected.sandboxClass) return false;
  const archOf = (rt: z.infer<typeof nativeRuntime>) =>
    rt.version.attributes.find((attr) => attr.key === "architecture")?.value;
  const actualArch = archOf(actual);
  const expectedArch = archOf(expected);
  return !actualArch || !expectedArch || actualArch === expectedArch;
}

const sameCanonical = (actual: unknown, expected: unknown) =>
  JSON.stringify(canonicalSubstrateJSON(actual)) ===
  JSON.stringify(canonicalSubstrateJSON(expected));

const egressRuleSchema = z.object({
  tlsPassthrough: z.object({
    hostnames: z.array(z.string()),
    ports: z.object({ numbers: z.array(z.number()) }),
  }),
});

export function requireSubstrateActor(
  value: unknown,
  binding: Pick<Binding, "atespace" | "actorName" | "actorUID" | "attemptedAt" | "intent">,
): NativeActor {
  const actor = nativeActor.parse(value);
  if (
    actor.metadata.atespace !== binding.atespace ||
    actor.metadata.name !== binding.actorName ||
    (binding.actorUID !== null && actor.metadata.uid !== binding.actorUID) ||
    actor.actorTemplate.atespace !== binding.atespace ||
    actor.actorTemplate.name !== (binding.intent.templateName ?? "runtime") ||
    actor.sourceTag ||
    !actor.workerSelector?.matchLabels ||
    !sameCanonical(actor.workerSelector.matchLabels, binding.intent.actorSelector) ||
    !binding.attemptedAt
  )
    throw new Error("Native Actor differs from its immutable create binding");
  if (
    (actor.status.state === "ACTOR_STATE_RUNNING" && !actor.status.workerAssignment) ||
    (actor.status.workerAssignment &&
      !compatibleSandboxRuntime(
        actor.status.workerAssignment.sandboxRuntime,
        binding.intent.runtime,
      ))
  )
    throw new Error("Native Actor runtime/profile identity differs from its binding");
  return actor;
}

function currentGenerationSnapshot(actor: NativeActor, missingMessage: string) {
  const snapshots = (actor.status.snapshots ?? []).filter(
    (s) =>
      z.object({ generation: z.number() }).parse(s).generation ===
      actor.status.lastAssignedGeneration,
  );
  if (snapshots.length !== 1) throw new Error(missingMessage);
  return snapshots[0];
}

function snapshotMatchesBinding(
  snapshot: {
    uuid: string;
    actorTemplateUid: string;
    sandboxRuntime: z.infer<typeof nativeRuntime>;
    durableSnapshot: { object: { snapshotUri: string } };
  },
  actor: NativeActor,
  binding: Pick<Binding, "intent" | "atespace">,
) {
  const uri = new URL(snapshot.durableSnapshot.object.snapshotUri);
  return (
    snapshot.actorTemplateUid === binding.intent.templateUID &&
    compatibleSandboxRuntime(snapshot.sandboxRuntime, binding.intent.runtime) &&
    ["s3:", "gs:"].includes(uri.protocol) &&
    !uri.search &&
    !uri.hash &&
    !uri.username &&
    !uri.password &&
    Boolean(uri.hostname) &&
    uri.pathname.endsWith(
      `/atespaces/${binding.atespace}/actors/${actor.metadata.uid}/snapshots/${snapshot.uuid}`,
    )
  );
}

type ExpectedSnapshot = {
  uuid: string;
  generation: number;
  fidelity?: string;
  durableSnapshot?: { object: { snapshotUri: string } };
};

export function requireDurableROOTFS(
  actor: NativeActor,
  binding: Pick<Binding, "intent" | "atespace" | "actorUID">,
  expected?: ExpectedSnapshot,
) {
  if (actor.metadata.uid !== binding.actorUID || actor.status.state !== "ACTOR_STATE_SUSPENDED")
    throw new Error("Original native Actor is not suspended");
  return requireROOTFSSnapshot(actor, binding, expected);
}

export function requireROOTFSSnapshot(
  actor: NativeActor,
  binding: Pick<Binding, "intent" | "atespace" | "actorUID">,
  expected?: ExpectedSnapshot,
) {
  if (actor.metadata.uid !== binding.actorUID)
    throw new Error("ROOTFS snapshot belongs to another native Actor");
  const snapshot = nativeSnapshot.parse(
    currentGenerationSnapshot(actor, "Current ROOTFS snapshot generation is unconfirmed"),
  );
  if (
    !snapshotMatchesBinding(snapshot, actor, binding) ||
    (expected &&
      (expected.uuid !== snapshot.uuid ||
        expected.generation !== snapshot.generation ||
        (expected.fidelity !== undefined && expected.fidelity !== snapshot.fidelity) ||
        (expected.durableSnapshot &&
          expected.durableSnapshot.object.snapshotUri !==
            snapshot.durableSnapshot.object.snapshotUri)))
  )
    throw new Error(
      "Durable ROOTFS snapshot identity differs from the original Actor/template/runtime/generation",
    );
  return { actorUID: actor.metadata.uid, templateUID: binding.intent.templateUID, ...snapshot };
}

const recordedPauseSnapshot = nativeSnapshot.extend({
  durableSnapshot: nativeSnapshot.shape.durableSnapshot.extend({
    state: z.enum(["SNAPSHOT_STORAGE_STATE_PENDING", "SNAPSHOT_STORAGE_STATE_COMPLETED"]),
  }),
});

export type RecordedPauseSnapshot = z.infer<typeof recordedPauseSnapshot>;

function requireRecordedPause(actor: NativeActor, saved: Binding): RecordedPauseSnapshot {
  const progress = recordedPauseSnapshot.safeParse(
    currentGenerationSnapshot(actor, "Recorded ROOTFS pause generation is unconfirmed"),
  );
  if (!progress.success)
    throw new CommandError(
      "unavailable",
      "Recorded native pause identity is unconfirmed; no operation was repeated",
    );
  const snapshot = progress.data;
  const previous = saved.checkpoint ? nativeSnapshot.parse(saved.checkpoint) : null;
  if (
    !snapshotMatchesBinding(snapshot, actor, saved) ||
    snapshot.generation !== (previous?.generation ?? 0) + 1
  )
    throw new Error("Recorded ROOTFS pause identity/generation differs from its original binding");
  return snapshot;
}

function retainedPauseProgress(saved: Binding) {
  const observed = nativeActor.safeParse(saved.observation);
  const previous = saved.checkpoint ? nativeSnapshot.parse(saved.checkpoint) : null;
  if (
    !observed.success ||
    observed.data.status.lastAssignedGeneration !== (previous?.generation ?? 0) + 1
  )
    return undefined;
  return requireRecordedPause(observed.data, saved);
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
    isolatedKind?: "verification" | "staging" | "publication";
    sourceOnlyStart?: boolean;
  },
) {
  await admitComputeIn(tx, ctx.config.projectID, substrateResourceReservation(ctx.config));
  const db = drizzleTransaction(tx);
  if (fields.changeId) await assertUntrashedChangeTicketIn(db, fields.changeId);
  let environmentIntent:
    | { environment: "development" | "main-preview"; version: number; secretKey: string | null }
    | undefined;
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
    environmentIntent = {
      environment,
      version: ctx.config.environment.version,
      secretKey: ctx.config.environment.secretKey,
    };
  }
  await db.insert(runtimeAttempt).values({
    id: ctx.attemptID,
    projectId: fields.projectId,
    ...(fields.workspaceId ? { workspaceId: fields.workspaceId } : {}),
    ...(fields.changeId !== undefined ? { changeId: fields.changeId } : {}),
    ...(fields.verificationId ? { verificationId: fields.verificationId } : {}),
    ...(fields.isolatedKind ? { isolatedKind: fields.isolatedKind } : {}),
    ...(ctx.config.declaredApps ? { declaredApps: ctx.config.declaredApps } : {}),
    generation: ctx.config.generation,
    revision: fields.revision,
    state: "create-intended",
    createdBy: fields.userID,
    atespace: ctx.atespace,
    meta: {
      parentConnectorTokenHash: hashConnectorToken(ctx.tokens.parent),
      createIntendedAt: new Date().toISOString(),
      actorName: ctx.actorName,
      bindingIntent: ctx.retainedIntent as Record<string, unknown>,
      ...(environmentIntent ? { environmentIntent } : {}),
      ...(fields.sourceOnlyStart ? { sourceOnlyStart: true } : {}),
    },
  });
}

export async function egress(ctx: SubstrateExecContext) {
  let value: unknown;
  try {
    value = await ctx.call("GetActorEgressPolicy", { actor: ctx.ref, name: "default" });
  } catch (error) {
    if (!isNotFoundRPC(error)) throw error;
    value = await ctx.call("CreateActorEgressPolicy", {
      actor: ctx.ref,
      egressPolicy: {
        metadata: { atespace: ctx.atespace, name: "default" },
        rules: ctx.egressRules,
      },
    });
  }
  const policy = z.object({ metadata: nativeMetadata, rules: z.unknown() }).parse(value);
  const parsedRules = z.array(egressRuleSchema).safeParse(policy.rules);
  if (
    policy.metadata.atespace !== ctx.atespace ||
    policy.metadata.name !== "default" ||
    !parsedRules.success ||
    !sameCanonical(parsedRules.data, ctx.egressRules)
  )
    throw new Error("Native Connector egress differs from its pinned restricted policy");
}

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
      stopping: expression<boolean>`${runtimeAttempt.stopIntendedAt} IS NOT NULL`,
      deleting: expression<boolean>`${runtimeAttempt.deleteIntendedAt} IS NOT NULL`,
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

export async function profile(ctx: SubstrateExecContext) {
  const [rawSpace, rawTemplate] = await Promise.all([
    ctx.call("GetAtespace", { atespace: { name: ctx.atespace } }),
    ctx.call("GetActorTemplate", {
      actorTemplate: { atespace: ctx.atespace, name: ctx.templateName },
    }),
  ]);
  const space = z.object({ metadata: nativeMetadata }).parse(rawSpace);
  const template = z
    .object({
      metadata: nativeMetadata,
      snapshotConfig: z
        .object({
          preferredFidelity: z.enum(["SNAPSHOT_FIDELITY_ROOTFS", "SNAPSHOT_FIDELITY_MEMORY"]),
          goldenSnapshotConfig: z
            .object({
              mode: z.enum(["GOLDEN_SNAPSHOT_MODE_DISABLED", "GOLDEN_SNAPSHOT_MODE_ENABLED"]),
            })
            .loose(),
        })
        .loose(),
    })
    .loose()
    .parse(rawTemplate);
  if (
    space.metadata.name !== ctx.atespace ||
    space.metadata.uid !== ctx.config.atespaceUID ||
    template.metadata.atespace !== ctx.atespace ||
    template.metadata.name !== ctx.templateName ||
    template.metadata.uid !== ctx.config.templateUID ||
    template.metadata.version !== ctx.config.templateVersion ||
    substrateTemplateSHA256(template) !== ctx.config.templateSHA256
  )
    throw new Error("Native Atespace/template/profile binding changed");
  return template;
}

export const getActor = (ctx: SubstrateExecContext) =>
  absentBoundNativeResource(ctx.call, "GetActor", { actor: ctx.ref });

export function validateObservation(saved: Binding, value: unknown) {
  const actor = requireSubstrateActor(value, saved);
  const old = saved.observation ? nativeActor.parse(saved.observation) : null;
  if (old && BigInt(actor.metadata.version) < BigInt(old.metadata.version))
    throw new Error("Stale native resource version");
  const retained = retainedPauseProgress(saved);
  const current =
    retained !== undefined || actor.status.state === "ACTOR_STATE_SUSPENDING"
      ? requireRecordedPause(actor, saved)
      : undefined;
  if (
    retained &&
    current &&
    (retained.uuid !== current.uuid ||
      retained.generation !== current.generation ||
      retained.durableSnapshot.object.snapshotUri !== current.durableSnapshot.object.snapshotUri ||
      (retained.durableSnapshot.state === "SNAPSHOT_STORAGE_STATE_COMPLETED" &&
        current.durableSnapshot.state !== "SNAPSHOT_STORAGE_STATE_COMPLETED"))
  )
    throw new Error("Recorded native pause snapshot changed during continuation");
  return actor;
}

export async function remember(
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
      observation: actor,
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

export async function observe(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction,
  saved: Binding,
) {
  if (saved.createRejected)
    throw new Error("Native Create was rejected; an existing Actor is never adopted");
  await profile(ctx);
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
        isNull(runtimeAttempt.stopIntendedAt),
      ],
      true,
    );
  }
  return actor;
}

export async function currentGrant(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction,
  userID: string,
  newExecution = false,
  sourceOnly: boolean | "start" = false,
) {
  return sql.begin(async (tx) => {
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
      return substrateIsolatedGrantIn(
        tx,
        ctx.config.projectID,
        ctx.isolated,
        ctx.attemptID,
        userID,
      );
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
  });
}

export function resolveExecutionPrincipal(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  allowRetainedSource: boolean,
) {
  return sql.begin((tx) => {
    if (ctx.verificationID) return substrateVerificationPrincipalIn(tx, ctx.attemptID);
    if (ctx.isolated) return substrateIsolatedPrincipalIn(tx, ctx.attemptID);
    return substrateRuntimePrincipalIn(tx, ctx.attemptID, allowRetainedSource);
  });
}

export async function authorizeWithPrincipalFallback(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  allowRetainedSource: boolean,
  sourceOnlyUserID: string | null,
): Promise<{ principal: string; grantMode: boolean | "start" }> {
  try {
    const principal = await resolveExecutionPrincipal(ctx, sql, allowRetainedSource);
    await currentGrant(ctx, sql, principal);
    return { principal, grantMode: false };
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
      isNull(runtimeAttempt.stopIntendedAt),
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
  if (isRetiredBinding(saved)) throw new Error("Native Actor is stopping");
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
  const continuation = reentering
    ? requireRecordedPause(before, saved)
    : alreadySuspended
      ? retainedPauseProgress(saved)
      : undefined;
  if (!alreadySuspended && !reentering) await assertFreshPauseAllowed(ctx, sql);
  await updateAttemptIn(sql, ctx.attemptID, { state: "pausing", updatedAt: expression`now()` }, [
    isNull(runtimeAttempt.stopIntendedAt),
  ]);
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
        failure: expression`CASE WHEN ${runtimeAttempt.readyAt} IS NULL THEN ${runtimeAttempt.failure} ELSE NULL END`,
        updatedAt: expression`now()`,
      },
      [isNull(runtimeAttempt.stopIntendedAt)],
    );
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
    if (!isNotFoundRPC(error)) throw error;
  }
}

export async function stopIn(ctx: SubstrateExecContext, sql: Database["client"]) {
  let saved = await binding(ctx, sql);
  if (!saved.deleted) {
    if (ctx.workspaceID) await requireStoppedAgentInputsIn(sql, ctx.attemptID);
    await updateAttemptIn(sql, ctx.attemptID, {
      stopIntendedAt: expression`COALESCE(${runtimeAttempt.stopIntendedAt},now())`,
      state: "stopping",
      updatedAt: expression`now()`,
    });
    await ctx.shutdownCoding(ctx.attemptID);
    ctx.hub.suspend(ctx.attemptID);
    await updateAttemptIn(sql, ctx.attemptID, {
      deleteIntendedAt: expression`COALESCE(${runtimeAttempt.deleteIntendedAt},now())`,
    });
    ctx.hub.revoke(ctx.attemptID);
    saved = await binding(ctx, sql);
    if (ctx.workspaceID) await requireStoppedAgentInputsIn(sql, ctx.attemptID);
    await deleteNativeActorAndTemplate(ctx, sql, saved);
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
