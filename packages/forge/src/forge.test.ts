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
const br = (name: string, id = sha) => ({ name, commit: { id } });
const mk = (fetch: ForgeFetch) =>
  createForgejoClient({ apiURL: "http://forge/api/v1/", token: "owned-user", fetch });
test.each([false, true])("PR diff streaming cancels oversized fallback (%s)", async (oversized) => {
  let cancelled = false;
  let reads = 0;
  const client = mk(async (u) => {
    if (!String(u).endsWith(".diff"))
      return J([{ filename: "a.txt", additions: 1, deletions: 0, changes: 1 }]);
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          reads++;
          if (oversized) controller.enqueue(new Uint8Array(1024 * 1024));
          else {
            controller.enqueue(
              new TextEncoder().encode(
                "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -0,0 +1 @@\n+hello\n",
              ),
            );
            controller.close();
          }
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  });
  const result = await client.listPullRequestFiles(repo, 1);
  expect(cancelled).toBe(oversized);
  expect(reads).toBeLessThanOrEqual(6);
  expect(result?.files[0]?.patch.includes("+hello")).toBe(!oversized);
});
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
  const forgejoPaged = mk(async (u) => {
    const p = Number(new URL(String(u)).searchParams.get("page"));
    const paths = ["README.md", "apps/web/index.ts", "packages/ui/button.ts"];
    return J({ tree: [f(paths[p - 1] ?? "")], total_count: 3, truncated: true });
  });
  expect((await forgejoPaged.listFiles(repo, sha)).map((e) => e.path)).toEqual([
    "README.md",
    "apps/web/index.ts",
    "packages/ui/button.ts",
  ]);
  await expect(
    mk(async () => J({ tree: [f("a")], truncated: true })).listFiles(repo, sha),
  ).rejects.toThrow("exceeds its bound");
  await expect(
    mk(async () => J({ tree: [f("a")], total_count: 2, truncated: false })).listFiles(repo, sha),
  ).rejects.toThrow("incomplete");

  expect(
    await mk(async () => J({ workflow_runs: [runObj(2), runObj(3, "push")] })).listActionRuns(
      repo,
      sha,
    ),
  ).toMatchObject([{ id: 2 }]);
  const job = (handle: string, status = "waiting") => ({
    run_id: 4,
    handle,
    runs_on: ["kabiro-verification"],
    status,
  });
  expect(await mk(async () => J([job("h1")])).verificationJobHandle(repo, 4)).toBe("h1");
  await expect(mk(async () => J([])).verificationJobHandle(repo, 4)).rejects.toThrow();

  const bn = "kabiro/change-a";
  expect(await mk(async () => J(br(bn))).ensureBranch(repo, bn, sha)).toEqual({
    name: bn,
    headSha: sha,
  });
  await expect(mk(async () => J(br(bn, shaB))).ensureBranch(repo, bn, sha)).rejects.toBeInstanceOf(
    ForgeConflictError,
  );
  expect(
    await mk(async (_u, i) => (i?.method === "POST" ? S(409) : J(br(bn)))).ensureBranch(
      repo,
      bn,
      sha,
    ),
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

test.each([
  { ancestor: sha, contained: true },
  { ancestor: shaB, contained: false },
  { ancestor: null, contained: false },
])("containsCommit uses Forgejo's merge base: $ancestor", async ({ ancestor, contained }) => {
  const client = mk(async (url) => {
    expect(String(url)).toContain(`/compare/${sha}...main`);
    return J({ merge_base_commit: ancestor ? { sha: ancestor } : null });
  });
  expect(await client.containsCommit(repo, "main", sha)).toBe(contained);
});

test("mergeFastForward, releases, and PR files", async () => {
  const cli = mk(async (u) => (String(u).endsWith("/branches/main") ? J(br("main", sha)) : S(204)));
  expect((await cli.mergeFastForward(repo, 7, shaB, "main"))?.headSha).toBe(shaB);

  let [inFlight, maxC] = [0, 0];
  const releases = createForgejoReleases({
    apiURL: "https://forge.invalid/api/v1/",
    token: "t",
    adminToken: "a",
    fetch: (async (_u: URL | RequestInfo, i?: RequestInit) => {
      const m = i?.method ?? "GET";
      if (m === "DELETE") {
        maxC = Math.max(maxC, ++inFlight);
        await Bun.sleep(10);
        inFlight--;
        return S(204);
      }
      if (m === "PATCH") return S(200);
      return S(204);
    }) as unknown as typeof fetch,
  });
  await releases.revokeMachine("o", "b");
  expect(maxC).toBe(1);

  const big = `+${"a".repeat(70_000)}`;
  const prCli = mk(async (u) =>
    String(u).includes("/99/")
      ? S(404)
      : J([{ filename: "b.ts", previous_filename: "a.ts", status: "renamed", patch: big }]),
  );
  expect(await prCli.listPullRequestFiles(repo, 99)).toBeNull();
  const listed = await prCli.listPullRequestFiles(repo, 7);
  expect([
    listed?.files[0]?.previousFilename,
    listed?.files[0]?.truncated,
    listed?.files[0]?.patch.length,
  ]).toEqual(["a.ts", true, 64 * 1024]);
});
