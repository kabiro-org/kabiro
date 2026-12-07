import { isIP } from "node:net";
import { z } from "zod";
import { runCommand } from "./command";
import { kubernetesCommand } from "./config";
import {
  createDeveloperIDEKubernetesClient,
  type DeveloperIDEKubernetesClient,
} from "./developer-ide-kubernetes";
import { type DeveloperIDEResources, renderDeveloperIDEResources } from "./developer-ide-manifest";
import { inClusterKubernetesRequest, isInClusterKubernetes } from "./kubernetes-api";
import { createOwnedServiceForwards, type OwnedServiceForward } from "./owned-service-forward";
import { startServiceForward } from "./service-forward";

const metadata = z.object({
  uid: z.string().min(1),
  labels: z.record(z.string(), z.string()).default({}),
});
const podSchema = z.object({
  metadata,
  spec: z.object({ containers: z.array(z.record(z.string(), z.unknown())) }).passthrough(),
  status: z
    .object({
      phase: z.string(),
      podIP: z.string().optional(),
      conditions: z.array(z.object({ type: z.string(), status: z.string() })).default([]),
    })
    .optional(),
});
export interface DeveloperIDEObservation {
  readonly namespaceUID: string;
  readonly podUID: string;
  readonly podIP?: string;
  readonly ready: boolean;
  readonly failed: boolean;
}
export interface DeveloperIDEClient {
  prepare(input: DeveloperIDEResources): Promise<DeveloperIDEObservation>;
  observe(input: DeveloperIDEResources): Promise<DeveloperIDEObservation | null>;
  endpoint(input: DeveloperIDEResources): Promise<string>;
  invalidateEndpoint?(userID: string, epoch: number): void;
  stop(input: DeveloperIDEResources): Promise<void>;
  close(): void;
}

const DEFAULT_ENDPOINT_CACHE_TTL_MS = 15_000;
const DEFAULT_ENDPOINT_CACHE_MAX_ENTRIES = 512;

interface EndpointCacheHandle {
  invalidate(userID: string, epoch: number): void;
}

const activeEndpointCaches = new Set<WeakRef<EndpointCacheHandle>>();

export function invalidateDeveloperIDEEndpoint(userID: string, epoch: number) {
  for (const ref of activeEndpointCaches) {
    const handle = ref.deref();
    if (!handle) {
      activeEndpointCaches.delete(ref);
      continue;
    }
    handle.invalidate(userID, epoch);
  }
}

function intendedFields(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected))
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => intendedFields(actual[index], item))
    );
  if (typeof expected === "object" && expected !== null) {
    if (typeof actual !== "object" || actual === null) return false;
    return Object.entries(expected).every(([key, value]) =>
      key in actual ? intendedFields(Reflect.get(actual, key), value) : value === false,
    );
  }
  return actual === expected;
}
export class DeveloperIDEIntentConflict extends Error {}

function namespaceOwner(
  input: DeveloperIDEResources,
  namespace: { uid: string; labels: Record<string, string> },
) {
  if (
    namespace.labels["app.kubernetes.io/managed-by"] !== "kabiro" ||
    namespace.labels["kabiro.dev/runtime-owner"] !== input.identity.userID ||
    (input.namespaceUID && input.namespaceUID !== namespace.uid)
  )
    throw new DeveloperIDEIntentConflict("Developer IDE namespace ownership differs from intent");
}
export function validateDeveloperIDEObservation(
  input: DeveloperIDEResources,
  namespace: { uid: string; labels: Record<string, string> },
  raw: unknown,
): DeveloperIDEObservation {
  namespaceOwner(input, namespace);
  const pod = podSchema.parse(raw);
  const intended = renderDeveloperIDEResources(input).find((item) => item.kind === "Pod");
  if (
    !intended ||
    !intendedFields(pod.metadata.labels, intended.metadata.labels) ||
    !intendedFields(pod.spec, intended.spec) ||
    (input.podUID && pod.metadata.uid !== input.podUID) ||
    (Array.isArray(pod.spec["initContainers"]) && pod.spec["initContainers"].length !== 0) ||
    pod.spec.containers.some((container) =>
      ["command", "args", "env", "envFrom"].some(
        (key) =>
          container[key] !== undefined &&
          (!Array.isArray(container[key]) || container[key].length !== 0),
      ),
    )
  )
    throw new DeveloperIDEIntentConflict("Developer IDE Pod differs from persisted intent");
  return {
    namespaceUID: namespace.uid,
    podUID: pod.metadata.uid,
    ...(pod.status?.podIP && isIP(pod.status.podIP) ? { podIP: pod.status.podIP } : {}),
    ready:
      pod.status?.conditions.some((item) => item.type === "Ready" && item.status === "True") ??
      false,
    failed: pod.status?.phase === "Failed" || pod.status?.phase === "Succeeded",
  };
}

