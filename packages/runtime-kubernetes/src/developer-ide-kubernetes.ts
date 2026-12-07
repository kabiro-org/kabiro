import { z } from "zod";
import { runCommand } from "./command";
import { kubernetesCommand } from "./config";
import type { renderDeveloperIDEResources } from "./developer-ide-manifest";
import { inClusterKubernetesRequest, isInClusterKubernetes } from "./kubernetes-api";

type Resources = readonly ReturnType<typeof renderDeveloperIDEResources>[number][];
export interface DeveloperIDEKubernetesClient {
  apply(
    resources: Resources,
    expectedNamespace?: { ownerID: string; uid: string | null },
  ): Promise<{ namespaceUID: string }>;
  getNamespace(namespace: string): Promise<{ uid: string; labels: Record<string, string> } | null>;
}

export class DeveloperIDEObservationUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeveloperIDEObservationUnavailableError";
  }
}

function readFailure(message: string) {
  const unavailable =
    /context deadline exceeded|timed out|i\/o timeout|TLS handshake timeout|Client\.Timeout|connection[^\n]*(?:refused|reset)|ECONNREFUSED|ECONNRESET|network is unreachable|no route to host|ServiceUnavailable|TooManyRequests/i;
  return unavailable.test(message)
    ? new DeveloperIDEObservationUnavailableError(`Developer IDE observation failed: ${message}`)
    : new Error(`Developer IDE observation failed: ${message}`);
}

function toKubectlResponse(res: { status: number; body: string }, treat404AsNotFound = false) {
  if (treat404AsNotFound && res.status === 404)
    return { exitCode: 1, stdout: "", stderr: "NotFound" };
  if (res.status < 200 || res.status >= 300)
    return { exitCode: 1, stdout: "", stderr: res.body.slice(0, 1024) };
  return { exitCode: 0, stdout: res.body, stderr: "" };
}

function resolveInClusterCreatePath(input: string): string | null {
  const parsed = JSON.parse(input) as { kind?: string; metadata?: { namespace?: string } };
  if (parsed.kind === "Namespace") return "/api/v1/namespaces";
  if (parsed.kind === "Pod" && parsed.metadata?.namespace) {
    return `/api/v1/namespaces/${encodeURIComponent(parsed.metadata.namespace)}/pods`;
  }
  return null;
}

async function inClusterKubectl(args: string[], input?: string) {
  if (args[0] === "get" && args[1] === "namespace" && args[2]) {
    const res = await inClusterKubernetesRequest(
      "GET",
      `/api/v1/namespaces/${encodeURIComponent(args[2])}`,
    );
    return toKubectlResponse(res, true);
  }
  if (args[0] === "create" && input) {
    const path = resolveInClusterCreatePath(input);
    if (!path) return null;
    const res = await inClusterKubernetesRequest("POST", path, input);
    return toKubectlResponse(res);
  }
  return null;
}

async function kubectl(args: string[], input?: string) {
  if (isInClusterKubernetes()) {
    const handled = await inClusterKubectl(args, input);
    if (handled) return handled;
  }
  return runCommand(kubernetesCommand(["--request-timeout=10s", ...args]), input);
}
const metadata = z.object({
  metadata: z.object({
    uid: z.string().min(1),
    labels: z.record(z.string(), z.string()).default({}),
  }),
});

function extractValidatedApplyResources(resources: Resources) {
  const namespace = resources.find((resource) => resource.kind === "Namespace");
  const pod = resources.find((resource) => resource.kind === "Pod");
  const ownerID = namespace?.metadata.labels["kabiro.dev/runtime-owner"];
  const valid =
    resources.length === 2 &&
    namespace &&
    pod &&
    ownerID &&
    /^kabiro-editor-[a-f0-9]{32}$/.test(namespace.metadata.name) &&
    /^editor-[1-9][0-9]*$/.test(pod.metadata.name) &&
    pod.metadata.namespace === namespace.metadata.name &&
    namespace.metadata.labels["app.kubernetes.io/managed-by"] === "kabiro";
  if (!valid)
    throw new Error("Developer IDE requires its exact Namespace and editor Pod declaration");
  return { namespace, pod, ownerID };
}

function assertExpectedNamespaceMatch(
  current: { uid: string; labels: Record<string, string> },
  ownerID: string,
  expectedNamespace?: { ownerID: string; uid: string | null },
) {
  const valid =
    Boolean(expectedNamespace?.uid) &&
    current.uid === expectedNamespace?.uid &&
    expectedNamespace?.ownerID === ownerID &&
    current.labels["kabiro.dev/runtime-owner"] === ownerID &&
    current.labels["app.kubernetes.io/managed-by"] === "kabiro";
  if (!valid) throw new Error("Refusing to adopt a changed or unowned Developer IDE Namespace");
}

// Only the independent editor is a Kabiro-owned Kubernetes Pod. Project
// execution and retained Source belong to their native Substrate owners.
export function createDeveloperIDEKubernetesClient(
  run: typeof kubectl = kubectl,
): DeveloperIDEKubernetesClient {
  async function getNamespace(namespace: string) {
    const result = await run(["get", "namespace", namespace, "-o", "json"]).catch(
      (cause: unknown) => {
        throw readFailure(cause instanceof Error ? cause.message : "Namespace read failed");
      },
    );
    if (result.exitCode !== 0) {
      if (result.stderr.includes("NotFound") || result.stderr.includes("not found")) return null;
      throw readFailure(result.stderr);
    }
    return metadata.parse(JSON.parse(result.stdout)).metadata;
  }
  async function ensureAppliedNamespace(
    namespace: ReturnType<typeof extractValidatedApplyResources>["namespace"],
    ownerID: string,
    expectedNamespace?: { ownerID: string; uid: string | null },
  ): Promise<string> {
    const current = await getNamespace(namespace.metadata.name);
    if (current) {
      assertExpectedNamespaceMatch(current, ownerID, expectedNamespace);
      return current.uid;
    }
    if (expectedNamespace?.uid)
      throw new Error("Recorded Developer IDE Namespace disappeared; refusing replacement");
    const created = await run(["create", "-f", "-", "-o", "json"], JSON.stringify(namespace));
    if (created.exitCode !== 0)
      throw new Error(`Developer IDE Namespace create failed: ${created.stderr}`);
    return metadata.parse(JSON.parse(created.stdout)).metadata.uid;
  }
  return {
    getNamespace,
    async apply(resources, expectedNamespace) {
      const { namespace, pod, ownerID } = extractValidatedApplyResources(resources);
      const namespaceUID = await ensureAppliedNamespace(namespace, ownerID, expectedNamespace);
      // The service observes and validates an existing Pod before calling here.
      // A concurrent/unknown Create is not permission to apply over another Pod.
      const created = await run(["create", "-f", "-", "-o", "json"], JSON.stringify(pod));
      if (created.exitCode !== 0)
        throw new Error(`Developer IDE Pod create outcome is unconfirmed: ${created.stderr}`);
      metadata.parse(JSON.parse(created.stdout));
      return { namespaceUID };
    },
  };
}
