import { expect, test } from "bun:test";
import { createForgejoClient, ForgeAmbiguousWriteError, ForgeConflictError } from "./forge";
import { ForgeMirrorWriteError } from "./mirrors";
import { createForgejoReleases } from "./releases";

type ForgeFetch = NonNullable<Parameters<typeof createForgejoClient>[0]["fetch"]>;
const repo = { owner: "kabiro", name: "fixture" };
const sha = "a".repeat(40);
const shaB = "b".repeat(40);
const wf = ".forgejo/workflows/kabiro-verification.yml";
const J = (v: unknown, status = 200) => Response.json(v, { status });
const S = (status: number) => new Response(null, { status });
const br = (name: string, id = sha) => ({ name, commit: { id } });
const mk = (fetch: ForgeFetch) =>
  createForgejoClient({ apiURL: "http://forge/api/v1/", token: "owned-user", fetch });
const boom = (k = "fetch"): never => {
  throw k === "fetch" ? new TypeError("fetch failed") : new DOMException("timeout", "TimeoutError");
};
const rej = (p: Promise<unknown>, E: new (...a: never[]) => Error = ForgeAmbiguousWriteError) =>
  expect(p).rejects.toBeInstanceOf(E);
const runObj = (id: number, event = "pull_request", commit_sha = sha) => ({
  id,
  html_url: `http://forge/kabiro/fixture/actions/runs/${id}`,
  commit_sha,
  workflow_id: "kabiro-verification.yml",
  event,
  status: "waiting",
});

test("file discovery, action runs, and verification jobs", async () => {
  const f = (path: string) => ({ path, type: "blob", sha, size: 12 });
  const pages: number[] = [];
  const paged = mk(async (u) => {
    const p = Number(new URL(String(u)).searchParams.get("page"));
    pages.push(p);
    return J({
      tree: [f(p === 1 ? "README.md" : "docs/guide.md")],
      total_count: 2,
      truncated: false,
    });
  });
  expect((await paged.listFiles(repo, sha)).map((e) => e.path)).toEqual([
    "README.md",
    "docs/guide.md",
  ]);
  expect(pages).toEqual([1, 2]);

  const trunc = mk(async (u) => {
    const url = new URL(String(u));
    if (url.searchParams.get("recursive") === "true")
      return J({ tree: [f("README.md")], truncated: true });
    if (url.pathname.endsWith(shaB)) return J({ tree: [f("guide.md")], truncated: false });
    return J({
      tree: [f("README.md"), { path: "docs", type: "tree", sha: shaB }],
      truncated: false,
    });
  });
  expect((await trunc.listFiles(repo, sha)).map((e) => e.path)).toEqual([
    "README.md",
    "docs/guide.md",
  ]);

  const stuck = mk(async () => J({ tree: [f("README.md")], total_count: 2, truncated: false }));
  await expect(stuck.listFiles(repo, sha)).rejects.toThrow("incomplete");

  const runsC = mk(async (u) => {
    const sp = new URL(String(u)).searchParams;
    expect([sp.get("head_sha"), sp.get("limit")]).toEqual([sha, "20"]);
    const runs = sp.has("event")
      ? []
      : [runObj(2), runObj(3, "push"), runObj(4, "pull_request", shaB)];
    return J({ workflow_runs: runs });
  });
  expect(await runsC.listActionRuns(repo, sha)).toMatchObject([
    { id: 2, commitSha: sha, event: "pull_request" },
  ]);

  const calls: string[] = [];
  const job = (handle: string, status = "waiting", run_id = 4) => ({
    run_id,
    handle,
    runs_on: ["kabiro-verification"],
    status,
  });
  const exact = mk(async (u) => {
    const p = new URL(String(u)).pathname;
    calls.push(p);
    return J(p.endsWith("/jobs") ? [job("job-handle")] : runObj(4));
  });
  expect(await exact.verificationJobHandle(repo, 4, sha)).toBe("job-handle");
  expect(calls).toEqual([
    "/api/v1/repos/kabiro/fixture/actions/runs/4",
    "/api/v1/repos/kabiro/fixture/actions/runs/4/jobs",
  ]);
  await expect(exact.verificationJobHandle(repo, 4, shaB)).rejects.toThrow();
  for (const jobs of [
    [],
    [job("old", "success", 1)],
    [job("j1", "waiting", 1), job("j2", "waiting", 1)],
  ]) {
    const cli = mk(async (u) => J(String(u).endsWith("/jobs") ? jobs : runObj(1)));
    await expect(cli.verificationJobHandle(repo, 1, sha)).rejects.toThrow();
  }
});

