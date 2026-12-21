import { expect, test } from "bun:test";
import {
  createForgejoClient,
  ForgeConflictError,
  ForgeHttpError,
  isTransientForgeError,
} from "./forge";
import { createForgejoReleases } from "./releases";

type ForgeFetch = NonNullable<Parameters<typeof createForgejoClient>[0]["fetch"]>;
const repo = { owner: "kabiro", name: "fixture" };
const [sha, shaB] = ["a".repeat(40), "b".repeat(40)];
const wf = ".forgejo/workflows/kabiro-verification.yml";
const J = (v: unknown, status = 200) => Response.json(v, { status });
const S = (status: number) => new Response(null, { status });
const b64 = (s: string) => Buffer.from(s).toString("base64");
const br = (name: string, id = sha) => ({ name, commit: { id } });
const mk = (fetch: ForgeFetch) =>
  createForgejoClient({ apiURL: "http://forge/api/v1/", token: "owned-user", fetch });
const runObj = (id: number, event = "pull_request", commit_sha = sha) => ({
  id,
  html_url: `http://forge/kabiro/fixture/actions/runs/${id}`,
  commit_sha,
  workflow_id: "kabiro-verification.yml",
  event,
  status: "waiting",
});

test("files, action runs, job handles, branches, errors, protection, and mirrors", async () => {
  const f = (path: string) => ({ path, type: "blob", sha, size: 12 });
  const paged = mk(async (u) => {
    const p = Number(new URL(String(u)).searchParams.get("page"));
    return J({ tree: [f(p === 1 ? "README.md" : "docs/g.md")], total_count: 2, truncated: false });
  });
  expect((await paged.listFiles(repo, sha)).map((e) => e.path)).toEqual(["README.md", "docs/g.md"]);
  await expect(
    mk(async () => J({ tree: [f("a")], truncated: true })).listFiles(repo, sha),
  ).rejects.toThrow("exceeds its bound");
  await expect(
    mk(async () => J({ tree: [f("a")], total_count: 2, truncated: false })).listFiles(repo, sha),
  ).rejects.toThrow("incomplete");

  expect(
    await mk(async () =>
      J({ workflow_runs: [runObj(2), runObj(3, "push"), runObj(4, "pull_request", shaB)] }),
    ).listActionRuns(repo, sha),
  ).toMatchObject([{ id: 2 }]);
  const job = (handle: string, status = "waiting") => ({
    run_id: 4,
    handle,
    runs_on: ["kabiro-verification"],
    status,
  });
  const exact = mk(async (u) => J(String(u).endsWith("/jobs") ? [job("h1")] : runObj(4)));
  expect(await exact.verificationJobHandle(repo, 4, sha)).toBe("h1");
  await expect(exact.verificationJobHandle(repo, 4, shaB)).rejects.toThrow();
  await expect(
    mk(async (u) => J(String(u).endsWith("/jobs") ? [] : runObj(4))).verificationJobHandle(
      repo,
      4,
      sha,
    ),
  ).rejects.toThrow();

  const bn = "kabiro/change-a";
  expect(await mk(async () => J(br(bn))).ensureBranch(repo, bn, sha)).toEqual({
    name: bn,
    headSha: sha,
  });
  await expect(mk(async () => J(br(bn, shaB))).ensureBranch(repo, bn, sha)).rejects.toBeInstanceOf(
    ForgeConflictError,
  );
  let c = 0;
  expect(
    await mk(async (_u, i) =>
      ++c === 1 ? S(404) : i?.method === "POST" ? S(409) : J(br(bn)),
    ).ensureBranch(repo, bn, sha),
  ).toEqual({ name: bn, headSha: sha });

  await expect(
    mk(async () => J({})).createPushHook({ ...repo, owner: ".." }, "https://h", "t", "main"),
  ).rejects.toBeInstanceOf(TypeError);
  const lost = mk(async (_u, i) => {
    if ((i?.method ?? "GET") === "GET") return S(404);
    throw new TypeError("fetch failed");
  });
  await expect(lost.createPushHook(repo, "https://h", "h", "main")).rejects.toBeInstanceOf(
    ForgeHttpError,
  );
  expect(isTransientForgeError(new ForgeHttpError(503))).toBe(true);
  expect(isTransientForgeError(new ForgeHttpError(422))).toBe(false);

  const methods: string[] = [];
  await mk(async (_u, i) => {
    const m = i?.method ?? "GET";
    methods.push(m);
    return m === "GET" ? S(404) : J({});
  }).protectBranch({ repository: repo, branch: "main", protectedFiles: wf });
  expect(methods).toEqual(["GET", "POST"]);

  const nat = {
    remote_name: "m1",
    sync_on_commit: true,
    interval: "1h0m0s",
    branch_filter: "",
    remote_address: "https://u:sec@github.com/t/c.git?token=hid",
    last_update: "0001-01-01T00:00:00Z",
    last_error: "fatal: priv",
  };
  const pm = mk(async (_u, i) =>
    (i?.method ?? "GET") === "GET" ? J([nat]) : i?.method === "POST" ? J(nat) : S(204),
  ).pushMirrors;
  const cr = await pm.create(repo, {
    targetURL: "https://github.com/t/c.git",
    username: "u",
    token: "t",
  });
  expect([cr.targetURL, cr.failed, cr.lastAttempt]).toEqual([
    "https://github.com/t/c.git",
    true,
    null,
  ]);
  expect(JSON.stringify([cr, await pm.list(repo)])).not.toMatch(/sec|hid|priv/);
  await pm.sync(repo);
  await pm.remove(repo, "m1");
});

