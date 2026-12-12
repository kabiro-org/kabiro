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
  const maxBytes = 8 << 20;
  let text = "";
  const reader = response.body?.getReader();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > maxBytes) throw new Error("Kubernetes API response exceeds size bound");
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    text = Buffer.concat(chunks).toString("utf8");
  } else {
    text = await response.text();
  }
  return { status: response.status, body: text };
}

// Explicitly select the projected ServiceAccount, rather than relying on a
// workstation-oriented kubectl loader's fallback to localhost:8080. tokenFile
// retains Kubernetes token rotation; no token is copied into this configuration.
export function serviceAccountConfiguration(env: Record<string, string | undefined> = process.env) {
  const server = inClusterKubernetesBaseURL(env);
  if (!server) throw new Error("Kubernetes must supply its in-cluster API address");
  return {
    apiVersion: "v1",
    kind: "Config",
    clusters: [
      {
        name: "kabiro",
        cluster: {
          server,
          "certificate-authority": CA_FILE,
        },
      },
    ],
    users: [{ name: "kabiro", user: { tokenFile: TOKEN_FILE } }],
    contexts: [{ name: "kabiro", context: { cluster: "kabiro", user: "kabiro" } }],
    "current-context": "kabiro",
  };
}

export function runtimeVolumeClaimSpec(
  size = "8Gi",
  env: Record<string, string | undefined> = process.env,
) {
  const storageClass = env["KABIRO_STORAGE_CLASS"] ?? "";
  if (
    storageClass &&
    (storageClass.length > 253 ||
      !storageClass.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)))
  )
    throw new Error("Invalid Kabiro runtime StorageClass");
  return {
    accessModes: ["ReadWriteOnce"],
    ...(storageClass ? { storageClassName: storageClass } : {}),
    resources: { requests: { storage: size } },
  };
}
