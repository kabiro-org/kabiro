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
const sha = "a".repeat(40);
const shaB = "b".repeat(40);
const wf = ".forgejo/workflows/kabiro-verification.yml";
const J = (v: unknown, status = 200) => Response.json(v, { status });
const S = (status: number) => new Response(null, { status });
const b64 = (s: string) => Buffer.from(s).toString("base64");
const br = (name: string, id = sha) => ({ name, commit: { id } });
const mk = (fetch: ForgeFetch) =>
  createForgejoClient({ apiURL: "http://forge/api/v1/", token: "owned-user", fetch });
const boom = (k = "fetch"): never => {
  throw k === "fetch" ? new TypeError("fetch failed") : new DOMException("timeout", "TimeoutError");
};
const rej = (p: Promise<unknown>, E: new (...a: never[]) => Error = ForgeHttpError) =>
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

  await expect(
    mk(async () => J({ tree: [f("README.md")], truncated: true })).listFiles(repo, sha),
  ).rejects.toThrow("exceeds its bound");
  await expect(
    mk(async () => J({ tree: [f("README.md")], total_count: 2, truncated: false })).listFiles(
      repo,
      sha,
    ),
  ).rejects.toThrow("incomplete");

  const runsC = mk(async (u) => {
    const sp = new URL(String(u)).searchParams;
    expect([sp.get("head_sha"), sp.get("limit")]).toEqual([sha, "20"]);
    return J({
      workflow_runs: sp.has("event")
        ? []
        : [runObj(2), runObj(3, "push"), runObj(4, "pull_request", shaB)],
    });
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

test("branches, transient write classification, and local TypeErrors", async () => {
  const bn = "kabiro/change-a";
  const okBr = { name: bn, headSha: sha };
  expect(await mk(async () => J(br(bn))).ensureBranch(repo, bn, sha)).toEqual(okBr);
  await rej(mk(async () => J(br(bn, shaB))).ensureBranch(repo, bn, sha), ForgeConflictError);
  let c = 0;
  expect(
    await mk(async (_u, i) =>
      ++c === 1 ? S(404) : i?.method === "POST" ? S(409) : J(br(bn)),
    ).ensureBranch(repo, bn, sha),
  ).toEqual(okBr);

  let calls = 0;
  const cnt = mk(async () => {
    calls++;
    return J({});
  });
  await rej(
    cnt.createPushHook({ ...repo, owner: ".." }, "https://hook.invalid", "t", "main"),
    TypeError,
  );
  await rej(
    cnt.createSetupFiles({
      repository: repo,
      branch: "main",
      setupID: "s",
      files: [{ path: "README.md", content: {} as string }],
    }),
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
  await rej(lost.protectBranch({ repository: repo, branch: "main", protectedFiles: wf }));
  expect(writes).toHaveLength(7);
  expect(writes[0]).toMatchObject({ auth_token: "imp" });

  for (const k of ["fetch", "timeout"] as const) {
    const err = await mk(async (_u, i) => (i?.method === "POST" ? boom(k) : J(br("main", sha))))
      .mergeFastForward(repo, 1, shaB, "main")
      .catch((e) => e);
    expect(isTransientForgeError(err)).toBe(true);
  }
  expect(isTransientForgeError(new ForgeHttpError(422))).toBe(false);
  expect(isTransientForgeError(new ForgeHttpError(503))).toBe(true);
});

test("unified protectBranch and push mirrors", async () => {
  for (const mode of ["created", "updated"] as const) {
    for (const pw of [false, true]) {
      const methods: string[] = [];
      let sent: unknown;
      const cli = mk(async (_u, i) => {
        const method = i?.method ?? "GET";
        methods.push(method);
        if (method === "GET") return mode === "created" ? S(404) : J({});
        sent = JSON.parse(String(i?.body));
        return J(sent);
      });
      await cli.protectBranch({ repository: repo, branch: "main", protectedFiles: pw ? wf : "" });
      expect(methods).toEqual(["GET", mode === "created" ? "POST" : "PATCH"]);
      expect(sent).toMatchObject({
        rule_name: "main",
        enable_push: false,
        protected_file_patterns: pw ? wf : "",
      });
    }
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
    return J(
      p1
        ? Array.from({ length: 50 }, (_, n) => ({
            ...nat,
            remote_name: `m_${n}`,
            last_update: "0001-01-01T00:00:00Z",
          }))
        : [],
    );
  }).pushMirrors;
  const list = await pm2.list(repo);
  expect([list.length, list[0]?.lastAttempt]).toEqual([50, null]);
  await rej(
    pm2.create(repo, { targetURL: "https://github.com/a/b", username: "u", token: "s" }),
    ForgeHttpError,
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
      return ++merges <= failures ? J("computing mergeability", 405) : S(204);
    });
    expect((await cli.mergeFastForward(repo, 7, shaB, "main"))?.headSha).toBe(shaB);
    expect(delays).toEqual([...expectedDelays]);
    expect([merges, branchGets]).toEqual([failures + 1, 1]);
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
    if (p.includes("/git/trees/"))
      return tree404
        ? S(404)
        : J({
            tree: [{ path: "existing.txt", type: "blob", sha, size: 5 }],
            total_count: 1,
            truncated: false,
          });
    if (p.endsWith("/contents") && method === "POST") {
      postedBody = JSON.parse(String(i?.body));
      return J({ commit: { sha: shaB } });
    }
    return S(500);
  });
  expect(
    await cli.upsertFiles({
      repository: repo,
      branch: "kabiro/agent",
      message: "sync files",
      files: [
        { path: "existing.txt", content: "updated" },
        { path: "new.txt", content: "created" },
      ],
    }),
  ).toEqual({ commitSha: shaB });
  expect(requests).toEqual([
    "GET /api/v1/repos/kabiro/fixture/git/trees/kabiro%2Fagent",
    "POST /api/v1/repos/kabiro/fixture/contents",
  ]);
  expect(postedBody).toEqual({
    branch: "kabiro/agent",
    message: "sync files",
    files: [
      tree404
        ? { operation: "create", path: "existing.txt", content: b64("updated") }
        : { operation: "update", path: "existing.txt", sha, content: b64("updated") },
      { operation: "create", path: "new.txt", content: b64("created") },
    ],
  });
});

