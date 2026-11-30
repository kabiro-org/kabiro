import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";

const PROJECTED_DIR = "/var/run/secrets/kubernetes.io/serviceaccount";
const CA_FILE = `${PROJECTED_DIR}/ca.crt`;
const TOKEN_FILE = `${PROJECTED_DIR}/token`;

export function inClusterKubernetesBaseURL(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const host = env["KUBERNETES_SERVICE_HOST"];
  const port = env["KUBERNETES_SERVICE_PORT"];
  if (!host || !isIP(host) || !port || !/^[0-9]+$/.test(port)) return null;
  const num = Number(port);
  if (num < 1 || num > 65535) return null;
  return `https://${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

export function isInClusterKubernetes(
  env: Record<string, string | undefined> = process.env,
  caFile = CA_FILE,
  tokenFile = TOKEN_FILE,
): boolean {
  return inClusterKubernetesBaseURL(env) !== null && existsSync(caFile) && existsSync(tokenFile);
}

export type KubernetesRESTResult = {
  status: number;
  body: string;
};

/**
 * Direct in-cluster Kubernetes REST request using the projected ServiceAccount
 * token and CA bundle (re-read per call so kubelet rotation is immediate).
 */
export async function inClusterKubernetesRequest(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  options: {
    timeoutMS?: number;
    contentType?: string;
    env?: Record<string, string | undefined>;
    caFile?: string;
    tokenFile?: string;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<KubernetesRESTResult> {
  const base = inClusterKubernetesBaseURL(options.env);
  if (!base) throw new Error("In-cluster Kubernetes API address is unavailable");
  if (!path.startsWith("/")) throw new Error("Kubernetes API path must be absolute");
  const [ca, rawToken] = await Promise.all([
    readFile(options.caFile ?? CA_FILE, "utf8"),
    readFile(options.tokenFile ?? TOKEN_FILE, "utf8"),
  ]);
  const token = rawToken.trim();
  if (!token) throw new Error("Projected Kubernetes ServiceAccount token is empty");
  const doFetch = options.fetchImpl ?? fetch;
  const response = await doFetch(`${base}${path}`, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(options.timeoutMS ?? 10_000),
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      ...(body !== undefined ? { "content-type": options.contentType ?? "application/json" } : {}),
    },
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    tls: { ca },
  } as RequestInit);
  const text = await response.text();
  return { status: response.status, body: text };
}

/**
 * Translates the bounded set of `kubectl` capacity commands into direct
 * in-cluster Kubernetes REST API calls, returning `{ exitCode, stdout, stderr }`.
 */
export async function runInClusterCapacityREST(
  args: readonly string[],
  input?: string,
  requestImpl: typeof inClusterKubernetesRequest = inClusterKubernetesRequest,
): Promise<{ exitCode: number; stdout: string; stderr: string } | null> {
  const verb = args[0];
  if (verb === "get") {
    const resource = args[1];
    let namespace: string | undefined;
    let labelSelector: string | undefined;
    let fieldSelector: string | undefined;
    let ignoreNotFound = false;
    let name: string | undefined;
    for (let i = 2; i < args.length; i++) {
      const arg = args[i];
      if (!arg) continue;
      if (arg === "--all-namespaces" || arg === "-o" || arg === "json") {
        if (arg === "-o") i++;
        continue;
      }
      if (arg === "--ignore-not-found=true") {
        ignoreNotFound = true;
        continue;
      }
      if (arg === "-n" && args[i + 1]) {
        namespace = args[++i];
        continue;
      }
      if (arg === "-l" && args[i + 1]) {
        labelSelector = args[++i];
        continue;
      }
      if (arg.startsWith("--field-selector=")) {
        fieldSelector = arg.slice("--field-selector=".length);
        continue;
      }
      if (!arg.startsWith("-") && !name) name = arg;
    }
    const query = new URLSearchParams();
    if (labelSelector) query.set("labelSelector", labelSelector);
    if (fieldSelector) query.set("fieldSelector", fieldSelector);
    const qs = query.size ? `?${query.toString()}` : "";

    let path: string | null = null;
    if (resource === "workerpools" && !name) {
      path = namespace
        ? `/apis/ate.dev/v1/namespaces/${encodeURIComponent(namespace)}/workerpools${qs}`
        : `/apis/ate.dev/v1/workerpools${qs}`;
    } else if (resource === "workerpool" && name && namespace) {
      path = `/apis/ate.dev/v1/namespaces/${encodeURIComponent(namespace)}/workerpools/${encodeURIComponent(name)}`;
    } else if (resource === "sandboxconfig" && name) {
      path = `/apis/ate.dev/v1/sandboxconfigs/${encodeURIComponent(name)}`;
    } else if (resource === "nodes" && !name) {
      path = `/api/v1/nodes${qs}`;
    } else if (resource === "pods" && !name) {
      path = namespace
        ? `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods${qs}`
        : `/api/v1/pods${qs}`;
    }
    if (!path) return null;
    const res = await requestImpl("GET", path, undefined, { timeoutMS: 15_000 });
    if (res.status === 404 && ignoreNotFound) return { exitCode: 0, stdout: "", stderr: "" };
    if (res.status < 200 || res.status >= 300) {
      return { exitCode: 1, stdout: "", stderr: res.body.slice(0, 1024) };
    }
    return { exitCode: 0, stdout: res.body, stderr: "" };
  }
  if (verb === "create" && input) {
    const parsed = JSON.parse(input) as {
      apiVersion?: string;
      kind?: string;
      metadata?: { namespace?: string };
    };
    if (
      parsed.apiVersion === "ate.dev/v1" &&
      parsed.kind === "WorkerPool" &&
      parsed.metadata?.namespace
    ) {
      const path = `/apis/ate.dev/v1/namespaces/${encodeURIComponent(parsed.metadata.namespace)}/workerpools`;
      const res = await requestImpl("POST", path, input, { timeoutMS: 15_000 });
      if (res.status < 200 || res.status >= 300) {
        return { exitCode: 1, stdout: "", stderr: res.body.slice(0, 1024) };
      }
      return { exitCode: 0, stdout: res.body, stderr: "" };
    }
  }
  return null;
}
