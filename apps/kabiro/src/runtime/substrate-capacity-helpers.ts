import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  type NativeCapacityNode,
  nativeCapacityAdmittedNodeReady,
  nativeCapacityReservedPoolResources,
  type renderNativeCapacityPool,
  type requireNativeCapacityBase,
} from "#runtime-kubernetes/substrate-capacity";
import { CommandError } from "../command-error";
import type { SubstrateCapacityResources } from "./substrate-capacity-contract";

export type NativeCapacityBase = ReturnType<typeof requireNativeCapacityBase>;

export type CapacityIntent = {
  database: string;
  selector: Record<string, string>;
  baseUID: string;
  sandboxUID: string;
  node: NativeCapacityNode;
  pool: ReturnType<typeof renderNativeCapacityPool>;
};

export type CapacityFact = {
  nodeUID: string;
  intent: CapacityIntent;
  attemptedAt: string | null;
  rejected: boolean;
  pool: { uid: string } | null;
};

export type InstallationIntent = {
  database: string;
  selector: Record<string, string>;
  sandboxUID: string;
  base: { uid: string; name: string; namespace: string; workerImage: string };
  node: NativeCapacityNode;
};

export type InstallationPayload = {
  owner: string;
  intent: InstallationIntent;
};

export type WorkerCapacityPayload = {
  owner: string;
  nodeUid: string;
  intent: CapacityIntent;
  attemptedAt: string | null;
  rejected: boolean;
};

export type WorkerCapacityResult = {
  pool?: CapacityFact["pool"];
};

export const NODE_LIST_SCHEMA = z.object({
  items: z.array(z.object({ metadata: z.object({ uid: z.string() }).passthrough() }).passthrough()),
});

export function pushReadySlots(
  ready: SubstrateCapacityResources[],
  resources: SubstrateCapacityResources | null | undefined,
  replicas: number,
): void {
  if (!resources || replicas < 1) return;
  for (let slot = 0; slot < replicas; slot++) {
    ready.push(resources);
  }
}

export function indexListedPools(poolsInput: unknown): Map<string, unknown> {
  const listedPools = new Map<string, unknown>();
  if (
    !poolsInput ||
    typeof poolsInput !== "object" ||
    !Array.isArray((poolsInput as { items?: unknown[] }).items)
  ) {
    return listedPools;
  }
  const items = (
    poolsInput as { items: Array<{ metadata?: { namespace?: string; name?: string } }> }
  ).items;
  for (const item of items) {
    const ns = item?.metadata?.namespace;
    const name = item?.metadata?.name;
    if (ns && name) listedPools.set(`${ns}/${name}`, item);
  }
  return listedPools;
}

export function assertInstallationIdentityMatches(
  original: InstallationIntent,
  expected: {
    database: string;
    selector: Record<string, string>;
    sandboxUID: string;
    base: NativeCapacityBase;
    architecture: string;
  },
): void {
  const matches =
    original.database === expected.database &&
    isDeepStrictEqual(original.selector, expected.selector) &&
    original.sandboxUID === expected.sandboxUID &&
    original.base.uid === expected.base.metadata.uid &&
    original.base.name === expected.base.metadata.name &&
    original.base.namespace === expected.base.metadata.namespace &&
    original.base.workerImage === expected.base.spec.workerImage &&
    original.node.architecture === expected.architecture;
  if (!matches) {
    throw new Error("Native capacity profile or original installation identity changed");
  }
}

export function collectOriginalBaseReadySlots(
  ready: SubstrateCapacityResources[],
  original: InstallationIntent | undefined,
  base: NativeCapacityBase,
  baseReadyReplicas: number,
  nodesInput: unknown,
): void {
  if (original) {
    const readyOriginalNode =
      baseReadyReplicas >= 1 &&
      base.spec.template.nodeSelector["kubernetes.io/hostname"] === original.node.hostname &&
      nativeCapacityAdmittedNodeReady(nodesInput, original.node) &&
      isDeepStrictEqual(nativeCapacityReservedPoolResources(base), original.node.resources);
    if (readyOriginalNode) {
      pushReadySlots(ready, original.node.resources, baseReadyReplicas);
    }
    return;
  }
  if (baseReadyReplicas >= 1 && !base.spec.template.nodeSelector["kubernetes.io/hostname"]) {
    pushReadySlots(ready, nativeCapacityReservedPoolResources(base), baseReadyReplicas);
  }
}

export function assertSavedWorkerFactMatches(
  row: CapacityFact,
  expected: {
    database: string;
    selector: Record<string, string>;
    base: NativeCapacityBase;
    sandboxUID: string;
    architecture: string;
  },
): void {
  const matches =
    row.intent.database === expected.database &&
    isDeepStrictEqual(row.intent.selector, expected.selector) &&
    row.intent.baseUID === expected.base.metadata.uid &&
    row.intent.pool.spec.workerImage === expected.base.spec.workerImage &&
    row.intent.sandboxUID === expected.sandboxUID &&
    row.intent.node.architecture === expected.architecture;
  if (!matches) {
    throw new Error("Native worker capacity profile or original installation identity changed");
  }
  if (row.rejected) {
    throw new Error("Native capacity creation was rejected; foreign pools are never adopted");
  }
}

export function assertCandidateFactCompatible(row: CapacityFact, node: NativeCapacityNode): void {
  if (
    row.intent.node.name !== node.name ||
    row.intent.node.bootID !== node.bootID ||
    row.intent.node.hostname !== node.hostname
  ) {
    throw new Error("Original native capacity node identity or boot changed");
  }
  if (
    node.resources.cpuMilli < row.intent.node.resources.cpuMilli ||
    node.resources.memoryMiB < row.intent.node.resources.memoryMiB
  ) {
    throw new Error("Original native capacity budget no longer fits current node reservations");
  }
}

export function rethrowCapacityObservationError(cause: unknown): never {
  if (cause instanceof z.ZodError) {
    const firstPath = cause.issues[0]?.path.join(".");
    throw new CommandError(
      "unavailable",
      `Native worker capacity observation returned an unexpected cluster format${firstPath ? ` (${firstPath})` : ""}. No new runtime was started.`,
      { cause },
    );
  }
  throw cause;
}
