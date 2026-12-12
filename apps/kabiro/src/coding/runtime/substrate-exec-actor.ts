import { createHash, createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql as expression, inArray, isNotNull, isNull, or } from "drizzle-orm";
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
  SubstrateRPCError,
  substrateConnection,
} from "#runtime-kubernetes/substrate-control";
import type { CodingRuntimeShutdown } from "../../agents/agent/api";
import { workspaceAuthorityIn } from "../../platform/access/workspace";
import { assertUntrashedChangeTicketIn } from "../../platform/installation/maintenance";
import { admitComputeIn } from "../../platform/usage/compute";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "./hub";
import { trackNativeOperation } from "./native-lock";
import {
  substrateBootstrapContinuationBlocked,
  substrateBootstrapRetentionIn,
  substrateRetainedSourceIn,
  substrateTicketSourcePauseIn,
  substrateUnsettledBootstrapIn,
  substrateWorkspaceGrantIn,
  withRuntimeSingleflight,
} from "./substrate-grant";
import { substrateIsolatedGrantIn } from "./substrate-isolated-grant";
import { substrateResourceReservation, substrateResources } from "./substrate-resources";
import { substrateVerificationGrantIn } from "./substrate-verification-grant";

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

type RetainedIntent = SubstrateExecutionConfig & {
  actorSelector: Record<string, string>;
};

export type Binding = {
  intent: SubstrateExecutionConfig & { actorSelector: Record<string, string> };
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

export type LoadedBinding = Omit<Binding, "intent"> & {
  intent: RetainedIntent;
  stopping: boolean;
};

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

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}

export function substrateTemplateSHA256(value: unknown) {
  const {
    metadata: _metadata,
    status: _status,
    ...spec
  } = z.record(z.string(), z.unknown()).parse(value);
  return createHash("sha256")
    .update(JSON.stringify(canonical(spec)))
    .digest("hex");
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
  const ref = { atespace, name: actorName };
  const tokens = runtimeConnectorTokens(secret, attemptID, config.generation);
  const retainedIntent: RetainedIntent = {
    ...config,
    actorSelector: config.workerSelector ?? substrateActorSelector(secret, attemptID),
  };
  const endpoint = new URL(config.connectorURL);
  const egressRules = resolveActorEgressRules({
    connectorHost: endpoint.hostname,
    connectorPort: Number(endpoint.port || 443),
    egressHosts: config.egressHosts,
    openRegistryEgress: config.openRegistryEgress,
    isolated: Boolean(isolated || verificationID),
  });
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
    ref,
    tokens,
    retainedIntent,
    egressRules,
  };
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
    !isDeepStrictEqual(actor.workerSelector?.matchLabels, binding.intent.actorSelector) ||
    !binding.attemptedAt ||
    Date.parse(actor.metadata.createTime) < Date.parse(binding.attemptedAt) - 30_000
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

