import { z } from "zod";
import type { RuntimeActorObservation } from "#db/schema";
import {
  type NativeActor,
  nativeActor,
  type nativeRuntime,
  nativeSnapshot,
} from "#runtime-kubernetes/substrate-control";
import { CommandError } from "../../shared/command-error";
import { canonicalSubstrateJSON } from "./substrate-template";

type ObservationBindingIntent = {
  templateName?: string | undefined;
  templateUID: string;
  runtime: z.infer<typeof nativeRuntime>;
  actorSelector: Record<string, string>;
  sourceTag?: { atespace: string; name: string } | undefined;
};

type ObservationBinding = {
  intent: ObservationBindingIntent;
  atespace: string;
  actorName: string;
  actorUID: string | null;
  attemptedAt: string | null;
  checkpoint: unknown;
  observation: RuntimeActorObservation | null;
};

export const runtimeActorObservationSchema = z.object({
  state: z.string(),
  version: z.string(),
  hasWorkerAssignment: z.boolean(),
  crashMessage: z.string().nullable().optional(),
  lastAssignedGeneration: z.number().int().nonnegative().optional(),
  pauseSnapshot: z
    .object({
      uuid: z.uuid(),
      generation: z.number().int().positive(),
      state: z.enum(["SNAPSHOT_STORAGE_STATE_PENDING", "SNAPSHOT_STORAGE_STATE_COMPLETED"]),
      snapshotUri: z.string().min(1),
    })
    .nullable()
    .optional(),
});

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

export function matchesSourceTag(
  actual: unknown,
  expected: { atespace: string; name: string } | undefined,
): boolean {
  if (expected === undefined) return actual === undefined;
  if (!actual || typeof actual !== "object") return false;
  const tag = actual as Record<string, unknown>;
  return (
    tag["atespace"] === expected.atespace &&
    tag["name"] === expected.name &&
    Object.keys(tag).every((key) => key === "atespace" || key === "name")
  );
}