test("mergeFastForward 405 backoff, upsertFiles tree lookup, releases, caches, and PR files", async () => {
  const delays: number[] = [];
  const orig = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: TimerHandler, ms?: number, ...a: unknown[]) => {
    if (typeof ms === "number") delays.push(ms);
    return orig(fn, 0, ...a);
  }) as typeof setTimeout;
  try {
    let merges = 0;
    const cli = mk(async (u) =>
      String(u).endsWith("/branches/main")
        ? J(br("main", sha))
        : ++merges <= 6
          ? J("busy", 405)
          : S(204),
    );
    expect((await cli.mergeFastForward(repo, 7, shaB, "main"))?.headSha).toBe(shaB);
    expect(delays).toEqual([100, 150, 250, 400, 500, 500]);
  } finally {
    globalThis.setTimeout = orig;
  }

  for (const tree404 of [false, true]) {
    let posted: { files: Array<{ operation: string }> } | undefined;
    const cli = mk(async (u, i) => {
      if (String(u).includes("/git/trees/"))
        return tree404
          ? S(404)
          : J({
              tree: [{ path: "e.txt", type: "blob", sha, size: 5 }],
              total_count: 1,
              truncated: false,
            });
      posted = JSON.parse(String(i?.body));
      return J({ commit: { sha: shaB } });
    });
    await cli.upsertFiles({
      repository: repo,
      branch: "b",
      message: "m",
      files: [
        { path: "e.txt", content: "up" },
        { path: "n.txt", content: "cr" },
      ],
    });
    expect(posted?.files.map((x) => x.operation)).toEqual([
      tree404 ? "create" : "update",
      "create",
    ]);
  }

  let [inFlight, maxC] = [0, 0];
  const releases = createForgejoReleases({
    apiURL: "https://forge.invalid/api/v1/",
    token: "t",
    adminToken: "a",
    fetch: (async (u: URL | RequestInfo, i?: RequestInit) => {
      const m = i?.method ?? "GET";
      if (m === "DELETE") {
        maxC = Math.max(maxC, ++inFlight);
        await Bun.sleep(10);
        inFlight--;
        return S(204);
      }
      if (m === "PATCH") return S(200);
      if (String(u).includes("/v2/token")) return J({ token: "b1" });
      return new Response(
        JSON.stringify({ config: { mediaType: "application/vnd.oci.image.config.v1+json" } }),
        { headers: { "docker-content-digest": `sha256:${"d".repeat(64)}` } },
      );
    }) as unknown as typeof fetch,
  });
  expect(await releases.manifest("o", "a", "1", "b", "p")).toEqual({
    digest: `sha256:${"d".repeat(64)}`,
    helm: false,
  });
  await releases.revokeMachine(repo, "o", "b");
  expect(maxC).toBe(2);

  let [repoGets, fetches] = [0, 0];
  const cacheCli = mk(async (u) => {
    const p = new URL(String(u)).pathname;
    if (p === "/api/v1/repos/kabiro/fixture") {
      repoGets++;
      await Bun.sleep(5);
      return J({ default_branch: "main" });
    }
    if (p.endsWith("/branches/main")) return J(br("main", sha));
    fetches++;
    await Bun.sleep(5);
    return J({ content: b64("x".repeat(32)), encoding: "base64", sha: shaB });
  });
  await Promise.all([cacheCli.getDefaultBranchCached(repo), cacheCli.getDefaultBranchCached(repo)]);
  await Promise.all([cacheCli.getFileInfo(repo, "a", sha), cacheCli.getFileInfo(repo, "a", sha)]);
  await cacheCli.getFileInfo(repo, "a", sha);
  await cacheCli.getFileInfo(repo, "a", "main");
  expect([repoGets, fetches]).toEqual([1, 2]);

  const big = `+${"a".repeat(70_000)}`;
  const prCli = mk(async (u) => {
    const url = String(u);
    if (url.includes("/99/")) return S(404);
    if (url.endsWith("/pulls/8/files?limit=50&page=1"))
      return J([
        { filename: "src/web.tsx", status: "modified", additions: 2, deletions: 1 },
        { filename: "src/old.ts", status: "deleted", additions: 0, deletions: 1 },
      ]);
    if (url.endsWith("/pulls/8.diff"))
      return new Response(
        [
          "diff --git a/src/web.tsx b/src/web.tsx",
          "index 111..222 100644",
          "--- a/src/web.tsx",
          "+++ b/src/web.tsx",
          "@@ -1,2 +1,3 @@",
          " const a = 1;",
          "-const b = 2;",
          "+const b = 3;",
          "+const c = 4;",
          "diff --git a/src/old.ts b/src/old.ts",
          "deleted file mode 100644",
          "--- a/src/old.ts",
          "+++ /dev/null",
          "@@ -1 +0,0 @@",
          "-export const dead = true;",
          "",
        ].join("\n"),
        { status: 200, headers: { "content-type": "text/plain" } },
      );
    return J([{ filename: "b.ts", previous_filename: "a.ts", status: "renamed", patch: big }]);
  });
  expect(await prCli.listPullRequestFiles(repo, 99)).toBeNull();
  const listed = await prCli.listPullRequestFiles(repo, 7);
  expect([
    listed?.files[0]?.previousFilename,
    listed?.files[0]?.truncated,
    listed?.files[0]?.patch.length,
  ]).toEqual(["a.ts", true, 64 * 1024]);
  const fromDiff = await prCli.listPullRequestFiles(repo, 8);
  expect(fromDiff?.files.map((f) => [f.filename, f.status, f.patch.includes("@@ ")])).toEqual([
    ["src/web.tsx", "modified", true],
    ["src/old.ts", "deleted", true],
  ]);
  expect(fromDiff?.files[0]?.patch).toContain("+const c = 4;");
  expect(fromDiff?.files[1]?.patch).toContain("-export const dead = true;");
});