function readInClusterBody(res: { status: number; body: string }): string | null {
  if (res.status === 404) return null;
  if (res.status < 200 || res.status >= 300)
    throw new Error("Developer IDE infrastructure command failed");
  return res.body;
}

async function runInClusterCommand(
  args: string[],
  input?: unknown,
): Promise<{ handled: true; body: string | null } | { handled: false }> {
  if (args[0] === "get" && args[1] === "pod" && args[2] && args[3] === "-n" && args[4]) {
    const res = await inClusterKubernetesRequest(
      "GET",
      `/api/v1/namespaces/${encodeURIComponent(args[4])}/pods/${encodeURIComponent(args[2])}`,
    );
    return { handled: true, body: readInClusterBody(res) };
  }
  if (args[0] === "delete" && args[1] === "--raw" && args[2]) {
    const res = await inClusterKubernetesRequest("DELETE", args[2], input);
    return { handled: true, body: readInClusterBody(res) };
  }
  return { handled: false };
}

async function command(args: string[], input?: unknown) {
  if (isInClusterKubernetes()) {
    const result = await runInClusterCommand(args, input);
    if (result.handled) return result.body;
  }
  const {
    stdout: output,
    stderr: error,
    exitCode: status,
  } = await runCommand(
    kubernetesCommand(["--request-timeout=10s", ...args]),
    input === undefined ? undefined : JSON.stringify(input),
  );
  if (status !== 0) {
    if (error.includes("NotFound") || error.includes("not found")) return null;
    throw new Error("Developer IDE infrastructure command failed");
  }
  return output;
}

function buildEndpointFingerprint(input: DeveloperIDEResources): string {
  return JSON.stringify([
    input.identity.userID,
    input.identity.resourceID,
    input.identity.serviceID,
    input.identity.epoch,
    input.identity.namespace,
    input.identity.podName,
    input.namespaceUID,
    input.podUID,
    input.image,
  ]);
}

function evictEndpointCacheEntries(
  endpointCache: Map<string, { origin: string; fingerprint: string; expiresAt: number }>,
  currentTime: number,
  maxEntries: number,
): void {
  for (const [existingKey, entry] of endpointCache) {
    if (entry.expiresAt <= currentTime) endpointCache.delete(existingKey);
  }
  while (endpointCache.size >= maxEntries) {
    const oldest = endpointCache.keys().next().value;
    if (oldest === undefined) break;
    endpointCache.delete(oldest);
  }
}

function formatPodOrigin(podIP: string): string {
  return `http://${isIP(podIP) === 6 ? `[${podIP}]` : podIP}:4400`;
}

export interface DeveloperIDEClientOptions {
  inCluster?: () => boolean;
  now?: () => number;
  endpointCacheTTLMS?: number;
  endpointCacheMaxEntries?: number;
}