test("branches, ambiguous write classification, and local TypeErrors", async () => {
  const bn = "kabiro/change-a";
  const okBr = { name: bn, headSha: sha };
  expect(await mk(async () => J(br(bn))).ensureBranch(repo, bn, sha)).toEqual(okBr);
  await rej(mk(async () => J(br(bn, shaB))).ensureBranch(repo, bn, sha), ForgeConflictError);
  let c = 0;
  const c409 = mk(async (_u, i) =>
    ++c === 1 ? S(404) : i?.method === "POST" ? S(409) : J(br(bn)),
  );
  expect(await c409.ensureBranch(repo, bn, sha)).toEqual(okBr);

  let calls = 0;
  const cnt = mk(async () => {
    calls++;
    return J({});
  });
  await rej(
    cnt.createPushHook({ ...repo, owner: ".." }, "https://hook.invalid", "t", "main"),
    TypeError,
  );
  const badF = [{ path: "README.md", content: {} as string }];
  await rej(
    cnt.createSetupFiles({ repository: repo, branch: "main", setupID: "s", files: badF }),
    TypeError,
  );
  expect(calls).toBe(0);

  const writes: unknown[] = [];
  const lost = mk(async (_u, i) => {
    if ((i?.method ?? "GET") === "GET") return S(404);
    expect([i?.method, new Headers(i?.headers).get("authorization")]).toEqual([
      "POST",
      "Bearer owned-user",
    ]);
    writes.push(JSON.parse(String(i?.body)));
    return boom();
  });
  await rej(
    lost.createSetupRepository({
      repository: repo,
      setupID: "s",
      sourceURL: "https://source.invalid/o/r.git",
      importToken: "imp",
    }),
  );
  await rej(
    lost.createSetupFiles({
      repository: repo,
      branch: "main",
      setupID: "s",
      files: [{ path: "README.md", content: "s" }],
    }),
  );
  await rej(lost.createPushHook(repo, "https://hook.invalid", "h", "main"));
  await rej(lost.ensureBranch(repo, bn, sha));
  await rej(
    lost.ensurePullRequest({
      repository: repo,
      baseBranch: "main",
      headBranch: bn,
      expectedHeadSha: sha,
      title: "T",
      body: "B",
    }),
  );
  await rej(lost.registerEphemeralRunner(repo, "r"));
  await rej(lost.ensureDefaultBranchProtection(repo, "main"));
  expect(writes).toHaveLength(7);
  expect(writes[0]).toMatchObject({ auth_token: "imp" });

  for (const k of ["fetch", "timeout"] as const) {
    const failPost = mk(async (_u, i) => (i?.method === "POST" ? boom(k) : J(br("main", sha))));
    await rej(failPost.mergeFastForward(repo, 1, shaB, "main"));
  }
});

