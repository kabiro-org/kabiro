import { createHmac } from "node:crypto";
import { z } from "zod";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { substrateKabiroURL } from "#domain/runtime";
import { personalGitStatus } from "#domain/workspace";
import { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { timingSafeEqualString } from "../../agents/active-runs";
import type { RuntimeHub } from "./hub";

export const NO_CHANGES_TO_COMMIT = "workspace has no changes to commit";
const commitShaSchema = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);

export const runtimeSourceCapability = (attemptID: string) =>
  createHmac("sha256", kabiroSigningSecret()).update(`runtime-source:${attemptID}`).digest("hex");
export const validRuntimeSourceCapability = (attemptID: string, candidate: string) =>
  timingSafeEqualString(candidate, runtimeSourceCapability(attemptID));

export type ScopedGitGrant =
  | {
      kind: "personal";
      workspaceID: string;
      attemptID: string;
      userID: string;
      repository: string;
      allowPush: boolean;
    }
  | {
      kind: "ticket";
      workspaceID: string;
      attemptID: string;
      repository: string;
      allowPush: boolean;
    };

const activeGitGrants = new Map<string, ScopedGitGrant>();

export const hasRuntimeGitGrant = (id: string) => activeGitGrants.has(id);
export const getRuntimeGitGrant = (id: string) => activeGitGrants.get(id);
export const registerRuntimeGitGrant = (id: string, grant: ScopedGitGrant) => {
  activeGitGrants.set(id, grant);
};
export const releaseRuntimeGitGrant = (id: string) => {
  activeGitGrants.delete(id);
};
export const scopedGitProxyURL = (grantID: string, binding: unknown) =>
  substrateKabiroURL(
    `/internal/personal-git/${grantID}/${runtimeSourceCapability(`personal-git:${grantID}`)}`,
    binding,
  );

type RuntimeForgeConfig = { apiURL: string; token: string; owner: string; publicURL?: string };

function configuredRepository(repositoryURL: string, forgeConfig?: RuntimeForgeConfig) {
  const apiURL = forgeConfig?.apiURL ?? process.env["KABIRO_FORGEJO_API_URL"];
  const token = forgeConfig?.token ?? process.env["KABIRO_FORGEJO_TOKEN"];
  if (!apiURL || !token) throw new Error("Project repository is outside the configured forge");
  try {
    return { apiURL, token, ...forgeRepositoryFromURL(repositoryURL) };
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
  const acceptEncoding = request.headers.get("accept-encoding");
  const gitProtocol = request.headers.get("git-protocol");
  const response = await fetch(target, {
    method: request.method,
    headers: {
      authorization: `Basic ${Buffer.from(`kabiro:${cfg.token}`).toString("base64")}`,
      "content-type":
        request.headers.get("content-type") ?? "application/x-git-upload-pack-request",
      ...(contentEncoding !== null ? { "content-encoding": contentEncoding } : {}),
      ...(acceptEncoding !== null ? { "accept-encoding": acceptEncoding } : {}),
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
  const upstreamEncoding = response.headers.get("content-encoding");
  return new Response(response.body, {
    headers: {
      "content-type": response.headers.get("content-type") ?? "application/octet-stream",
      "cache-control": "no-store",
      ...(upstreamEncoding !== null ? { "content-encoding": upstreamEncoding } : {}),
    },
  });
}

export async function readWorkspaceGitStatus(
  hub: Pick<RuntimeHub, "parentOperation">,
  attemptID: string,
  branch: string,
) {
  const status = await hub.parentOperation(attemptID, {
    operationId: crypto.randomUUID(),
    action: "workspace-git",
    data: JSON.stringify({ action: "status", branch }),
  });
  return personalGitStatus.parse(JSON.parse(status.data ?? "null"));
}

export async function prepareAndPushChangeCommit(
  transport: (
    attemptID: string,
    operation: Record<string, string> & {
      operationId: string;
      action: "git-prepare-commit" | "git-prepare-integration" | "git-push";
      expectedSha: string;
    },
  ) => Promise<{ commitSHA?: string | undefined; remoteSHA?: string | undefined }>,
  input: {
    attemptID: string;
    operationId: string;
    prepareAction: "git-prepare-commit" | "git-prepare-integration";
    expectedPrepareSha: string;
    expectedPushSha?: string | undefined;
    mergeParentSha?: string | undefined;
    commitMessage: string;
    authorName: string;
    authorEmail: string;
    branch: string;
    repositoryURL: string;
    binding: unknown;
    missingCommitError?: string | undefined;
    unconfirmedPushError?: string | undefined;
    beforePush?: ((commitSHA: string) => Promise<"push" | "already-pushed">) | undefined;
    confirmRemote?:
      | ((commitSHA: string, remoteSHA: string | undefined) => Promise<boolean>)
      | undefined;
  },
): Promise<string> {
  const grantID = crypto.randomUUID();
  const proxyURL = scopedGitProxyURL(grantID, input.binding);
  const common = {
    operationId: input.operationId,
    commitMessage: input.commitMessage,
    authorName: input.authorName,
    authorEmail: input.authorEmail,
    ...(input.mergeParentSha !== undefined ? { mergeParentSha: input.mergeParentSha } : {}),
  };
  const remote = { repositoryURL: proxyURL, branch: input.branch };
  registerRuntimeGitGrant(grantID, {
    kind: "ticket",
    workspaceID: input.attemptID,
    attemptID: input.attemptID,
    repository: input.repositoryURL,
    allowPush: true,
  });
  try {
    const prepared = await transport(input.attemptID, {
      ...common,
      action: input.prepareAction,
      expectedSha: input.expectedPrepareSha,
      ...(input.prepareAction === "git-prepare-integration" ? { commitSha: "", ...remote } : {}),
    });
    if (!prepared.commitSHA)
      throw new Error(input.missingCommitError ?? "Runtime returned no commit identity");
    const commitSHA = commitShaSchema.parse(prepared.commitSHA);
    if (input.beforePush && (await input.beforePush(commitSHA)) === "already-pushed")
      return commitSHA;
    const pushed = await transport(input.attemptID, {
      ...common,
      ...remote,
      action: "git-push",
      expectedSha: input.expectedPushSha ?? input.expectedPrepareSha,
      commitSha: commitSHA,
    });
    const confirmed = input.confirmRemote
      ? await input.confirmRemote(commitSHA, pushed.remoteSHA)
      : pushed.remoteSHA === commitSHA;
    if (!confirmed)
      throw new Error(input.unconfirmedPushError ?? "Remote commit was not confirmed");
    return commitSHA;
  } finally {
    releaseRuntimeGitGrant(grantID);
  }
}
