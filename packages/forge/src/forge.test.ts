import { expect, test } from "bun:test";
import { createForgejoClient, ForgeAmbiguousWriteError, ForgeConflictError } from "./forge";
import { gitBlobSha1 } from "./forge-setup";
import { ForgeMirrorWriteError } from "./mirrors";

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
const rule = (b: string, p?: string) => ({
  rule_name: b === "wrong-branch" ? "other" : "main",
  enable_push: b === "writable",
  ...(b === "omitted" ? {} : { protected_file_patterns: p ?? (b === "unprotected" ? "" : wf) }),
});
const runObj = (id: number, event = "pull_request", commit_sha = sha) => ({
  id,
  html_url: `http://forge/kabiro/fixture/actions/runs/${id}`,
  commit_sha,
  workflow_id: "kabiro-verification.yml",
  event,
  status: "waiting",
});

test("setup admission, file discovery, action runs, and verification jobs", async () => {
  const admit: [string, boolean][] = [
    [".kabiro/actor-template.json", true],
    [".kabiro/system.json", true],
    [wf, true],
    [".kabiro/images/work/Dockerfile", true],
    [".devcontainer/devcontainer.json", false],
    ["README.md", false],
    [".kabiro/images/../Dockerfile", false],
  ];
  for (const [path, ok] of admit) {
    let reads = 0;
    const cli = mk(async (_u, i) => {
      expect(i?.method ?? "GET").toBe("GET");
      reads++;
      throw new TypeError("r");
    });
    const req = {
      repository: repo,
      branch: "kabiro/setup",
      baseCommit: sha,
      files: [{ path, content: "{}" }],
      proposalID: "p",
    };
    const p = cli.applySetupFiles(req);
    await (ok ? expect(p).rejects.toThrow() : rej(p, ForgeConflictError));
    expect(reads).toBe(ok ? 1 : 0);
  }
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

test("branches, transport readback, local TypeErrors, and runner recovery", async () => {
  const bn = "kabiro/change-a";
  const okBr = { name: bn, headSha: sha };
  expect(await mk(async () => J(br(bn))).ensureBranch(repo, bn, sha)).toEqual(okBr);
  await rej(mk(async () => J(br(bn, shaB))).ensureBranch(repo, bn, sha), ForgeConflictError);
  let [c, t] = [0, 0];
  const c409 = mk(async (_u, i) =>
    ++c === 1 ? S(404) : i?.method === "POST" ? S(409) : J(br(bn)),
  );
  expect(await c409.ensureBranch(repo, bn, sha)).toEqual(okBr);
  await rej(mk(async () => (++t === 2 ? boom("timeout") : S(404))).ensureBranch(repo, bn, sha));

  const postRead = (rb: string, k: string, okVal: unknown, before404 = true) => {
    let [post, reads] = [false, 0];
    const client = mk(async (_u, i) => {
      if (i?.method === "POST") {
        post = true;
        return boom(k);
      }
      reads++;
      if (!post) return before404 ? S(404) : J(okVal);
      return rb === "absent" ? S(404) : rb === "unavailable" ? S(503) : J(okVal);
    });
    return { client, reads: () => reads };
  };
  for (const rb of ["exact", "absent", "unavailable"] as const) {
    const p = postRead(rb, "fetch", br(bn)).client.ensureBranch(repo, bn, sha);
    if (rb === "exact") expect(await p).toEqual(okBr);
    else await rej(p);
  }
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
  const cons = mk(async () => {
    const r = J({ id: 1, active: true, events: ["push"] });
    await r.json();
    return r;
  });
  await rej(cons.createPushHook(repo, "https://hook.invalid", "t", "main"), TypeError);

  const writes: unknown[] = [];
  const lost = mk(async (_u, i) => {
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
  expect(writes).toHaveLength(3);
  expect(writes[0]).toMatchObject({ auth_token: "imp" });

  const prArgs = {
    repository: repo,
    baseBranch: "main",
    headBranch: bn,
    expectedHeadSha: sha,
    title: "T",
    body: "B",
  };
  const prObj = {
    number: 1,
    html_url: "http://forge/kabiro/fixture/pulls/1",
    state: "open",
    merged: false,
    base: { ref: "main", sha },
    head: { ref: bn, sha },
  };
  const sfReq = {
    repository: repo,
    branch: "kabiro/setup",
    baseCommit: sha,
    files: [{ path: ".kabiro/system.json", content: "{}" }],
    proposalID: "p",
  };
  for (const k of ["fetch", "timeout"]) {
    await rej(postRead("unavailable", k, br("kabiro/setup"), false).client.applySetupFiles(sfReq));
    const rc503 = mk(async (_u, i) => (i?.method === "POST" ? boom(k) : S(503)));
    await rej(rc503.registerEphemeralRunner(repo, "r"));
    for (const rb of ["exact", "absent", "unavailable"] as const) {
      const x = postRead(rb, k, prObj);
      const p = x.client.ensurePullRequest(prArgs);
      if (rb === "exact")
        expect(await p).toMatchObject({ baseBranch: "main", headBranch: bn, headSha: sha });
      else await rej(p);
      expect(x.reads()).toBe(2);
    }
    for (const rb of ["exact", "unchanged", "unavailable"] as const) {
      let post = false;
      const mc = mk(async (_u, i) => {
        if (i?.method === "POST") {
          post = true;
          return boom(k);
        }
        return post && rb === "unavailable"
          ? S(503)
          : J(br("main", post && rb === "exact" ? shaB : sha));
      });
      const p = mc.mergeFastForward(repo, 1, shaB, "main");
      if (rb === "exact") expect(await p).toEqual({ name: "main", headSha: shaB });
      else await rej(p);
    }
  }
  const uuid = "00000000-0000-4000-8000-000000000001";
  const tok = "owned-runner-token-for-test";
  let regs = 0;
  const del: string[] = [];
  const rc = mk(async (u, i) => {
    if (i?.method === "POST") return ++regs === 1 ? boom() : J({ id: 3, uuid, token: tok });
    if (i?.method === "DELETE") {
      del.push(new URL(String(u)).pathname);
      return S(204);
    }
    return J(
      [
        { id: 1, name: "o" },
        { id: 2, name: "owned-runner" },
      ].map((r) => ({ ...r, uuid, ephemeral: true, status: "idle" })),
    );
  });
  expect(await rc.registerEphemeralRunner(repo, "owned-runner")).toEqual({
    id: 3,
    uuid,
    token: tok,
  });
  expect([regs, del]).toEqual([2, ["/api/v1/repos/kabiro/fixture/actions/runners/2"]]);
});

test("branch protection, initial workflow merge, and push mirrors", async () => {
  for (const path of ["existing", "created", "recovered"] as const) {
    const E = path === "recovered" ? ForgeAmbiguousWriteError : ForgeConflictError;
    const runP = (res: unknown, pw?: boolean, want?: string) => {
      let [r, w] = [0, 0];
      const cli = mk(async (_u, i) => {
        if (i?.method === "POST") {
          w++;
          if (want !== undefined)
            expect(JSON.parse(String(i.body)).protected_file_patterns).toBe(want);
          if (path === "recovered") return boom();
        } else if (++r === 1 && path !== "existing") return S(404);
        return J(res);
      });
      return { p: cli.ensureDefaultBranchProtection(repo, "main", pw), w: () => w };
    };
    for (const b of ["wrong-branch", "writable", "omitted", "unprotected"]) {
      const x = runP(rule(b));
      await rej(x.p, E);
      expect(x.w()).toBe(path === "existing" ? 0 : 1);
    }
    for (const pw of [false, true]) {
      const v = {
        rule_name: "main",
        enable_push: false,
        protected_file_patterns: pw ? `secrets/**;${wf}` : "",
      };
      const x = runP(v, pw, pw ? wf : "");
      expect(await x.p).toEqual(v);
      expect(x.w()).toBe(path === "existing" ? 0 : 1);
    }
    await rej(runP({ rule_name: "other", enable_push: false }, false).p, E);
    await rej(runP({ rule_name: "main", enable_push: true }, false).p, E);
  }
  for (const rb of ["absent", "unavailable", "lost"]) {
    let w = false;
    const cli = mk(async (_u, i) => {
      if (i?.method === "POST") {
        w = true;
        return boom();
      }
      return !w || rb === "absent" ? S(404) : rb === "lost" ? boom() : S(503);
    });
    await rej(cli.ensureDefaultBranchProtection(repo, "main"));
  }
  let r0 = 0;
  const dup = mk(async (_u, i) =>
    i?.method === "POST" ? J({ message: "x" }, 403) : ++r0 === 1 ? S(404) : J(rule("ok")),
  );
  expect(await dup.ensureDefaultBranchProtection(repo, "main")).toMatchObject({
    rule_name: "main",
    enable_push: false,
  });
  for (const b of ["absent", "writable", "wrong-branch", "unprotected"]) {
    let r = 0;
    const cli = mk(async (_u, i) =>
      i?.method === "POST" ? S(403) : ++r === 1 || b === "absent" ? S(404) : J(rule(b)),
    );
    await expect(cli.ensureDefaultBranchProtection(repo, "main")).rejects.toThrow("403");
  }

  for (const failM of [false, true]) {
    let [head, pat] = [sha, `${wf};secrets/**`];
    const upd: string[] = [];
    const cli = mk(async (u, i) => {
      const p = new URL(String(u)).pathname;
      if (p.endsWith("/branches/main")) return J(br("main", head));
      if (p.includes("/contents/")) return S(404);
      if (p.endsWith("/branch_protections/main")) {
        if (i?.method === "PATCH") {
          pat = JSON.parse(String(i.body)).protected_file_patterns;
          upd.push(pat);
        }
        return J({ rule_name: "main", enable_push: false, protected_file_patterns: pat });
      }
      expect(pat).toBe("secrets/**");
      if (failM) return S(409);
      head = shaB;
      return S(204);
    });
    const m = cli.mergeInitialSetupWorkflow(repo, 1, shaB, "main", sha);
    if (failM) await expect(m).rejects.toThrow("409");
    else expect((await m)?.headSha).toBe(shaB);
    expect(upd).toEqual(["secrets/**", `secrets/**;${wf}`]);
  }
  let [head, asked] = [sha, 0];
  const retry = mk(async (u) => {
    if (String(u).endsWith("/branches/main")) return J(br("main", head));
    if (++asked < 3) return J("try again", 405);
    head = shaB;
    return S(204);
  });
  expect((await retry.mergeFastForward(repo, 1, shaB, "main"))?.headSha).toBe(shaB);
  expect(asked).toBe(3);
  for (const b of ["existing-workflow", "changed-main", "writable-main"]) {
    const cli = mk(async (u, i) => {
      expect(i?.method ?? "GET").toBe("GET");
      const p = new URL(String(u)).pathname;
      if (p.endsWith("/branches/main"))
        return J(br("main", b === "changed-main" ? "c".repeat(40) : sha));
      if (p.includes("/contents/"))
        return b === "existing-workflow"
          ? J({ content: Buffer.from("x").toString("base64"), sha })
          : S(404);
      return J({ rule_name: "main", enable_push: true, protected_file_patterns: wf });
    });
    await expect(cli.mergeInitialSetupWorkflow(repo, 1, shaB, "main", sha)).rejects.toThrow();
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
  {
    name: "exact match verifies via local git blob SHA-1 with zero getFile readbacks",
    before: [
      { path: "README.md", sha: gitBlobSha1("# app\n") },
      { path: "src/index.ts", sha: gitBlobSha1("export const ok = true;\n") },
    ],
    afterExtra: [
      { path: ".kabiro/system.json", sha: gitBlobSha1('{"name":"app"}') },
      { path: ".kabiro/actor-template.json", sha: gitBlobSha1('{"image":"bun"}') },
    ],
    expectedError: null,
  },
  {
    name: "detects setup content SHA-1 mismatch without getFile readbacks",
    before: [{ path: "README.md", sha: gitBlobSha1("# app\n") }],
    afterExtra: [
      { path: ".kabiro/system.json", sha: gitBlobSha1('{"tampered":true}') },
      { path: ".kabiro/actor-template.json", sha: gitBlobSha1('{"image":"bun"}') },
    ],
    expectedError: "Setup commit differs from the confirmed proposal",
  },
  {
    name: "detects outside source modification via O(N) Map lookup",
    before: [{ path: "README.md", sha: gitBlobSha1("# app\n") }],
    afterOverride: [{ path: "README.md", sha: gitBlobSha1("# changed\n") }],
    afterExtra: [
      { path: ".kabiro/system.json", sha: gitBlobSha1('{"name":"app"}') },
      { path: ".kabiro/actor-template.json", sha: gitBlobSha1('{"image":"bun"}') },
    ],
    expectedError: "Setup changed source outside its confirmed file set",
  },
  {
    name: "rejects overwriting an existing file",
    before: [
      { path: "README.md", sha: gitBlobSha1("# app\n") },
      { path: ".kabiro/system.json", sha: gitBlobSha1("{}") },
    ],
    afterExtra: [{ path: ".kabiro/actor-template.json", sha: gitBlobSha1('{"image":"bun"}') }],
    expectedError: "Setup would overwrite existing source",
  },
])(
  "applySetupFiles verification: $name",
  async ({ before, afterOverride, afterExtra, expectedError }) => {
    expect(gitBlobSha1("")).toBe("e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    expect(gitBlobSha1(new TextEncoder().encode("hello\n"))).toBe(
      "ce013625030ba8dba906f756967f9e9ca394464a",
    );
    const contentGets: string[] = [];
    let head = sha;
    const beforeEntries = before.map((e) => ({ ...e, type: "blob", size: 8 }));
    const afterEntries = [...(afterOverride ?? before), ...afterExtra].map((e) => ({
      ...e,
      type: "blob",
      size: 8,
    }));
    const cli = mk(async (u, i) => {
      const method = i?.method ?? "GET";
      const p = new URL(String(u)).pathname;
      if (p.endsWith("/branches/kabiro%2Fsetup")) return J(br("kabiro/setup", head));
      if (p.endsWith("/contents") && method === "POST") {
        head = shaB;
        return J({ commit: { sha: shaB } });
      }
      if (p.includes("/contents/") && method === "GET") {
        contentGets.push(p);
        return S(500);
      }
      if (p.endsWith(`/git/commits/${shaB}`)) return J({ parents: [{ sha }] });
      if (p.endsWith(`/git/trees/${sha}`))
        return J({ tree: beforeEntries, total_count: beforeEntries.length, truncated: false });
      if (p.endsWith(`/git/trees/${shaB}`))
        return J({ tree: afterEntries, total_count: afterEntries.length, truncated: false });
      return S(404);
    });
    const call = cli.applySetupFiles({
      repository: repo,
      branch: "kabiro/setup",
      baseCommit: sha,
      files: [
        { path: ".kabiro/system.json", content: '{"name":"app"}' },
        { path: ".kabiro/actor-template.json", content: '{"image":"bun"}' },
      ],
      proposalID: "prop-1",
    });
    if (expectedError) {
      await expect(call).rejects.toBeInstanceOf(ForgeConflictError);
      await expect(call).rejects.toThrow(expectedError);
    } else {
      expect(await call).toBe(shaB);
    }
    expect(contentGets).toEqual([]);
  },
);

test.each([
  {
    name: "immutable 40-char lowercase SHA hits shared LRU cache",
    ref: sha,
    failFirst: false,
    primeOptional404: false,
    expectedFetches: 1,
    expectedSecond: "v1",
  },
  {
    name: "mutable branch ref bypasses cache",
    ref: "main",
    failFirst: false,
    primeOptional404: false,
    expectedFetches: 2,
    expectedSecond: "v2",
  },
  {
    name: "uppercase 40-char ref bypasses cache",
    ref: "A".repeat(40),
    failFirst: false,
    primeOptional404: false,
    expectedFetches: 2,
    expectedSecond: "v2",
  },
  {
    name: "transient error on immutable SHA is never cached",
    ref: shaB,
    failFirst: true,
    primeOptional404: false,
    expectedFetches: 2,
    expectedSecond: "v2",
  },
  {
    name: "cached optional 404 null does not return null from getFile",
    ref: "c".repeat(40),
    failFirst: false,
    primeOptional404: true,
    expectedFetches: 2,
    expectedSecond: null,
  },
])(
  "getFile caching: $name",
  async ({ ref, failFirst, primeOptional404, expectedFetches, expectedSecond }) => {
    let fetches = 0;
    const cli = mk(async () => {
      fetches += 1;
      if (primeOptional404) return S(404);
      if (failFirst && fetches === 1) return S(500);
      return J({
        content: Buffer.from(`v${fetches}`).toString("base64"),
        encoding: "base64",
        sha: gitBlobSha1(`v${fetches}`),
      });
    });
    if (primeOptional404) {
      expect(await cli.getOptionalFile(repo, "README.md", ref)).toBeNull();
      await expect(cli.getFile(repo, "README.md", ref)).rejects.toThrow("404");
      expect(fetches).toBe(expectedFetches);
      return;
    }
    if (failFirst) {
      await expect(cli.getFile(repo, "README.md", ref)).rejects.toThrow("500");
    } else {
      expect(await cli.getFile(repo, "README.md", ref)).toBe("v1");
    }
    expect(await cli.getFile(repo, "README.md", ref)).toBe(expectedSecond);
    if (expectedFetches === 1) {
      expect(await cli.getOptionalFile(repo, "README.md", ref)).toBe(expectedSecond);
    }
    expect(fetches).toBe(expectedFetches);
  },
);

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
    let [head, merges, branchGets] = [sha, 0, 0];
    const cli = mk(async (u) => {
      if (String(u).endsWith("/branches/main")) {
        branchGets += 1;
        return J(br("main", head));
      }
      if (++merges <= failures) return J("computing mergeability", 405);
      head = shaB;
      return S(204);
    });
    expect((await cli.mergeFastForward(repo, 7, shaB, "main"))?.headSha).toBe(shaB);
    expect(delays).toEqual([...expectedDelays]);
    expect(merges).toBe(failures + 1);
    expect(branchGets).toBe(2);
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test("mergeInitialSetupWorkflow skips redundant pre-merge getBranch GET", async () => {
  let [head, pat, branchGets] = [sha, `${wf};secrets/**`, 0];
  const cli = mk(async (u, i) => {
    const p = new URL(String(u)).pathname;
    if (p.endsWith("/branches/main")) {
      branchGets += 1;
      return J(br("main", head));
    }
    if (p.includes("/contents/")) return S(404);
    if (p.endsWith("/branch_protections/main")) {
      if (i?.method === "PATCH") pat = JSON.parse(String(i.body)).protected_file_patterns;
      return J({ rule_name: "main", enable_push: false, protected_file_patterns: pat });
    }
    head = shaB;
    return S(204);
  });
  expect((await cli.mergeInitialSetupWorkflow(repo, 1, shaB, "main", sha))?.headSha).toBe(shaB);
  expect(branchGets).toBe(2);
});