test("branch protection and push mirrors", async () => {
  for (const bad of [
    { rule_name: "main", enable_push: true, protected_file_patterns: wf },
    { rule_name: "main", enable_push: false, protected_file_patterns: "" },
  ]) {
    await rej(
      mk(async () => J(bad)).ensureDefaultBranchProtection(repo, "main", true),
      ForgeConflictError,
    );
  }
  for (const pw of [false, true]) {
    let posted: unknown;
    const cli = mk(async (_u, i) => {
      if (i?.method === "POST") {
        posted = JSON.parse(String(i.body));
        return J(posted);
      }
      return S(404);
    });
    await cli.ensureDefaultBranchProtection(repo, "main", pw);
    expect(posted).toMatchObject({
      rule_name: "main",
      enable_push: false,
      protected_file_patterns: pw ? wf : "",
    });
  }

  const nat = {
    remote_name: "remote_mirror_owned",
    sync_on_commit: true,
    interval: "1h0m0s",
    branch_filter: "",
    remote_address: "https://user:do-not-expose@github.com/team/copy.git?token=hidden",
    last_update: "2026-10-27T09:00:00Z",
    last_error: "fatal: private-token-in-native-error",
  };
  const mCalls: string[] = [];
  const pm = mk(async (u, i) => {
    const m = i?.method ?? "GET";
    mCalls.push(`${m} ${new URL(String(u)).pathname}`);
    expect(i?.redirect).toBe("error");
    if (m === "POST" && !String(u).endsWith("-sync")) {
      expect(JSON.parse(String(i?.body))).toMatchObject({
        remote_address: "https://github.com/team/copy.git",
        interval: "1h",
        use_ssh: false,
      });
      return J(nat);
    }
    return m === "GET" ? J([nat]) : S(204);
  }).pushMirrors;
  const cr = await pm.create(repo, {
    targetURL: "https://github.com/team/copy.git",
    username: "user",
    token: "t",
  });
  expect(cr).toMatchObject({ targetURL: "https://github.com/team/copy.git", failed: true });
  expect(JSON.stringify(cr)).not.toMatch(/do-not-expose|private-token/);
  expect(JSON.stringify(await pm.list(repo))).not.toContain("hidden");
  await pm.sync(repo);
  await pm.remove(repo, nat.remote_name);
  const mp = "/api/v1/repos/kabiro/fixture/push_mirrors";
  expect(mCalls).toEqual([
    `POST ${mp}`,
    `GET ${mp}`,
    `POST ${mp}-sync`,
    `DELETE ${mp}/remote_mirror_owned`,
  ]);

  let reqs = 0;
  const pm2 = mk(async (u, i) => {
    reqs++;
    if (i?.method === "POST") return new Response("body", { status: 500 });
    const p1 = new URL(String(u)).searchParams.get("page") === "1";
    const items = Array.from({ length: 50 }, (_, n) => ({
      ...nat,
      remote_name: `m_${n}`,
      last_update: "0001-01-01T00:00:00Z",
    }));
    return J(p1 ? items : []);
  }).pushMirrors;
  const list = await pm2.list(repo);
  expect([list.length, list[0]?.lastAttempt]).toEqual([50, null]);
  await rej(
    pm2.create(repo, { targetURL: "https://github.com/a/b", username: "u", token: "s" }),
    ForgeMirrorWriteError,
  );
  expect(reqs).toBe(3);
});

