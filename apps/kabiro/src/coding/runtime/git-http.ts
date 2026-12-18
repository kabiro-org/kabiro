import { createHmac } from "node:crypto";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { createForgejoClient } from "#forge/forge";
import { boundForgeRepositoryFromURL } from "#forge/repository";
import { timingSafeEqualString } from "../../agents/turn-authority/api";

export const runtimeSourceCapability = (attemptID: string) =>
  createHmac("sha256", kabiroSigningSecret()).update(`runtime-source:${attemptID}`).digest("hex");
export const validRuntimeSourceCapability = (attemptID: string, candidate: string) =>
  timingSafeEqualString(candidate, runtimeSourceCapability(attemptID));

export type RuntimeForgeConfig = {
  apiURL: string;
  token: string;
  owner: string;
  publicURL?: string;
};

function configuredRepository(repositoryURL: string, forgeConfig?: RuntimeForgeConfig) {
  const apiURL = forgeConfig?.apiURL ?? process.env["KABIRO_FORGEJO_API_URL"];
  const token = forgeConfig?.token ?? process.env["KABIRO_FORGEJO_TOKEN"];
  const owner = forgeConfig?.owner ?? process.env["KABIRO_FORGEJO_OWNER"];
  const publicURL = forgeConfig?.publicURL ?? process.env["KABIRO_FORGEJO_PUBLIC_URL"];
  if (!apiURL || !token || !owner)
    throw new Error("Project repository is outside the configured forge");
  try {
    return {
      apiURL,
      token,
      ...boundForgeRepositoryFromURL(repositoryURL, { apiURL, owner, publicURL }),
    };
  } catch {
    throw new Error("Project repository is outside the configured forge");
  }
}

export async function resolveRepositoryRevision(
  repositoryURL: string,
  branch: string,
  forgeConfig?: RuntimeForgeConfig,
) {
  const repo = configuredRepository(repositoryURL, forgeConfig);
  const current = await createForgejoClient({ apiURL: repo.apiURL, token: repo.token }).getBranch(
    { owner: repo.owner, name: repo.name },
    branch,
  );
  if (!current) throw new Error("Project default branch is unavailable");
  return current.headSha;
}

const matchesGitService = (
  method: string,
  suffix: string,
  search: string,
  service: "git-upload-pack" | "git-receive-pack",
) =>
  (suffix === "/info/refs" && method === "GET" && search === `?service=${service}`) ||
  (suffix === `/${service}` && method === "POST" && search === "");

export async function serveRuntimeRepository(
  request: Request,
  repositoryURL: string,
  prefix: string,
  options?: { allowPush?: boolean; forgeConfig?: RuntimeForgeConfig },
) {
  const requestURL = new URL(request.url);
  const suffix = requestURL.pathname.slice(prefix.length);
  const allowed =
    matchesGitService(request.method, suffix, requestURL.search, "git-upload-pack") ||
    (Boolean(options?.allowPush) &&
      matchesGitService(request.method, suffix, requestURL.search, "git-receive-pack"));
  if (!allowed) return new Response(null, { status: 403 });

  const cfg = configuredRepository(repositoryURL, options?.forgeConfig);
  const target = new URL(
    `/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.name)}.git${suffix}${requestURL.search}`,
    new URL(cfg.apiURL).origin,
  );
  const contentEncoding = request.headers.get("content-encoding");
  const gitProtocol = request.headers.get("git-protocol");
  const response = await fetch(target, {
    method: request.method,
    headers: {
      authorization: `Basic ${Buffer.from(`kabiro:${cfg.token}`).toString("base64")}`,
      "content-type":
        request.headers.get("content-type") ?? "application/x-git-upload-pack-request",
      ...(contentEncoding !== null ? { "content-encoding": contentEncoding } : {}),
      ...(gitProtocol !== null ? { "git-protocol": gitProtocol } : {}),
    },
    ...(request.method === "POST" ? { body: request.body } : {}),
    redirect: "manual",
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return new Response(null, { status: 503 });
  }
  return new Response(response.body, {
    headers: {
      "content-type": response.headers.get("content-type") ?? "application/octet-stream",
      "cache-control": "no-store",
    },
  });
}