export function createDeveloperIDEClient(
  kubernetes: DeveloperIDEKubernetesClient = createDeveloperIDEKubernetesClient(),
  execute: typeof command = command,
  forward: (namespace: string, podName: string) => OwnedServiceForward = startServiceForward,
  options?: DeveloperIDEClientOptions,
): DeveloperIDEClient {
  const inCluster = options?.inCluster ?? isInClusterKubernetes;
  const now = options?.now ?? Date.now;
  const endpointCacheTTLMS = options?.endpointCacheTTLMS ?? DEFAULT_ENDPOINT_CACHE_TTL_MS;
  const endpointCacheMaxEntries =
    options?.endpointCacheMaxEntries ?? DEFAULT_ENDPOINT_CACHE_MAX_ENTRIES;
  const forwards = createOwnedServiceForwards<DeveloperIDEResources>("Developer IDE");
  const endpointCache = new Map<
    string,
    { origin: string; fingerprint: string; expiresAt: number }
  >();
  const inFlightEndpoints = new Map<string, { fingerprint: string; promise: Promise<string> }>();
  let cacheVersion = 0;

  const endpointCacheKey = (userID: string, epoch: number) => `${userID}:${epoch}`;

  function invalidateEndpoint(userID: string, epoch: number) {
    const cacheKey = endpointCacheKey(userID, epoch);
    endpointCache.delete(cacheKey);
    inFlightEndpoints.delete(cacheKey);
    cacheVersion++;
  }

  const cacheHandle: EndpointCacheHandle = { invalidate: invalidateEndpoint };
  const cacheHandleRef = new WeakRef(cacheHandle);
  activeEndpointCaches.add(cacheHandleRef);

  function setCachedEndpoint(cacheKey: string, fingerprint: string, origin: string) {
    if (endpointCacheTTLMS <= 0 || endpointCacheMaxEntries <= 0) return;
    const currentTime = now();
    if (endpointCache.has(cacheKey)) {
      endpointCache.delete(cacheKey);
    } else if (endpointCache.size >= endpointCacheMaxEntries) {
      evictEndpointCacheEntries(endpointCache, currentTime, endpointCacheMaxEntries);
    }
    endpointCache.set(cacheKey, {
      origin,
      fingerprint,
      expiresAt: currentTime + endpointCacheTTLMS,
    });
  }

  function readCachedEndpoint(cacheKey: string, fingerprint: string): string | null {
    const cached = endpointCache.get(cacheKey);
    if (!cached) return null;
    if (cached.fingerprint === fingerprint && cached.expiresAt > now()) return cached.origin;
    if (cached.expiresAt <= now()) endpointCache.delete(cacheKey);
    return null;
  }

  async function resolveObservedEndpoint(
    input: DeveloperIDEResources,
    key: string,
    cacheKey: string,
    version: number,
  ): Promise<string> {
    const observed = await observe(input);
    if (!observed?.ready) throw new Error("Developer IDE is not ready");
    if (observed.podIP) {
      const origin = formatPodOrigin(observed.podIP);
      if (cacheVersion === version) setCachedEndpoint(cacheKey, key, origin);
      return origin;
    }
    return openForward(key, input);
  }

  async function resolveInClusterEndpoint(
    input: DeveloperIDEResources,
    key: string,
  ): Promise<string> {
    const cacheKey = endpointCacheKey(input.identity.userID, input.identity.epoch);
    const cachedOrigin = readCachedEndpoint(cacheKey, key);
    if (cachedOrigin) return cachedOrigin;
    const existing = inFlightEndpoints.get(cacheKey);
    if (existing && existing.fingerprint === key) return existing.promise;
    const version = cacheVersion;
    if (existing) return resolveObservedEndpoint(input, key, cacheKey, version);
    const entry = {
      fingerprint: key,
      promise: resolveObservedEndpoint(input, key, cacheKey, version),
    };
    void entry.promise.catch(() => {});
    inFlightEndpoints.set(cacheKey, entry);
    try {
      return await entry.promise;
    } finally {
      if (inFlightEndpoints.get(cacheKey) === entry) inFlightEndpoints.delete(cacheKey);
    }
  }

  async function observe(input: DeveloperIDEResources) {
    const [namespace, raw] = await Promise.all([
      kubernetes.getNamespace(input.identity.namespace),
      execute(["get", "pod", input.identity.podName, "-n", input.identity.namespace, "-o", "json"]),
    ]);
    if (namespace) namespaceOwner(input, namespace);
    if (!raw || !namespace) return null;
    return validateDeveloperIDEObservation(input, namespace, JSON.parse(raw));
  }
  function disconnect(input: DeveloperIDEResources) {
    forwards.disconnect(
      (owner) =>
        owner.identity.serviceID === input.identity.serviceID &&
        owner.identity.namespace === input.identity.namespace,
    );
  }
  async function openForward(key: string, input: DeveloperIDEResources) {
    let openingInput = input;
    const connection = await forwards.open(
      key,
      input,
      async () => {
        const observed = await observe(openingInput);
        if (!observed?.ready) throw new Error("Developer IDE is not ready");
        openingInput = {
          ...input,
          namespaceUID: observed.namespaceUID,
          podUID: observed.podUID,
        };
      },
      () => forward(input.identity.namespace, input.identity.podName),
    );
    return connection.origin;
  }
  return {
    observe,
    invalidateEndpoint,
    async prepare(input) {
      invalidateEndpoint(input.identity.userID, input.identity.epoch);
      const namespace = await kubernetes.getNamespace(input.identity.namespace);
      if (namespace) namespaceOwner(input, namespace);
      const existing = await observe(input);
      if (existing) return existing;
      // Never apply over an observed Pod. Recover only the deterministic, fully validated identity.
      await kubernetes.apply(
        renderDeveloperIDEResources(input),
        namespace ? { ownerID: input.identity.userID, uid: namespace.uid } : undefined,
      );
      invalidateEndpoint(input.identity.userID, input.identity.epoch);
      const created = await observe(input);
      if (!created) throw new Error("Developer IDE create outcome is not yet observed");
      return created;
    },
    async endpoint(input) {
      if (!input.podUID) throw new Error("Developer IDE Pod outcome has not been recorded");
      const key = buildEndpointFingerprint(input);
      if (inCluster() && forward === startServiceForward) {
        return resolveInClusterEndpoint(input, key);
      }
      return openForward(key, input);
    },
    async stop(input) {
      invalidateEndpoint(input.identity.userID, input.identity.epoch);
      disconnect(input);
      const existing = await observe(input).catch((cause: unknown) => {
        // An incompatible resource at this name cannot be the unrecorded create.
        // Confirm only our intent is absent; never delete or adopt the other Pod.
        if (cause instanceof DeveloperIDEIntentConflict && !input.podUID) return null;
        throw cause;
      });
      if (!existing) return;
      await execute(
        [
          "delete",
          "--raw",
          `/api/v1/namespaces/${input.identity.namespace}/pods/${input.identity.podName}`,
          "-f",
          "-",
        ],
        {
          apiVersion: "v1",
          kind: "DeleteOptions",
          gracePeriodSeconds: 0,
          preconditions: { uid: existing.podUID },
        },
      );
      const deadline = performance.now() + 30_000;
      while (performance.now() < deadline) {
        if (!(await observe(input))) return;
        await Bun.sleep(100);
      }
      throw new Error("Developer IDE Pod deletion remains pending");
    },
    close() {
      forwards.close();
      endpointCache.clear();
      inFlightEndpoints.clear();
      cacheVersion++;
      activeEndpointCaches.delete(cacheHandleRef);
      // Keep cacheHandle strongly referenced for the lifetime of this client so
      // invalidateDeveloperIDEEndpoint reaches it until close() or GC.
      void cacheHandle;
    },
  };
}