test("releases.revokeMachine parallelizes DELETEs and manifest resolves OCI digest", async () => {
  const events: string[] = [];
  let [inFlightDeletes, maxConcurrentDeletes] = [0, 0];
  const releases = createForgejoReleases({
    apiURL: "https://forge.invalid/api/v1/",
    token: "tok",
    adminToken: "admin-tok",
    fetch: (async (u: URL | RequestInfo, i?: RequestInit) => {
      const url = new URL(String(u));
      const method = i?.method ?? "GET";
      if (method === "DELETE") {
        maxConcurrentDeletes = Math.max(maxConcurrentDeletes, ++inFlightDeletes);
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
      if (url.pathname.startsWith("/v2/") && url.pathname.includes("/manifests/"))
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
      return S(404);
    }) as unknown as typeof fetch,
  });

  expect(await releases.manifest("org", "app", "1.0.0", "bot", "pat")).toEqual({
    digest: `sha256:${"d".repeat(64)}`,
    helm: false,
  });
  await releases.revokeMachine(repo, "org", "bot");
  expect(maxConcurrentDeletes).toBe(2);
  expect(events.at(-1)).toBe("PATCH /api/v1/admin/users/bot");
});

test("getDefaultBranchCached coalesces concurrent reads without stale TTL caching", async () => {
  let [head, repoGets, branchGets] = [sha, 0, 0];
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
    if (p.includes("/git/trees/")) return J({ tree: [], total_count: 0, truncated: false });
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
  expect([first, second, repoGets, branchGets]).toEqual([
    { name: "main", headSha: sha },
    { name: "main", headSha: sha },
    1,
    1,
  ]);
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
  { name: "commit SHA caches 70 KiB file cleanly", ref: sha, size: 70_000, expectedCalls: 1 },
  {
    name: "commit SHA skips caching files above 512 KiB",
    ref: sha,
    size: 550_000,
    expectedCalls: 2,
  },
])("getFileInfo commit-pinned LRU cache: $name", async ({ ref, size, expectedCalls }) => {
  let fetches = 0;
  const cli = mk(async () => {
    fetches += 1;
    await Bun.sleep(5);
    return J({ content: b64("x".repeat(size)), encoding: "base64", sha: shaB });
  });
  const [a, b] = await Promise.all([
    cli.getFileInfo(repo, ".kabiro/system.json", ref),
    cli.getFileInfo(repo, ".kabiro/system.json", ref),
  ]);
  const c = await cli.getFileInfo(repo, ".kabiro/system.json", ref);
  expect([a.content.length, b.content, c.content, fetches]).toEqual([
    size,
    a.content,
    a.content,
    expectedCalls,
  ]);
});

test("forge transport negotiates ETag 304 Not Modified and clears ETag cache on mutations", async () => {
  let [responses200, responses304] = [0, 0];
  let etag = '"v1"';
  let head = sha;
  const cli = mk(async (u, init) => {
    const p = new URL(String(u)).pathname;
    const method = init?.method ?? "GET";
    if (method === "POST") {
      etag = '"v2"';
      head = shaB;
      return J({ commit: { sha: shaB } });
    }
    const inm = new Headers(init?.headers).get("if-none-match");
    if (inm === etag) {
      responses304++;
      return new Response(null, { status: 304, headers: { etag } });
    }
    if (p.includes("/branches/main")) {
      responses200++;
      return new Response(JSON.stringify({ name: "main", commit: { id: head } }), {
        headers: { "content-type": "application/json", etag },
      });
    }
    return S(404);
  });
  expect(await cli.getBranch(repo, "main")).toEqual({ name: "main", headSha: sha });
  expect(await cli.getBranch(repo, "main")).toEqual({ name: "main", headSha: sha });
  expect([responses200, responses304]).toEqual([1, 1]);
  await cli.upsertFiles({
    repository: repo,
    branch: "main",
    message: "bump",
    files: [{ path: "a.txt", content: "hi" }],
  });
  expect(await cli.getBranch(repo, "main")).toEqual({ name: "main", headSha: shaB });
  expect([responses200, responses304]).toEqual([2, 1]);
});

test("listPullRequestFiles normalizes status, truncates large patches, and handles 404", async () => {
  const largePatch = `+${"a".repeat(70_000)}`;
  const cli = mk(async (u) =>
    String(u).includes("/pulls/99/files")
      ? new Response("not found", { status: 404 })
      : J([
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
        ]),
  );

  expect(await cli.listPullRequestFiles(repo, 99)).toBeNull();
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