test.each([
  { name: "1 retry sleeps 100ms", failures: 1, expectedDelays: [100] },
  { name: "2 retries sleep 100ms then 150ms", failures: 2, expectedDelays: [100, 150] },
  {
    name: "6 retries ramp [100, 150, 250, 400, 500] then cap at 500ms",
    failures: 6,
    expectedDelays: [100, 150, 250, 400, 500, 500],
  },
])("mergeFastForward progressive 405 backoff: $name", async ({ failures, expectedDelays }) => {
  const delays: number[] = [];
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    if (typeof ms === "number") delays.push(ms);
    return origSetTimeout(fn, 0, ...args);
  }) as typeof setTimeout;
  try {
    let [merges, branchGets] = [0, 0];
    const cli = mk(async (u) => {
      if (String(u).endsWith("/branches/main")) {
        branchGets += 1;
        return J(br("main", sha));
      }
      if (++merges <= failures) return J("computing mergeability", 405);
      return S(204);
    });
    expect((await cli.mergeFastForward(repo, 7, shaB, "main"))?.headSha).toBe(shaB);
    expect(delays).toEqual([...expectedDelays]);
    expect(merges).toBe(failures + 1);
    expect(branchGets).toBe(1);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test.each([
  { name: "existing branch uses 1 tree lookup for mixed updates and creates", tree404: false },
  { name: "unborn branch 404 tree falls back to create for all files", tree404: true },
])("upsertFiles resolves existing blob SHAs in one tree lookup: $name", async ({ tree404 }) => {
  const requests: string[] = [];
  let postedBody: unknown;
  const cli = mk(async (u, i) => {
    const method = i?.method ?? "GET";
    const p = new URL(String(u)).pathname;
    requests.push(`${method} ${p}`);
    if (p.includes("/git/trees/")) {
      if (tree404) return S(404);
      return J({
        tree: [{ path: "existing.txt", type: "blob", sha, size: 5 }],
        total_count: 1,
        truncated: false,
      });
    }
    if (p.endsWith("/contents") && method === "POST") {
      postedBody = JSON.parse(String(i?.body));
      return J({ commit: { sha: shaB } });
    }
    return S(500);
  });
  const result = await cli.upsertFiles({
    repository: repo,
    branch: "kabiro/agent",
    message: "sync files",
    files: [
      { path: "existing.txt", content: "updated" },
      { path: "new.txt", content: "created" },
    ],
  });
  expect(result).toEqual({ commitSha: shaB });
  expect(requests).toEqual([
    "GET /api/v1/repos/kabiro/fixture/git/trees/kabiro%2Fagent",
    "POST /api/v1/repos/kabiro/fixture/contents",
  ]);
  expect(postedBody).toEqual({
    branch: "kabiro/agent",
    message: "sync files",
    files: [
      tree404
        ? {
            operation: "create",
            path: "existing.txt",
            content: Buffer.from("updated").toString("base64"),
          }
        : {
            operation: "update",
            path: "existing.txt",
            sha,
            content: Buffer.from("updated").toString("base64"),
          },
      { operation: "create", path: "new.txt", content: Buffer.from("created").toString("base64") },
    ],
  });
});

test("releases.revokeMachine parallelizes DELETEs and manifest resolves OCI digest", async () => {
  const events: string[] = [];
  let inFlightDeletes = 0;
  let maxConcurrentDeletes = 0;
  const releases = createForgejoReleases({
    apiURL: "https://forge.invalid/api/v1/",
    token: "tok",
    adminToken: "admin-tok",
    fetch: (async (u: URL | RequestInfo, i?: RequestInit) => {
      const url = new URL(String(u));
      const method = i?.method ?? "GET";
      if (method === "DELETE") {
        inFlightDeletes += 1;
        maxConcurrentDeletes = Math.max(maxConcurrentDeletes, inFlightDeletes);
        events.push(`DELETE ${url.pathname}`);
        await Bun.sleep(10);
        inFlightDeletes -= 1;
        return S(204);
      }
      if (method === "PATCH") {
        events.push(`PATCH ${url.pathname}`);
        return S(200);
      }
      if (url.pathname === "/v2/token") return J({ token: "bearer-1" });
      if (url.pathname.startsWith("/v2/") && url.pathname.includes("/manifests/")) {
        return new Response(
          JSON.stringify({ config: { mediaType: "application/vnd.oci.image.config.v1+json" } }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "docker-content-digest": `sha256:${"d".repeat(64)}`,
            },
          },
        );
      }
      return S(404);
    }) as unknown as typeof fetch,
  });

  expect(await releases.manifest("org", "app", "1.0.0", "bot", "pat")).toEqual({
    digest: `sha256:${"d".repeat(64)}`,
    helm: false,
  });

  await releases.revokeMachine(repo, "org", "bot");
  expect(maxConcurrentDeletes).toBe(2);
  expect(events.slice(-1)[0]).toBe("PATCH /api/v1/admin/users/bot");
});

