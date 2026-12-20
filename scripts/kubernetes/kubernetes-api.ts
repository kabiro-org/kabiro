import { readFile } from "node:fs/promises";
import { isIP } from "node:net";

const [CA_FILE, TOKEN_FILE] = [
  "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt",
  "/var/run/secrets/kubernetes.io/serviceaccount/token",
];

export function inClusterKubernetesBaseURL(env: Record<string, string | undefined> = process.env) {
  const [host, port] = [env["KUBERNETES_SERVICE_HOST"], env["KUBERNETES_SERVICE_PORT"]];
  if (!host || !isIP(host) || !port || !/^[0-9]+$/.test(port)) return null;
  const num = Number(port);
  return num >= 1 && num <= 65535
    ? `https://${isIP(host) === 6 ? `[${host}]` : host}:${port}`
    : null;
}

export async function inClusterKubernetesRequest(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  opts: {
    timeoutMS?: number;
    contentType?: string;
    env?: Record<string, string | undefined>;
    caFile?: string;
    tokenFile?: string;
    fetchImpl?: typeof fetch;
  } = {},
) {
  const base = inClusterKubernetesBaseURL(opts.env);
  if (!base) throw new Error("In-cluster Kubernetes API address is unavailable");
  if (!path.startsWith("/")) throw new Error("Kubernetes API path must be absolute");
  const [ca, rawToken] = await Promise.all([
    readFile(opts.caFile ?? CA_FILE, "utf8"),
    readFile(opts.tokenFile ?? TOKEN_FILE, "utf8"),
  ]);
  const token = rawToken.trim();
  if (!token) throw new Error("Projected Kubernetes ServiceAccount token is empty");
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
    ...(body !== undefined ? { "content-type": opts.contentType ?? "application/json" } : {}),
  };
  const res = await (opts.fetchImpl ?? fetch)(`${base}${path}`, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(opts.timeoutMS ?? 10_000),
    headers,
    ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    tls: { ca },
  } as RequestInit);
  const reader = res.body?.getReader();
  if (!reader) return { status: res.status, body: await res.text() };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let n = await reader.read(); !n.done; n = await reader.read()) {
      size += n.value.byteLength;
      if (size > 8 << 20) throw new Error("Kubernetes API response exceeds size bound");
      chunks.push(n.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { status: res.status, body: Buffer.concat(chunks).toString("utf8") };
}

export function serviceAccountConfiguration(env: Record<string, string | undefined> = process.env) {
  const server = inClusterKubernetesBaseURL(env);
  if (!server) throw new Error("Kubernetes must supply its in-cluster API address");
  return {
    apiVersion: "v1",
    kind: "Config",
    clusters: [{ name: "kabiro", cluster: { server, "certificate-authority": CA_FILE } }],
    users: [{ name: "kabiro", user: { tokenFile: TOKEN_FILE } }],
    contexts: [{ name: "kabiro", context: { cluster: "kabiro", user: "kabiro" } }],
    "current-context": "kabiro",
  };
}
