import { expect, test } from "bun:test";
import { fixtureValue } from "../../../test/fixtures/value";
import {
  forgeBinding,
  forgeRepositoryBindingMatrix,
} from "../../../test/support/forge-repository-binding";
import { createForgejoAccess, forgeUsername } from "./access";
import { createForgejoReleases, type PublicationRun } from "./releases";
import { boundForgeRepositoryFromURL, forgeRepositoryFromURL } from "./repository";

type AccFetch = NonNullable<Parameters<typeof createForgejoAccess>[0]["fetch"]>;
const mkAcc = (fetch: AccFetch) =>
  createForgejoAccess({ apiURL: "https://forge.invalid/api/v1/", token: "owned-admin", fetch });

test("access grants, branch protection, releases attestation, and repository binding", async () => {
  const id = crypto.randomUUID();
  const user = forgeUsername(id);
  const repos = Array.from({ length: 75 }, (_, i) => ({
    name: `r-${i}`,
    private: true,
    owner: { login: "o" },
  }));
  const removed: string[] = [];
  const uObj = {
    id: 2,
    login: user,
    login_name: id,
    source_id: 1,
    active: true,
    prohibit_login: false,
    is_admin: false,
    restricted: true,
  };
  await mkAcc(async (u, init) => {
    const url = new URL(String(u));
    const p = url.pathname;
    if (p.endsWith(`/users/${user}`)) return Response.json(uObj);
    if (p.endsWith("/orgs")) return Response.json([]);
    if (p.endsWith("/repos/search")) {
      const off = (Number(url.searchParams.get("page")) - 1) * 50;
      return Response.json({ data: repos.slice(off, off + 50) });
    }
    if (init?.method === "DELETE") {
      const name = fixtureValue(p.split("/")[4], "repo");
      removed.push(name);
      repos.splice(
        repos.findIndex((r) => r.name === name),
        1,
      );
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 404 });
  }).removeAlternativeGrants(id);
  expect([removed.length, repos.length]).toEqual([75, 0]);

  const wf = ".forgejo/workflows/kabiro-verification.yml";
  const base = {
    rule_name: "main",
    enable_push: false,
    enable_push_whitelist: false,
    push_whitelist_usernames: [],
    push_whitelist_teams: [],
    push_whitelist_deploy_keys: false,
    enable_merge_whitelist: true,
    merge_whitelist_usernames: ["kabiro"],
    merge_whitelist_teams: [],
    apply_to_admins: true,
  };
  const runProt = async (
    path: "created" | "updated" | "recovered",
    pf: string | undefined,
    obs: unknown,
    ok: boolean,
  ) => {
    let written = false;
    const adapter = mkAcc(async (_u, init) => {
      if (init?.method !== "GET") {
        const body = JSON.parse(String(init?.body));
        expect(body.protected_file_patterns).toBe(pf);
        if (pf === undefined) expect(body).not.toHaveProperty("protected_file_patterns");
        written = true;
        if (path === "recovered") throw new TypeError("fetch failed");
        return Response.json(obs);
      }
      return !written && path === "created"
        ? new Response(null, { status: 404 })
        : Response.json(obs);
    });
    const req = {
      owner: "kabiro",
      repository: "fixture",
      branch: "main",
      writers: [] as string[],
      merger: "kabiro",
      ...(pf === undefined ? {} : { protectedFiles: pf }),
    };
    if (ok) await adapter.protectBranch(req);
    else
      await expect(adapter.protectBranch(req)).rejects.toThrow(
        path === "recovered"
          ? "Forge request reply is unavailable"
          : "protection was not confirmed",
      );
    expect(written).toBe(true);
  };
  for (const path of ["created", "updated", "recovered"] as const) {
    const bads: [string, unknown][] = [
      [wf, base],
      [wf, { ...base, protected_file_patterns: "" }],
      [wf, { ...base, protected_file_patterns: "secrets/**" }],
      [`${wf};secrets/**`, { ...base, protected_file_patterns: wf }],
    ];
    for (const [pf, obs] of bads) await runProt(path, pf, obs, false);
    for (const pf of [undefined, "", wf])
      await runProt(path, pf, { ...base, protected_file_patterns: pf ?? "secrets/**" }, true);
  }

  const exp: PublicationRun = {
    id: 51,
    index_in_repo: 7,
    commit_sha: "a".repeat(40),
    event: "workflow_dispatch",
    event_payload: "{}",
    workflow_id: "kabiro-release.yml",
    status: "running",
    html_url: "https://forge.example/actions/runs/7",
    trigger_user: { login: "kabiro" },
  };
  const repo = { owner: "kabiro", name: "project" };
  const mkRel = (f: (u: RequestInfo | URL) => Promise<Response>) =>
    createForgejoReleases({
      apiURL: "https://forge.example/api/v1/",
      token: "t",
      fetch: f as typeof globalThis.fetch,
    });
  let [rn, hs] = [8, exp.commit_sha];
  const rel = mkRel(async (u) => {
    if (new URL(String(u)).pathname.endsWith("/runners/jobs"))
      return Response.json([
        {
          id: 81,
          handle: "h",
          name: "publish",
          task_id: 18,
          runs_on: ["kabiro-publication"],
          status: "running",
        },
      ]);
    return Response.json({
      workflow_runs: [
        {
          id: 18,
          run_number: rn,
          head_sha: hs,
          event: "workflow_dispatch",
          workflow_id: exp.workflow_id,
          status: "running",
        },
      ],
    });
  });
  expect(await rel.attestTask(repo, "h", exp)).toBe(false);
  [rn, hs] = [7, "b".repeat(40)];
  expect(await rel.attestTask(repo, "h", exp)).toBe(false);
  hs = exp.commit_sha;
  expect([await rel.attestTask(repo, "h", exp), await rel.attestTask(repo, "wrong", exp)]).toEqual([
    true,
    false,
  ]);
  const norm = mkRel(async () =>
    Response.json({ ...exp, event: "", trigger_event: "workflow_dispatch" }),
  );
  expect((await norm.run(repo, 51))?.event).toBe("workflow_dispatch");

  const bind = boundForgeRepositoryFromURL;
  const { accepted, malformed } = forgeRepositoryBindingMatrix();
  for (const { url, repository } of accepted) expect(bind(url, forgeBinding)).toEqual(repository);
  for (const url of malformed) {
    const err = new RangeError("Owned binding rejected");
    expect(() => bind(url, forgeBinding, () => err)).toThrow(err);
  }
  const okRepo = { owner: "kabiro", name: "repo" };
  for (const apiURL of ["http://forge.example/api/v1/", "https://forge.example/api/v1/"]) {
    const o = new URL(apiURL).origin;
    const b = { apiURL, owner: "kabiro" };
    const p = apiURL.startsWith("https:") ? 443 : 80;
    for (const url of [
      `${o}/kabiro/repo.git`,
      `${o.replace("forge.example", "FORGE.EXAMPLE")}/kabiro/repo.git`,
      `${o}:${p}/kabiro/repo.git`,
    ])
      expect(bind(url, b)).toEqual(okRepo);
    expect(() => bind("https://unconfigured.example/kabiro/repo.git", b)).toThrow(
      "configured forge",
    );
  }
  expect(() =>
    bind("https://git.native.test/owned/repo.git", { ...forgeBinding, apiURL: "malformed" }),
  ).toThrow("configured forge");
  for (const [apiURL, publicURL] of [
    ["https://private.example/api/v1/", "http://public.example:8080"],
    ["https://[::1]:3000/api/v1/", "https://bücher.example"],
  ] as const)
    for (const o of [new URL(apiURL).origin, new URL(publicURL).origin])
      expect(bind(`${o}/kabiro/repo.git`, { apiURL, publicURL, owner: "kabiro" })).toEqual(okRepo);
  expect([
    forgeRepositoryFromURL("https://forge.example/acme/site.git"),
    forgeRepositoryFromURL("https://forge.example/git/acme/site/"),
  ]).toEqual([
    { owner: "acme", name: "site" },
    { owner: "acme", name: "site" },
  ]);
  expect(() => forgeRepositoryFromURL("https://forge.example/site")).toThrow("Forge repository");
  expect(() =>
    forgeRepositoryFromURL("https://forge.example/", () => new RangeError("custom")),
  ).toThrow("custom");
});