test("getDefaultBranchCached coalesces concurrent reads without stale TTL caching", async () => {
  let head = sha;
  let repoGets = 0;
  let branchGets = 0;
  const cli = mk(async (u, i) => {
    const method = i?.method ?? "GET";
    const p = new URL(String(u)).pathname;
    if (p === "/api/v1/repos/kabiro/fixture" && method === "GET") {
      repoGets += 1;
      await Bun.sleep(5);
      return J({ default_branch: "main" });
    }
    if (p === "/api/v1/repos/kabiro/fixture/branches/main" && method === "GET") {
      branchGets += 1;
      return J(br("main", head));
    }
    if (p.includes("/git/trees/")) {
      return J({ tree: [], total_count: 0, truncated: false });
    }
    if (p.endsWith("/contents") && method === "POST") {
      head = shaB;
      return J({ commit: { sha: shaB } });
    }
    return S(404);
  });

  const [first, second] = await Promise.all([
    cli.getDefaultBranchCached(repo),
    cli.getDefaultBranchCached(repo),
  ]);
  expect(first).toEqual({ name: "main", headSha: sha });
  expect(second).toEqual({ name: "main", headSha: sha });
  expect([repoGets, branchGets]).toEqual([1, 1]);

  await cli.upsertFiles({
    repository: repo,
    branch: "main",
    message: "update",
    files: [{ path: ".kabiro/system.json", content: "{}" }],
  });
  expect(await cli.getDefaultBranchCached(repo)).toEqual({ name: "main", headSha: shaB });
  expect([repoGets, branchGets]).toEqual([2, 2]);
});

test.each([
  {
    name: "commit SHA caches small file and coalesces concurrent reads",
    ref: sha,
    size: 32,
    expectedCalls: 1,
  },
  { name: "branch ref bypasses commit file cache", ref: "main", size: 32, expectedCalls: 3 },
  { name: "commit SHA skips caching files above 64 KiB", ref: sha, size: 70_000, expectedCalls: 2 },
])("getFileInfo commit-pinned LRU cache: $name", async ({ ref, size, expectedCalls }) => {
  let fetches = 0;
  const payload = "x".repeat(size);
  const cli = mk(async () => {
    fetches += 1;
    await Bun.sleep(5);
    return J({ content: Buffer.from(payload).toString("base64"), encoding: "base64", sha: shaB });
  });

  const [a, b] = await Promise.all([
    cli.getFileInfo(repo, ".kabiro/system.json", ref),
    cli.getFileInfo(repo, ".kabiro/system.json", ref),
  ]);
  const c = await cli.getFileInfo(repo, ".kabiro/system.json", ref);
  expect(a.content.length).toBe(size);
  expect(b.content).toBe(a.content);
  expect(c.content).toBe(a.content);
  expect(fetches).toBe(expectedCalls);
});

test("listPullRequestFiles normalizes status, truncates large patches, and handles 404", async () => {
  const largePatch = `+${"a".repeat(70_000)}`;
  const cli = mk(async (u) => {
    if (String(u).includes("/pulls/99/files")) return new Response("not found", { status: 404 });
    return J([
      {
        filename: "src/app.ts",
        status: "modified",
        additions: 10,
        deletions: 2,
        changes: 12,
        patch: "@@ -1,2 +1,3 @@\n+hello",
      },
      {
        filename: "src/new.ts",
        previous_filename: "src/old.ts",
        status: "renamed",
        additions: 0,
        deletions: 0,
        changes: 0,
        patch: largePatch,
      },
    ]);
  });

  const missing = await cli.listPullRequestFiles(repo, 99);
  expect(missing).toBeNull();

  const listed = await cli.listPullRequestFiles(repo, 7);
  expect(listed?.truncated).toBe(false);
  expect(listed?.files).toEqual([
    {
      filename: "src/app.ts",
      status: "modified",
      additions: 10,
      deletions: 2,
      changes: 12,
      patch: "@@ -1,2 +1,3 @@\n+hello",
      truncated: false,
    },
    {
      filename: "src/new.ts",
      previousFilename: "src/old.ts",
      status: "renamed",
      additions: 0,
      deletions: 0,
      changes: 0,
      patch: largePatch.slice(0, 64 * 1024),
      truncated: true,
    },
  ]);
});
