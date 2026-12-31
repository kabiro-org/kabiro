import { createHmac } from "node:crypto";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { personalGitStatus } from "#domain/workspace";
import { createForgejoClient } from "#forge/forge";
import { forgeRepositoryFromURL } from "#forge/repository";
import { timingSafeEqualString } from "../../agents/active-runs";
import { kabiroCallbackURL } from "./app-headers";
import type { RuntimeHub } from "./hub";
import { configuredSubstrateInstallation } from "./substrate-config";

export const NO_CHANGES_TO_COMMIT = "workspace has no changes to commit";
const COMMIT_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
let cachedForge: { key: string; client: ReturnType<typeof createForgejoClient> } | undefined;

export const runtimeSourceCapability = (attemptID: string) =>
  createHmac("sha256", kabiroSigningSecret()).update(`runtime-source:${attemptID}`).digest("hex");
export const validRuntimeSourceCapability = (attemptID: string, candidate: string) =>
  timingSafeEqualString(candidate, runtimeSourceCapability(attemptID));

export type GitPushPolicy =
  | {
      readonly kind: "ticket";
      readonly allowedBranch: string;
      readonly expectedCommitSha?: string | undefined;
    }
  | {
      readonly kind: "personal";
      readonly defaultBranch?: string | undefined;
      readonly allowDefaultBranch?: boolean | undefined;
    };

