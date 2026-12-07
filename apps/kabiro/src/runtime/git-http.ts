import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { kabiroSigningSecret } from "#auth/signing-secret";
import { createForgejoClient } from "#forge/forge";
import { boundForgeRepositoryFromURL } from "#forge/repository";
import { runEnvironmentCommand } from "#runtime-kubernetes/command";

const sourceRoot = "/tmp/kabiro-runtime-sources";

export function runtimeSourcePath(attemptID: string) {
  return resolve(sourceRoot, attemptID);
}

export async function removeRuntimeRepository(attemptID: string) {
  await rm(runtimeSourcePath(attemptID), { recursive: true, force: true });
}

export function runtimeSourceCapability(attemptID: string) {
  return createHmac("sha256", kabiroSigningSecret())
    .update(`runtime-source:${attemptID}`)
    .digest("hex");
}

export function validRuntimeSourceCapability(attemptID: string, candidate: string) {
  const expected = runtimeSourceCapability(attemptID);
  return (
    candidate.length === expected.length &&
    timingSafeEqual(Buffer.from(candidate), Buffer.from(expected))
  );
}

export type RuntimeForgeConfig = {
  apiURL: string;
  token: string;
  owner: string;
  publicURL?: string;
};

export async function resolveRepositoryRevision(
  repositoryURL: string,
  branch: string,
  forgeConfig?: RuntimeForgeConfig,
) {
  if (!repositoryURL.startsWith("file://")) {
    const repository = configuredRepository(repositoryURL, forgeConfig);
    const forge = createForgejoClient({ apiURL: repository.apiURL, token: repository.token });
    const current = await forge.getBranch(
      { owner: repository.owner, name: repository.name },
      branch,
    );
    if (!current) throw new Error("Project default branch is unavailable");
    return current.headSha;
  }
  const process = Bun.spawn(
    ["git", "ls-remote", "--exit-code", "--refs", repositoryURL, `refs/heads/${branch}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [output, error, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  const revision = output.trim().split(/\s+/)[0];
  if (exitCode !== 0 || !revision?.match(/^[0-9a-f]{40,64}$/)) {
    throw new Error(`Resolve Project revision: ${error || "branch not found"}`);
  }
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
  ) {
    throw new Error("Repository file request is invalid");
  }
  const process = Bun.spawn(
    ["git", "-C", decodeURIComponent(source.pathname), "show", `${revision}:${path}`],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [content, error, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  if (exitCode !== 0) throw new Error(error.trim() || `Repository file ${path} does not exist`);
  return content;
}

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
  const destination = runtimeSourcePath(attemptID);
  await rm(destination, { recursive: true, force: true });
  await mkdir(sourceRoot, { recursive: true });
  for (const arguments_ of [
    ["clone", "--no-checkout", "--", decodeURIComponent(source.pathname), destination],
    ["-C", destination, "checkout", "--detach", revision],
  ]) {
    const process = Bun.spawn(["git", ...arguments_], { stdout: "ignore", stderr: "pipe" });
    const error = await new Response(process.stderr).text();
    if ((await process.exited) !== 0) throw new Error(`Prepare runtime source: ${error}`);
  }
  const status = Bun.spawn(["git", "-C", destination, "status", "--porcelain"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, error, code] = await Promise.all([
    new Response(status.stdout).text(),
    new Response(status.stderr).text(),
    status.exited,
  ]);
  if (code !== 0 || output.trim())
    throw new Error(`Runtime source checkout is not clean: ${error}`);
  return `file://${destination}`;
}

function matchesGitServiceRequest(
  method: string,
  suffix: string,
  search: string,
  service: "git-upload-pack" | "git-receive-pack",
) {
  if (suffix === "/info/refs") return method === "GET" && search === `?service=${service}`;
  if (suffix === `/${service}`) return method === "POST" && search === "";
  return false;
}

async function proxyForgeGitRepository(
  request: Request,
  repositoryURL: string,
  requestedSuffix: string,
  search: string,
  forgeConfig?: RuntimeForgeConfig,
) {
  const configured = configuredRepository(repositoryURL, forgeConfig);
  const target = new URL(
    `/${encodeURIComponent(configured.owner)}/${encodeURIComponent(configured.name)}.git`,
    new URL(configured.apiURL).origin,
  );
  target.pathname += requestedSuffix;
  target.search = search;
  const contentEncoding = request.headers.get("content-encoding");
  const gitProtocol = request.headers.get("git-protocol");
  const response = await fetch(target, {
    method: request.method,
    headers: {
      authorization: `Basic ${Buffer.from(`kabiro:${configured.token}`).toString("base64")}`,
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

function parseGitCgiResponse(output: ArrayBuffer) {
  const bytes = new Uint8Array(output);
  const divider = Buffer.from(bytes).indexOf("\r\n\r\n");
  if (divider < 0) throw new Error("Git HTTP backend returned no CGI headers");
  const headerText = Buffer.from(bytes.subarray(0, divider)).toString();
  const headers = new Headers();
  let status = 200;
  for (const line of headerText.split("\r\n")) {
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const name = line.slice(0, separator);
    const value = line.slice(separator + 1).trim();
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
  const requestedSuffix = requestURL.pathname.slice(prefix.length);
  const isUploadPack = matchesGitServiceRequest(
    request.method,
    requestedSuffix,
    requestURL.search,
    "git-upload-pack",
  );
  const isReceivePack =
    Boolean(options?.allowPush) &&
    matchesGitServiceRequest(
      request.method,
      requestedSuffix,
      requestURL.search,
      "git-receive-pack",
    );
  if (!isUploadPack && !isReceivePack) return new Response(null, { status: 403 });
  if (repository.protocol !== "file:") {
    return proxyForgeGitRepository(
      request,
      repositoryURL,
      requestedSuffix,
      requestURL.search,
      options?.forgeConfig,
    );
  }
  const repositoryPath = decodeURIComponent(repository.pathname);
  const suffix = requestedSuffix || "/";
  const body = request.method === "GET" ? undefined : await request.arrayBuffer();
  const { HOME, PATH } = process.env;
  const child = Bun.spawn(["git", "http-backend"], {
    env: {
      PATH,
      HOME,
      GIT_PROJECT_ROOT: dirname(repositoryPath),
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: `/${repositoryPath.split("/").at(-1)}${suffix}`,
      QUERY_STRING: requestURL.search.slice(1),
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
  return parseGitCgiResponse(output);
}
function configuredRepository(repositoryURL: string, forgeConfig?: RuntimeForgeConfig) {
  const apiURL = forgeConfig?.apiURL ?? process.env["KABIRO_FORGEJO_API_URL"];
  const token = forgeConfig?.token ?? process.env["KABIRO_FORGEJO_TOKEN"];
  const owner = forgeConfig?.owner ?? process.env["KABIRO_FORGEJO_OWNER"];
  const publicURL = forgeConfig?.publicURL ?? process.env["KABIRO_FORGEJO_PUBLIC_URL"];
  if (!apiURL || !token || !owner)
    throw new Error("Project repository is outside the configured forge");
  try {
    const repository = boundForgeRepositoryFromURL(repositoryURL, {
      apiURL,
      owner,
      publicURL,
    });
    return { apiURL, token, publicURL, ...repository };
  } catch {
    throw new Error("Project repository is outside the configured forge");
  }
}

// Initial Source uses the same bound Forge transport as native Git. Only this
// short-lived initializer receives clone authorization; it is never saved in Git.
export async function initializeSourceCheckout(
  binary: string,
  root: string,
  source: {
    workspaceID: string;
    projectID: string;
    repositoryURL: string;
    revision: string;
    branch: string;
  },
  forgeConfig?: RuntimeForgeConfig,
) {
  const repository = source.repositoryURL.startsWith("file://")
    ? undefined
    : configuredRepository(source.repositoryURL, forgeConfig);
  const path = repository ? `/${repository.owner}/${repository.name}.git` : "";
  const repositoryURL = repository ? new URL(path, repository.apiURL).href : source.repositoryURL;
  const originURL = repository
    ? new URL(path, repository.publicURL ?? repository.apiURL).href
    : source.repositoryURL;
  const result = await runEnvironmentCommand(
    [binary, "source-initialize"],
    { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin" },
    { timeoutMS: 180_000, outputBytes: 16 * 1024 },
    JSON.stringify({
      root,
      initialization: {
        workspaceId: source.workspaceID,
        projectId: source.projectID,
        revision: source.revision,
        repositoryUrl: repositoryURL,
        originUrl: originURL,
        branch: source.branch,
      },
      ...(repository
        ? {
            gitAuthorization: `Basic ${Buffer.from(`kabiro:${repository.token}`).toString("base64")}`,
          }
        : {}),
    }),
  );
  if (result.exitCode !== 0)
    throw new Error(
      "Initial Source checkout failed; its original initialization intent was retained",
    );
}