function currentGenerationSnapshots(actor: NativeActor, missingMessage: string) {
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

function requireROOTFSSnapshot(
  actor: NativeActor,
  binding: Pick<Binding, "intent" | "atespace" | "actorUID">,
  expected?: ExpectedSnapshot,
) {
  if (actor.metadata.uid !== binding.actorUID)
    throw new Error("ROOTFS snapshot belongs to another native Actor");
  const snapshot = nativeSnapshot.parse(
    currentGenerationSnapshots(actor, "Current ROOTFS snapshot generation is unconfirmed"),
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

export function requireResumeContinuity(actor: NativeActor, saved: Binding, operation: ActorRPC) {
  if (
    !["ACTOR_STATE_RESUMING", "ACTOR_STATE_RUNNING"].includes(actor.status.state) ||
    !actor.status.workerAssignment ||
    operation.action !== "resume" ||
    !operation.attempted ||
    operation.outcome ||
    operation.actorUID !== saved.actorUID ||
    operation.actorUID !== actor.metadata.uid ||
    operation.originKey !== actorRPCOrigin(saved.checkpoint) ||
    !isDeepStrictEqual(operation.originCheckpoint, saved.checkpoint) ||
    BigInt(actor.metadata.version) <= BigInt(operation.nativeVersion)
  )
    throw new Error("Native Resume continuation differs from its original dispatched allocation");
  if (saved.checkpoint === null) {
    if (actor.status.lastAssignedGeneration || actor.status.snapshots?.length)
      throw new Error("Initial native Resume acquired an unrecorded checkpoint");
  } else {
    requireROOTFSSnapshot(actor, saved, nativeSnapshot.parse(saved.checkpoint));
  }
}

const recordedPauseSnapshot = nativeSnapshot.extend({
  durableSnapshot: nativeSnapshot.shape.durableSnapshot.extend({
    state: z.enum(["SNAPSHOT_STORAGE_STATE_PENDING", "SNAPSHOT_STORAGE_STATE_COMPLETED"]),
  }),
});

export type RecordedPauseSnapshot = z.infer<typeof recordedPauseSnapshot>;

export function requireRecordedPause(actor: NativeActor, saved: Binding): RecordedPauseSnapshot {
  // Pinned Substrate resumes a SUSPENDING workflow using this same persisted
  // snapshot. PENDING permits that continuation, never a replacement Actor or Resume.
  const progress = recordedPauseSnapshot.safeParse(
    currentGenerationSnapshots(actor, "Recorded ROOTFS pause generation is unconfirmed"),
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

export function retainedPauseProgress(saved: Binding) {
  const observed = nativeActor.safeParse(saved.observation);
  const previous = saved.checkpoint ? nativeSnapshot.parse(saved.checkpoint) : null;
  if (
    !observed.success ||
    observed.data.status.lastAssignedGeneration !== (previous?.generation ?? 0) + 1
  )
    return undefined;
  return requireRecordedPause(observed.data, saved);
}

export function assertUnchangedPauseSnapshot(
  retained: RecordedPauseSnapshot,
  current: RecordedPauseSnapshot,
) {
  if (
    retained.uuid !== current.uuid ||
    retained.generation !== current.generation ||
    retained.durableSnapshot.object.snapshotUri !== current.durableSnapshot.object.snapshotUri ||
    (retained.durableSnapshot.state === "SNAPSHOT_STORAGE_STATE_COMPLETED" &&
      current.durableSnapshot.state !== "SNAPSHOT_STORAGE_STATE_COMPLETED")
  )
    throw new Error("Recorded native pause snapshot changed during continuation");
}

function requirePauseContinuity(actor: NativeActor, saved: Binding) {
  const retained = retainedPauseProgress(saved);
  const current =
    retained !== undefined || actor.status.state === "ACTOR_STATE_SUSPENDING"
      ? requireRecordedPause(actor, saved)
      : undefined;
  if (retained && current) assertUnchangedPauseSnapshot(retained, current);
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
  await db.insert(runtimeAttempt).values({
    id: ctx.attemptID,
    projectId: fields.projectId,
    ...(fields.workspaceId ? { workspaceId: fields.workspaceId } : {}),
    ...(fields.changeId !== undefined ? { changeId: fields.changeId } : {}),
    ...(fields.verificationId ? { verificationId: fields.verificationId } : {}),
    ...(fields.isolatedKind ? { isolatedKind: fields.isolatedKind } : {}),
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
      ...(fields.sourceOnlyStart ? { sourceOnlyStart: true } : {}),
    },
  });
}

export async function egress(ctx: SubstrateExecContext) {
  let value: unknown;
  try {
    value = await ctx.call("GetActorEgressPolicy", { actor: ctx.ref, name: "default" });
  } catch (error) {
    if (!(error instanceof SubstrateRPCError) || error.code !== "NotFound") throw error;
    value = await ctx.call("CreateActorEgressPolicy", {
      actor: ctx.ref,
      egressPolicy: {
        metadata: { atespace: ctx.atespace, name: "default" },
        rules: ctx.egressRules,
      },
    });
  }
  const policy = z.object({ metadata: nativeMetadata, rules: z.unknown() }).parse(value);
  if (
    policy.metadata.atespace !== ctx.atespace ||
    policy.metadata.name !== "default" ||
    !isDeepStrictEqual(policy.rules, ctx.egressRules)
  )
    throw new Error("Native Connector egress differs from its pinned restricted policy");
}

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
  if (!row?.atespace || !row.actorName || !isDeepStrictEqual(row.intent, ctx.retainedIntent))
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

export async function getActor(ctx: SubstrateExecContext) {
  try {
    return await ctx.call("GetActor", { actor: ctx.ref });
  } catch (error) {
    if (error instanceof SubstrateRPCError && error.code === "NotFound") return null;
    throw error;
  }
}

export async function validateObservation(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction,
  saved: Binding,
  value: unknown,
) {
  const actor = requireSubstrateActor(value, saved);
  const old = saved.observation ? nativeActor.parse(saved.observation) : null;
  if (old && BigInt(actor.metadata.version) < BigInt(old.metadata.version))
    throw new Error("Stale native resource version");
  // Validate before replacing the retained observation. A rejected native
  // substitution must not become the next read's trusted progress.
  requirePauseContinuity(actor, saved);
  if (["ACTOR_STATE_RESUMING", "ACTOR_STATE_RUNNING"].includes(actor.status.state)) {
    const resumed = await actorRPCIn(
      sql,
      ctx.attemptID,
      "resume",
      actorRPCOrigin(saved.checkpoint),
    );
    if (resumed?.attempted && !resumed.outcome) requireResumeContinuity(actor, saved, resumed);
  }
  return actor;
}

export async function remember(
  ctx: SubstrateExecContext,
  sql: Database["client"] | DatabaseTransaction,
  saved: Binding,
  value: unknown,
) {
  const actor = await validateObservation(ctx, sql, saved, value);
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
  if (actor.status.state === "ACTOR_STATE_RUNNING") {
    const resumed = await actorRPCIn(
      sql,
      ctx.attemptID,
      "resume",
      actorRPCOrigin(saved.checkpoint),
    );
    if (resumed?.attempted && !resumed.outcome)
      await observeActorRPCIn(sql, ctx.attemptID, resumed, actor);
  }
  if (
    (ctx.verificationID || ctx.workspaceID) &&
    ["ACTOR_STATE_RESUMING", "ACTOR_STATE_RUNNING"].includes(actor.status.state)
  ) {
    await drizzleTransaction(sql)
      .update(runtimeAttempt)
      .set({
        meta: expression`${runtimeAttempt.meta} - 'computeWaitReason'`,
        updatedAt: expression`now()`,
      })
      .where(
        and(
          eq(runtimeAttempt.id, ctx.attemptID),
          expression`${runtimeAttempt.meta}->>'computeWaitReason' = 'compute-capacity'`,
          inArray(runtimeAttempt.state, ["starting", "ready"]),
          isNull(runtimeAttempt.stopIntendedAt),
        ),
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

export async function retainedBootstrap(ctx: SubstrateExecContext, sql: Database["client"]) {
  if (ctx.config.deployment !== "fresh-workspaces" || !ctx.workspaceID) return false;
  return Boolean(await substrateBootstrapRetentionIn(sql, ctx.workspaceID, ctx.attemptID));
}

export async function retainedTicketPause(ctx: SubstrateExecContext, sql: Database["client"]) {
  return ctx.workspaceID
    ? sql.begin((transaction) => substrateTicketSourcePauseIn(transaction, ctx.attemptID))
    : null;
}

export async function requireSettledBootstrap(
  ctx: SubstrateExecContext,
  sql: Database["client"],
  saved: Binding,
  generation = 0,
) {
  if (
    (saved.checkpoint || generation > 0) &&
    ((await retainedBootstrap(ctx, sql)) ||
      (ctx.config.deployment === "fresh-workspaces" &&
        ctx.workspaceID &&
        (await substrateUnsettledBootstrapIn(sql, ctx.workspaceID, ctx.attemptID))))
  )
    throw new CommandError("conflict", substrateBootstrapContinuationBlocked);
}

type ActorRPCSQL = Database["client"] | DatabaseTransaction;
export type ActorRPC = {
  action: "resume" | "suspend";
  originKey: string;
  originCheckpoint: unknown;
  actorUID: string;
  nativeVersion: string;
  attempted: boolean;
  outcome: unknown;
};

type StoredActorRPC = {
  action: ActorRPC["action"];
  originKey: string;
  originCheckpoint: unknown;
  actorUid: string;
  nativeVersion: string;
  state: "intended" | "attempted" | "completed";
  intendedAt: string;
  attemptedAt: string | null;
  outcome: unknown;
  completedAt: string | null;
  updatedAt: string;
};
type ActorRPCMap = Record<string, StoredActorRPC>;

const actorRPCKey = (action: ActorRPC["action"], originKey: string) => `${action}:${originKey}`;
const toActorRPC = (entry: StoredActorRPC): ActorRPC => ({
  action: entry.action,
  originKey: entry.originKey,
  originCheckpoint: entry.originCheckpoint ?? null,
  actorUID: entry.actorUid,
  nativeVersion: entry.nativeVersion,
  attempted: entry.attemptedAt !== null,
  outcome: entry.outcome ?? null,
});

async function mutateActorRPCsIn<T>(
  sql: ActorRPCSQL,
  attemptID: string,
  mutate: (actorRpcs: ActorRPCMap, found: boolean) => { next?: ActorRPCMap; result: T },
): Promise<T> {
  const run = async (tx: ActorRPCSQL) => {
    const db = drizzleTransaction(tx);
    const [row] = await db
      .select({
        actorRpcs: expression<ActorRPCMap | null>`NULLIF(${runtimeAttempt.meta}->'actorRpcs', 'null'::jsonb)`,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, attemptID))
      .for("no key update");
    const current = row?.actorRpcs && typeof row.actorRpcs === "object" ? row.actorRpcs : {};
    const outcome = mutate(current, Boolean(row));
    if (outcome.next !== undefined && row)
      await db
        .update(runtimeAttempt)
        .set({
          meta: expression`jsonb_set(${runtimeAttempt.meta}, '{actorRpcs}', ${JSON.stringify(outcome.next)}::jsonb, true)`,
          updatedAt: expression`now()`,
        })
        .where(eq(runtimeAttempt.id, attemptID));
    return outcome.result;
  };
  return "options" in sql ? sql.begin((tx) => run(tx)) : run(sql);
}

export function actorRPCOrigin(checkpoint: unknown) {
  return checkpoint === null ? "initial" : z.object({ uuid: z.uuid() }).parse(checkpoint).uuid;
}

export async function actorRPCIn(
  sql: ActorRPCSQL,
  attemptID: string,
  action: ActorRPC["action"],
  originKey: string,
): Promise<ActorRPC | null> {
  const key = actorRPCKey(action, originKey);
  const [row] = await drizzleTransaction(sql)
    .select({
      entry: expression<StoredActorRPC | null>`NULLIF(${runtimeAttempt.meta}->'actorRpcs'->${key}, 'null'::jsonb)`,
    })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.id, attemptID));
  return row?.entry ? toActorRPC(row.entry) : null;
}

// These are dispatch/outcome facts under the existing runtime lock. Substrate
// still owns every Actor transition; no scheduler or second state machine.
export async function intendActorRPCIn(
  sql: ActorRPCSQL,
  attemptID: string,
  action: ActorRPC["action"],
  checkpoint: unknown,
  actor: NativeActor,
) {
  const originKey = actorRPCOrigin(checkpoint);
  const key = actorRPCKey(action, originKey);
  const row = await mutateActorRPCsIn(sql, attemptID, (actorRpcs, found) => {
    if (!found) throw new Error("Native lifecycle intent differs from the original Actor");
    const existing = actorRpcs[key];
    if (existing) return { result: toActorRPC(existing) };
    const nowIso = new Date().toISOString();
    const created: StoredActorRPC = {
      action,
      originKey,
      originCheckpoint: checkpoint ?? null,
      actorUid: actor.metadata.uid,
      nativeVersion: actor.metadata.version,
      state: "intended",
      intendedAt: nowIso,
      attemptedAt: null,
      outcome: null,
      completedAt: null,
      updatedAt: nowIso,
    };
    const next: ActorRPCMap = Object.fromEntries(
      Object.entries(actorRpcs).filter(
        ([, entry]) =>
          !(entry.action === action && entry.originKey !== originKey && entry.outcome != null),
      ),
    );
    next[key] = created;
    return { next, result: toActorRPC(created) };
  });
  if (row.actorUID !== actor.metadata.uid)
    throw new Error("Native lifecycle intent differs from the original Actor");
  return row;
}

export async function dispatchActorRPCIn(sql: ActorRPCSQL, attemptID: string, operation: ActorRPC) {
  const key = actorRPCKey(operation.action, operation.originKey);
  const dispatched = await mutateActorRPCsIn(sql, attemptID, (actorRpcs, found) => {
    const existing = found ? actorRpcs[key] : undefined;
    if (!existing || existing.actorUid !== operation.actorUID || existing.attemptedAt !== null)
      return { result: false };
    const nowIso = new Date().toISOString();
    return {
      next: {
        ...actorRpcs,
        [key]: { ...existing, state: "attempted", attemptedAt: nowIso, updatedAt: nowIso },
      },
      result: true,
    };
  });
  if (!dispatched)
    throw new CommandError(
      "unavailable",
      `Recorded native ${operation.action} remains unconfirmed; its RPC was not repeated`,
    );
}

export async function observeActorRPCIn(
  sql: ActorRPCSQL,
  attemptID: string,
  operation: ActorRPC,
  actor: NativeActor,
  checkpoint?: unknown,
) {
  const key = actorRPCKey(operation.action, operation.originKey);
  const outcome = {
    actorUID: actor.metadata.uid,
    version: actor.metadata.version,
    state: actor.status.state,
    ...(checkpoint ? { checkpoint } : {}),
  };
  await mutateActorRPCsIn(sql, attemptID, (actorRpcs, found) => {
    const existing = found ? actorRpcs[key] : undefined;
    if (
      !existing ||
      existing.actorUid !== operation.actorUID ||
      existing.attemptedAt === null ||
      existing.outcome !== null
    )
      return { result: undefined };
    const nowIso = new Date().toISOString();
    return {
      next: {
        ...actorRpcs,
        [key]: { ...existing, state: "completed", outcome, completedAt: nowIso, updatedAt: nowIso },
      },
      result: undefined,
    };
  });
}