export type ScopedGitGrant =
  | {
      kind: "personal";
      workspaceID: string;
      attemptID: string;
      userID: string;
      repository: string;
      allowPush: boolean;
      pushPolicy?: GitPushPolicy | undefined;
    }
  | {
      kind: "ticket";
      workspaceID: string;
      attemptID: string;
      repository: string;
      allowPush: boolean;
      pushPolicy?: GitPushPolicy | undefined;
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
  kabiroCallbackURL(
    typeof binding === "string" ||
      (binding &&
        typeof binding === "object" &&
        "connectorURL" in binding &&
        Boolean((binding as { connectorURL?: unknown }).connectorURL))
      ? binding
      : configuredSubstrateInstallation(),
    `/internal/personal-git/${grantID}/${runtimeSourceCapability(`personal-git:${grantID}`)}`,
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
  const key = `${repo.apiURL}\0${repo.token}`;
  if (cachedForge?.key !== key)
    cachedForge = { key, client: createForgejoClient({ apiURL: repo.apiURL, token: repo.token }) };
  const current = await cachedForge.client.getBranch(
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

const MAX_RECEIVE_PACK_HEADER_BYTES = 64 * 1024;
const ZERO_OID_RE = /^0+$/;
const PROTECTED_TICKET_BRANCH_PREFIX = "refs/heads/kabiro/change-";

function parseGitReceivePackCommands(
  bytes: Uint8Array,
):
  | { complete: true; commands: Array<{ oldOid: string; newOid: string; refname: string }> }
  | { complete: false }
  | null {
  const commands: Array<{ oldOid: string; newOid: string; refname: string }> = [];
  const decoder = new TextDecoder();
  let offset = 0;
  while (offset + 4 <= bytes.byteLength) {
    const lenHex = decoder.decode(bytes.subarray(offset, offset + 4));
    if (!/^[0-9a-f]{4}$/.test(lenHex)) return null;
    const pktLen = Number.parseInt(lenHex, 16);
    if (pktLen === 0) return { complete: true, commands };
    if (pktLen < 5 || pktLen > 65520) return null;
    if (offset + pktLen > bytes.byteLength) return { complete: false };
    let line = decoder.decode(bytes.subarray(offset + 4, offset + pktLen));
    const nul = line.indexOf("\0");
    if (nul >= 0) line = line.slice(0, nul);
    line = line.replace(/\r?\n$/, "");
    const parts = line.split(" ");
    if (parts.length !== 3) return null;
    const [oldOid, newOid, refname] = parts as [string, string, string];
    if (!COMMIT_SHA_RE.test(oldOid) || !COMMIT_SHA_RE.test(newOid) || !refname) return null;
    commands.push({ oldOid, newOid, refname });
    offset += pktLen;
  }
  return { complete: false };
}

function isAllowedGitReceivePackCommands(
  commands: ReadonlyArray<{ oldOid: string; newOid: string; refname: string }>,
  policy: GitPushPolicy,
): boolean {
  if (commands.length === 0) return false;
  for (const cmd of commands) {
    if (ZERO_OID_RE.test(cmd.newOid)) return false;
  }
  if (policy.kind === "ticket") {
    if (commands.length !== 1) return false;
    const [cmd] = commands as [{ oldOid: string; newOid: string; refname: string }];
    if (cmd.refname !== `refs/heads/${policy.allowedBranch}`) return false;
    if (policy.expectedCommitSha && cmd.newOid !== policy.expectedCommitSha) return false;
    return true;
  }
  for (const cmd of commands) {
    if (!cmd.refname.startsWith("refs/heads/")) return false;
    if (cmd.refname.startsWith(PROTECTED_TICKET_BRANCH_PREFIX)) return false;
    if (
      !policy.allowDefaultBranch &&
      policy.defaultBranch &&
      cmd.refname === `refs/heads/${policy.defaultBranch}`
    )
      return false;
  }
  return true;
}

function concatUint8Chunks(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    merged.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return merged;
}

async function inspectReceivePackBody(
  body: ReadableStream<Uint8Array<ArrayBuffer>>,
  contentEncoding: string | null,
  policy: GitPushPolicy,
): Promise<{ allowed: true; body: ReadableStream<Uint8Array<ArrayBuffer>> } | { allowed: false }> {
  const encoding = contentEncoding?.trim().toLowerCase() ?? "";
  if (encoding && encoding !== "gzip" && encoding !== "identity") {
    await body.cancel().catch(() => {});
    return { allowed: false };
  }
  const [inspectBranch, forwardBranch] = body.tee();
  const decoded =
    encoding === "gzip"
      ? inspectBranch.pipeThrough(
          new DecompressionStream("gzip") as unknown as TransformStream<
            Uint8Array<ArrayBuffer>,
            Uint8Array<ArrayBuffer>
          >,
        )
      : inspectBranch;
  const reader = decoded.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let accepted = false;
  try {
    while (total <= MAX_RECEIVE_PACK_HEADER_BYTES) {
      const { value, done } = await reader.read();
      if (value && value.byteLength > 0) {
        chunks.push(value);
        total += value.byteLength;
        const parsed = parseGitReceivePackCommands(concatUint8Chunks(chunks, total));
        if (parsed === null) break;
        if (parsed.complete) {
          if (isAllowedGitReceivePackCommands(parsed.commands, policy)) {
            accepted = true;
            // Initiate inspection cancellation without awaiting so tee() does not
            // deadlock waiting for forwardBranch before the caller starts consuming it.
            void reader.cancel().catch(() => {});
            return { allowed: true, body: forwardBranch };
          }
          break;
        }
      }
      if (done) break;
    }
  } catch {
    // Malformed gzip or stream error — deny push.
  } finally {
    if (!accepted) {
      await Promise.allSettled([reader.cancel(), forwardBranch.cancel()]);
    }
  }
  return { allowed: false };
}

export async function serveRuntimeRepository(
  request: Request,
  repositoryURL: string,
  prefix: string,
  options?: {
    allowPush?: boolean;
    pushPolicy?: GitPushPolicy | undefined;
    forgeConfig?: RuntimeForgeConfig;
  },
) {
  const requestURL = new URL(request.url);
  const suffix = requestURL.pathname.slice(prefix.length);
  const isReceivePackPost =
    Boolean(options?.allowPush) &&
    request.method === "POST" &&
    suffix === "/git-receive-pack" &&
    requestURL.search === "";
  const allowed =
    matchesGitService(request.method, suffix, requestURL.search, "git-upload-pack") ||
    (Boolean(options?.allowPush) &&
      matchesGitService(request.method, suffix, requestURL.search, "git-receive-pack"));
  if (!allowed) return new Response(null, { status: 403 });

  let forwardBody: ReadableStream<Uint8Array<ArrayBuffer>> | null = request.body;
  if (isReceivePackPost && options?.pushPolicy) {
    if (!request.body) return new Response(null, { status: 403 });
    const inspected = await inspectReceivePackBody(
      request.body,
      request.headers.get("content-encoding"),
      options.pushPolicy,
    );
    if (!inspected.allowed) return new Response(null, { status: 403 });
    forwardBody = inspected.body;
  }

  const cfg = configuredRepository(repositoryURL, options?.forgeConfig);
  const target = new URL(
    `/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.name)}.git${suffix}${requestURL.search}`,
    new URL(cfg.apiURL).origin,
  );
  const headers: Record<string, string> = {
    authorization: `Basic ${Buffer.from(`kabiro:${cfg.token}`).toString("base64")}`,
    "content-type": request.headers.get("content-type") ?? "application/x-git-upload-pack-request",
  };
  for (const h of ["content-encoding", "accept-encoding", "git-protocol"] as const) {
    const v = request.headers.get(h);
    if (v !== null) headers[h] = v;
  }
  const response = await fetch(target, {
    method: request.method,
    headers,
    ...(request.method === "POST" ? { body: forwardBody } : {}),
    redirect: "manual",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(60_000)]),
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

export async function pushLocalChangeCommits(
  transport: (
    attemptID: string,
    operation: Record<string, string> & {
      operationId: string;
      action: "git-push";
      expectedSha: string;
      commitSha: string;
    },
  ) => Promise<{ commitSHA?: string | undefined; remoteSHA?: string | undefined }>,
  input: {
    attemptID: string;
    operationId: string;
    expectedPushSha: string;
    commitSha: string;
    branch: string;
    repositoryURL: string;
    binding: unknown;
    unconfirmedPushError?: string | undefined;
  },
): Promise<string> {
  if (!COMMIT_SHA_RE.test(input.commitSha))
    throw new Error("Local workspace HEAD is not a valid commit identity");
  const grantID = crypto.randomUUID();
  registerRuntimeGitGrant(grantID, {
    kind: "ticket",
    workspaceID: input.attemptID,
    attemptID: input.attemptID,
    repository: input.repositoryURL,
    allowPush: true,
    pushPolicy: {
      kind: "ticket",
      allowedBranch: input.branch,
      expectedCommitSha: input.commitSha,
    },
  });
  try {
    const pushed = await transport(input.attemptID, {
      operationId: input.operationId,
      action: "git-push",
      expectedSha: input.expectedPushSha,
      commitSha: input.commitSha,
      branch: input.branch,
      repositoryURL: scopedGitProxyURL(grantID, input.binding),
    });
    if (pushed.remoteSHA !== input.commitSha)
      throw new Error(
        input.unconfirmedPushError ??
          "Local commits could not be fast-forwarded onto the Ticket branch",
      );
    return input.commitSha;
  } finally {
    releaseRuntimeGitGrant(grantID);
  }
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
  const common = {
    operationId: input.operationId,
    commitMessage: input.commitMessage,
    authorName: input.authorName,
    authorEmail: input.authorEmail,
    ...(input.mergeParentSha !== undefined ? { mergeParentSha: input.mergeParentSha } : {}),
  };
  const remote = {
    repositoryURL: scopedGitProxyURL(grantID, input.binding),
    branch: input.branch,
  };
  registerRuntimeGitGrant(grantID, {
    kind: "ticket",
    workspaceID: input.attemptID,
    attemptID: input.attemptID,
    repository: input.repositoryURL,
    allowPush: false,
  });
  try {
    const prepared = await transport(input.attemptID, {
      ...common,
      action: input.prepareAction,
      expectedSha: input.expectedPrepareSha,
      ...(input.prepareAction === "git-prepare-integration" ? { commitSha: "", ...remote } : {}),
    });
    if (!prepared.commitSHA || !COMMIT_SHA_RE.test(prepared.commitSHA))
      throw new Error(input.missingCommitError ?? "Runtime returned no commit identity");
    const commitSHA = prepared.commitSHA;
    if (input.beforePush && (await input.beforePush(commitSHA)) === "already-pushed")
      return commitSHA;
    registerRuntimeGitGrant(grantID, {
      kind: "ticket",
      workspaceID: input.attemptID,
      attemptID: input.attemptID,
      repository: input.repositoryURL,
      allowPush: true,
      pushPolicy: {
        kind: "ticket",
        allowedBranch: input.branch,
        expectedCommitSha: commitSHA,
      },
    });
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