export function requireSubstrateActor(
  value: unknown,
  binding: Pick<
    ObservationBinding,
    "atespace" | "actorName" | "actorUID" | "attemptedAt" | "intent"
  >,
): NativeActor {
  const actor = nativeActor.parse(value);
  if (
    actor.metadata.atespace !== binding.atespace ||
    actor.metadata.name !== binding.actorName ||
    (binding.actorUID !== null && actor.metadata.uid !== binding.actorUID) ||
    actor.actorTemplate.atespace !== binding.atespace ||
    actor.actorTemplate.name !== (binding.intent.templateName ?? "runtime") ||
    !matchesSourceTag(actor.sourceTag, binding.intent.sourceTag) ||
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
  binding: Pick<ObservationBinding, "intent" | "atespace">,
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
  snapshotUri?: string;
  durableSnapshot?: { object: { snapshotUri: string } };
};

export const recordedPauseSnapshot = nativeSnapshot.extend({
  durableSnapshot: nativeSnapshot.shape.durableSnapshot.extend({
    state: z.enum(["SNAPSHOT_STORAGE_STATE_PENDING", "SNAPSHOT_STORAGE_STATE_COMPLETED"]),
  }),
});

type RecordedPauseSnapshot = z.infer<typeof recordedPauseSnapshot>;

export function requireDurableROOTFS(
  actor: NativeActor,
  binding: Pick<ObservationBinding, "intent" | "atespace" | "actorUID">,
  expected?: ExpectedSnapshot,
  options?: { allowPendingDurable?: boolean },
) {
  if (actor.metadata.uid !== binding.actorUID || actor.status.state !== "ACTOR_STATE_SUSPENDED")
    throw new Error("Original native Actor is not suspended");
  return requireROOTFSSnapshot(actor, binding, expected, options);
}

export function requireROOTFSSnapshot(
  actor: NativeActor,
  binding: Pick<ObservationBinding, "intent" | "atespace" | "actorUID">,
  expected?: ExpectedSnapshot,
  options?: { allowPendingDurable?: boolean },
) {
  if (actor.metadata.uid !== binding.actorUID)
    throw new Error("ROOTFS snapshot belongs to another native Actor");
  const snapshot = (options?.allowPendingDurable ? recordedPauseSnapshot : nativeSnapshot).parse(
    currentGenerationSnapshot(actor, "Current ROOTFS snapshot generation is unconfirmed"),
  );
  const expectedUri = expected?.snapshotUri ?? expected?.durableSnapshot?.object.snapshotUri;
  if (
    !snapshotMatchesBinding(snapshot, actor, binding) ||
    (expected &&
      (expected.uuid !== snapshot.uuid ||
        expected.generation !== snapshot.generation ||
        (expected.fidelity !== undefined && expected.fidelity !== snapshot.fidelity) ||
        (expectedUri !== undefined && expectedUri !== snapshot.durableSnapshot.object.snapshotUri)))
  )
    throw new Error(
      "Durable ROOTFS snapshot identity differs from the original Actor/template/runtime/generation",
    );
  return { actorUID: actor.metadata.uid, templateUID: binding.intent.templateUID, ...snapshot };
}

function extractPauseSnapshot(
  actor: NativeActor,
  saved: ObservationBinding,
): NonNullable<RuntimeActorObservation["pauseSnapshot"]> | null {
  const previous = saved.checkpoint ? recordedPauseSnapshot.parse(saved.checkpoint) : null;
  const expectedGeneration = (previous?.generation ?? 0) + 1;
  if (actor.status.lastAssignedGeneration !== expectedGeneration) return null;
  const matching = (actor.status.snapshots ?? []).filter(
    (s) =>
      z.object({ generation: z.number() }).safeParse(s).data?.generation === expectedGeneration,
  );
  if (matching.length !== 1) return null;
  const parsed = recordedPauseSnapshot.safeParse(matching[0]);
  if (!parsed.success || !snapshotMatchesBinding(parsed.data, actor, saved)) return null;
  return {
    uuid: parsed.data.uuid,
    generation: parsed.data.generation,
    state: parsed.data.durableSnapshot.state,
    snapshotUri: parsed.data.durableSnapshot.object.snapshotUri,
  };
}

export function toRuntimeActorObservation(
  actor: NativeActor,
  saved: ObservationBinding,
): RuntimeActorObservation {
  const pauseSnapshot = extractPauseSnapshot(actor, saved);
  return {
    state: actor.status.state,
    version: actor.metadata.version,
    hasWorkerAssignment: Boolean(actor.status.workerAssignment),
    ...(actor.status.crash?.message !== undefined
      ? { crashMessage: actor.status.crash.message }
      : {}),
    ...(actor.status.lastAssignedGeneration !== undefined
      ? { lastAssignedGeneration: actor.status.lastAssignedGeneration }
      : {}),
    ...(pauseSnapshot !== null ? { pauseSnapshot } : {}),
  };
}

export function requireRecordedPause(
  actor: NativeActor,
  saved: ObservationBinding,
): RecordedPauseSnapshot {
  const progress = recordedPauseSnapshot.safeParse(
    currentGenerationSnapshot(actor, "Recorded ROOTFS pause generation is unconfirmed"),
  );
  if (!progress.success)
    throw new CommandError(
      "unavailable",
      "Recorded native pause identity is unconfirmed; no operation was repeated",
    );
  const snapshot = progress.data;
  const previous = saved.checkpoint ? recordedPauseSnapshot.parse(saved.checkpoint) : null;
  if (
    !snapshotMatchesBinding(snapshot, actor, saved) ||
    snapshot.generation !== (previous?.generation ?? 0) + 1
  )
    throw new Error("Recorded ROOTFS pause identity/generation differs from its original binding");
  return snapshot;
}

export function retainedPauseProgress(saved: ObservationBinding) {
  const observed = runtimeActorObservationSchema.safeParse(saved.observation);
  const previous = saved.checkpoint ? recordedPauseSnapshot.parse(saved.checkpoint) : null;
  if (!observed.success || observed.data.lastAssignedGeneration !== (previous?.generation ?? 0) + 1)
    return undefined;
  if (!observed.data.pauseSnapshot)
    throw new CommandError(
      "unavailable",
      "Recorded native pause identity is unconfirmed; no operation was repeated",
    );
  if (observed.data.pauseSnapshot.generation !== (previous?.generation ?? 0) + 1)
    throw new Error("Recorded ROOTFS pause identity/generation differs from its original binding");
  return observed.data.pauseSnapshot;
}

export function validateObservation(saved: ObservationBinding, value: unknown) {
  const actor = requireSubstrateActor(value, saved);
  const old = saved.observation ? runtimeActorObservationSchema.parse(saved.observation) : null;
  if (old && BigInt(actor.metadata.version) < BigInt(old.version))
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
      retained.snapshotUri !== current.durableSnapshot.object.snapshotUri ||
      (retained.state === "SNAPSHOT_STORAGE_STATE_COMPLETED" &&
        current.durableSnapshot.state !== "SNAPSHOT_STORAGE_STATE_COMPLETED"))
  )
    throw new Error("Recorded native pause snapshot changed during continuation");
  return actor;
}
