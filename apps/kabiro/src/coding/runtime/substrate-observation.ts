import { z } from "zod";
import type { RuntimeActorObservation } from "#db/schema";
import {
  type NativeActor,
  nativeActor,
  nativeSnapshot,
} from "#runtime-kubernetes/substrate-control";

const recordedPauseSnapshot = nativeSnapshot.extend({
  durableSnapshot: nativeSnapshot.shape.durableSnapshot.extend({
    state: z.enum(["SNAPSHOT_STORAGE_STATE_PENDING", "SNAPSHOT_STORAGE_STATE_COMPLETED"]),
  }),
});

export function requireSubstrateActor(
  value: unknown,
  binding: { atespace: string; actorName: string; actorUID: string | null },
): NativeActor {
  const actor = nativeActor.parse(value);
  if (
    actor.metadata.atespace !== binding.atespace ||
    actor.metadata.name !== binding.actorName ||
    (binding.actorUID !== null && actor.metadata.uid !== binding.actorUID)
  )
    throw new Error("Native Actor differs from its binding");
  return actor;
}

const currentGenerationSnapshot = (actor: NativeActor) =>
  actor.status.lastAssignedGeneration === undefined
    ? undefined
    : (actor.status.snapshots ?? []).find(
        (s) =>
          typeof s === "object" &&
          s !== null &&
          (s as { generation?: unknown }).generation === actor.status.lastAssignedGeneration,
      );

export function extractPauseSnapshot(
  actor: NativeActor,
): NonNullable<RuntimeActorObservation["pauseSnapshot"]> | null {
  const parsed = recordedPauseSnapshot.safeParse(currentGenerationSnapshot(actor));
  if (!parsed.success) return null;
  const { uuid, generation, durableSnapshot } = parsed.data;
  return {
    uuid,
    generation,
    state: durableSnapshot.state,
    snapshotUri: durableSnapshot.object.snapshotUri,
  };
}

export function toRuntimeActorObservation(actor: NativeActor): RuntimeActorObservation {
  const pauseSnapshot = extractPauseSnapshot(actor);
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

export function requireDurableROOTFS(
  actor: NativeActor,
  binding: { actorUID: string | null; intent: { templateUID: string } },
  options?: { allowPendingDurable?: boolean },
) {
  if (
    actor.status.state !== "ACTOR_STATE_SUSPENDED" ||
    (binding.actorUID !== null && actor.metadata.uid !== binding.actorUID)
  )
    throw new Error("Original native Actor is not suspended");
  const raw = currentGenerationSnapshot(actor);
  if (!raw) throw new Error("Current ROOTFS snapshot generation is unconfirmed");
  const snapshot = (options?.allowPendingDurable ? recordedPauseSnapshot : nativeSnapshot).parse(
    raw,
  );
  return { actorUID: actor.metadata.uid, templateUID: binding.intent.templateUID, ...snapshot };
}
