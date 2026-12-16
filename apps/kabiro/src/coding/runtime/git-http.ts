import { createHmac } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { createForgejoClient } from "#forge/forge";
import { boundForgeRepositoryFromURL } from "#forge/repository";
import { timingSafeEqualString } from "../../agents/turn-authority/api";

const sourceRoot = "/tmp/kabiro-runtime-sources";

export const runtimeSourcePath = (attemptID: string) => resolve(sourceRoot, attemptID);
export const removeRuntimeRepository = (attemptID: string) =>
  rm(runtimeSourcePath(attemptID), { recursive: true, force: true });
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

async function runGit(args: string[]) {
  const proc = Bun.spawn(["git", ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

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
  if (!repositoryURL.startsWith("file://")) {
    const repo = configuredRepository(repositoryURL, forgeConfig);
    const current = await createForgejoClient({ apiURL: repo.apiURL, token: repo.token }).getBranch(
      { owner: repo.owner, name: repo.name },
      branch,
    );
    if (!current) throw new Error("Project default branch is unavailable");
    return current.headSha;
  }
  const { stdout, stderr, exitCode } = await runGit([
    "ls-remote",
    "--exit-code",
    "--refs",
    repositoryURL,
    `refs/heads/${branch}`,
  ]);
  const revision = stdout.trim().split(/\s+/)[0];
  if (exitCode !== 0 || !revision?.match(/^[0-9a-f]{40,64}$/))
    throw new Error(`Resolve Project revision: ${stderr || "branch not found"}`);
  return revision;
}

export async function readRepositoryFileAtRevision(
  repositoryURL: string,
  revision: string,
  path: string,
) {
  const source = new URL(repositoryURL);
  if (
    source.protocol !== "file:" ||
    !/^[0-9a-f]{40,64}$/.test(revision) ||
    path.startsWith("/") ||
    path.split("/").some((segment) => !segment || segment === "." || segment === "..")
  )
    throw new Error("Repository file request is invalid");
  const { stdout, stderr, exitCode } = await runGit([
    "-C",
    decodeURIComponent(source.pathname),
    "show",
    `${revision}:${path}`,
  ]);
  if (exitCode !== 0) throw new Error(stderr.trim() || `Repository file ${path} does not exist`);
  return stdout;
}

const prepareQueue = new Map<string, Promise<unknown>>();

export async function prepareRuntimeRepository(
  attemptID: string,
  repositoryURL: string,
  revision: string,
  forgeConfig?: RuntimeForgeConfig,
) {
  const source = new URL(repositoryURL);
  if (source.protocol !== "file:") {
    configuredRepository(repositoryURL, forgeConfig);
    return repositoryURL;
  }
  const previous = prepareQueue.get(attemptID) ?? Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(async () => {
      const destination = runtimeSourcePath(attemptID);
      await rm(destination, { recursive: true, force: true });
      await mkdir(sourceRoot, { recursive: true });
      for (const args of [
        ["clone", "--no-checkout", "--", decodeURIComponent(source.pathname), destination],
        ["-C", destination, "checkout", "--detach", revision],
      ]) {
        const { stderr, exitCode } = await runGit(args);
        if (exitCode !== 0) throw new Error(`Prepare runtime source: ${stderr}`);
      }
      const { stdout, stderr, exitCode } = await runGit([
        "-C",
        destination,
        "status",
        "--porcelain",
      ]);
      if (exitCode !== 0 || stdout.trim())
        throw new Error(`Runtime source checkout is not clean: ${stderr}`);
      return `file://${destination}`;
    });
  prepareQueue.set(attemptID, current);
  try {
    return await current;
  } finally {
    if (prepareQueue.get(attemptID) === current) prepareQueue.delete(attemptID);
  }
}

const matchesGitService = (
  method: string,
  suffix: string,
  search: string,
  service: "git-upload-pack" | "git-receive-pack",
) =>
  (suffix === "/info/refs" && method === "GET" && search === `?service=${service}`) ||
  (suffix === `/${service}` && method === "POST" && search === "");

async function serveFileGitCgi(request: Request, repoPath: string, suffix: string, search: string) {
  const body = request.method === "GET" ? undefined : await request.arrayBuffer();
  const child = Bun.spawn(["git", "http-backend"], {
    env: {
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      GIT_PROJECT_ROOT: dirname(repoPath),
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: `/${repoPath.split("/").at(-1)}${suffix || "/"}`,
      QUERY_STRING: search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers.get("content-type") ?? "",
      CONTENT_LENGTH: body ? String(body.byteLength) : "0",
      REMOTE_USER: "kabiro-runtime",
    },
    stdin: body ? new Uint8Array(body) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, error, exitCode] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`Git HTTP backend failed: ${error}`);
  const bytes = new Uint8Array(output);
  const divider = Buffer.from(bytes).indexOf("\r\n\r\n");
  if (divider < 0) throw new Error("Git HTTP backend returned no CGI headers");
  const headers = new Headers();
  let status = 200;
  for (const line of Buffer.from(bytes.subarray(0, divider)).toString().split("\r\n")) {
    const sep = line.indexOf(":");
    if (sep < 0) continue;
    const [name, value] = [line.slice(0, sep), line.slice(sep + 1).trim()];
    if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
    else headers.append(name, value);
  }
  return new Response(bytes.subarray(divider + 4), { status, headers });
}

export async function serveRuntimeRepository(
  request: Request,
  repositoryURL: string,
  prefix: string,
  options?: { allowPush?: boolean; forgeConfig?: RuntimeForgeConfig },
) {
  const repository = new URL(repositoryURL);
  const requestURL = new URL(request.url);
  const suffix = requestURL.pathname.slice(prefix.length);
  const allowed =
    matchesGitService(request.method, suffix, requestURL.search, "git-upload-pack") ||
    (Boolean(options?.allowPush) &&
      matchesGitService(request.method, suffix, requestURL.search, "git-receive-pack"));
  if (!allowed) return new Response(null, { status: 403 });
  if (repository.protocol === "file:")
    return serveFileGitCgi(
      request,
      decodeURIComponent(repository.pathname),
      suffix,
      requestURL.search,
    );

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
