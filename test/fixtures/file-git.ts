import { dirname } from "node:path";
import { createForgejoClient } from "#forge/forge";
import { applyEnv, sha256, spawnText } from "./integration-helpers";

const runGit = (args: string[]) => spawnText(["git", ...args]);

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

async function serveLocalGitCgi(
  request: Request,
  repoPath: string,
  suffix: string,
  search: string,
) {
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
      REMOTE_USER: "kabiro-test",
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

export function startLocalForgeGitServer(
  repoPath: string,
  options?: {
    owner?: string;
    name?: string;
    token?: string;
    bindEnv?: boolean;
    onFileRead?: (path: string, content: string) => void;
  },
) {
  const owner = options?.owner ?? process.env["KABIRO_FORGEJO_OWNER"] ?? "owned";
  const name = options?.name ?? "repository";
  const token = options?.token ?? process.env["KABIRO_FORGEJO_TOKEN"] ?? "test-forge-token";
  const gitPrefix = `/${owner}/${name}.git`;
  const branchPrefix = `/api/v1/repos/${owner}/${name}/branches/`;
  const contentPrefix = `/api/v1/repos/${owner}/${name}/contents/`;
  const treePrefix = `/api/v1/repos/${owner}/${name}/git/trees/`;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith(branchPrefix)) {
        const branch = decodeURIComponent(url.pathname.slice(branchPrefix.length));
        const { stdout, exitCode } = await runGit([
          "-C",
          repoPath,
          "rev-parse",
          "--verify",
          `refs/heads/${branch}`,
        ]);
        const sha = stdout.trim();
        if (exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(sha))
          return new Response(null, { status: 404 });
        return Response.json({ name: branch, commit: { id: sha } });
      }
      if (url.pathname.startsWith(treePrefix)) {
        const ref = decodeURIComponent(url.pathname.slice(treePrefix.length));
        const { stdout, exitCode } = await runGit(["-C", repoPath, "ls-tree", "-r", "-l", ref]);
        if (exitCode !== 0) return new Response(null, { status: 404 });
        const tree = stdout
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const [meta = "", path = ""] = line.split("\t");
            const [, type = "blob", sha = "", size = "0"] = meta.trim().split(/\s+/);
            return { path, type, sha, size: Number(size) || 0 };
          });
        return Response.json({ tree, truncated: false });
      }
      if (url.pathname.startsWith(contentPrefix)) {
        const path = decodeURIComponent(url.pathname.slice(contentPrefix.length));
        const ref = url.searchParams.get("ref") ?? "HEAD";
        const commit = await runGit(["-C", repoPath, "rev-parse", "--verify", `${ref}^{commit}`]);
        if (commit.exitCode !== 0) return new Response("Revision unavailable", { status: 422 });
        const { stdout, exitCode } = await runGit(["-C", repoPath, "show", `${ref}:${path}`]);
        if (exitCode !== 0) return new Response(null, { status: 404 });
        options?.onFileRead?.(path, stdout);
        return Response.json({
          content: Buffer.from(stdout).toString("base64"),
          encoding: "base64",
          sha: sha256(stdout),
        });
      }
      if (url.pathname.startsWith(gitPrefix)) {
        return serveLocalGitCgi(
          request,
          repoPath,
          url.pathname.slice(gitPrefix.length),
          url.search,
        );
      }
      return new Response(null, { status: 404 });
    },
  });

  const apiURL = `${server.url.origin}/api/v1/`;
  const publicURL = server.url.origin;
  const repositoryURL = `${publicURL}/${owner}/${name}.git`;
  const forgeConfig = { apiURL, publicURL, owner, token };
  const forge = createForgejoClient({ apiURL, token });

  const restoreEnv =
    options?.bindEnv !== false
      ? applyEnv({
          KABIRO_FORGEJO_API_URL: apiURL,
          KABIRO_FORGEJO_PUBLIC_URL: publicURL,
          KABIRO_FORGEJO_OWNER: owner,
          KABIRO_FORGEJO_TOKEN: token,
        })
      : undefined;

  return {
    server,
    origin: server.url.origin,
    apiURL,
    publicURL,
    owner,
    token,
    repositoryURL,
    forgeConfig,
    forge,
    async close() {
      await server.stop(true);
      restoreEnv?.();
    },
  };
}
