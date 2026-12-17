import { expect, test } from "bun:test";
import { fixtureValue } from "../../../test/fixtures/value";
import {
  forgeBinding,
  forgeRepositoryBindingMatrix,
} from "../../../test/fixtures/forge-repository-binding";
import { createForgejoAccess, forgeUsername } from "./access";
import { createForgejoReleases, type PublicationRun } from "./releases";
import { boundForgeRepositoryFromURL, forgeRepositoryFromURL } from "./repository";

type AccFetch = NonNullable<Parameters<typeof createForgejoAccess>[0]["fetch"]>;
const mkAcc = (fetch: AccFetch) =>
  createForgejoAccess({ apiURL: "https://forge.invalid/api/v1/", token: "owned-admin", fetch });

test("access grants, branch protection, releases, and repository binding", async () => {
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
  for (const mode of ["created", "updated"] as const) {
    for (const pf of [undefined, "", wf]) {
      const methods: string[] = [];
      const adapter = mkAcc(async (_u, init) => {
        const method = init?.method ?? "GET";
        methods.push(method);
        if (method === "GET") {
          return mode === "created" ? new Response(null, { status: 404 }) : Response.json({});
        }
        const body = JSON.parse(String(init?.body));
        expect(body.protected_file_patterns).toBe(pf);
        if (pf === undefined) expect(body).not.toHaveProperty("protected_file_patterns");
        return Response.json(body);
      });
      await adapter.protectBranch({
        owner: "kabiro",
        repository: "fixture",
        branch: "main",
        writers: [],
        merger: "kabiro",
        ...(pf === undefined ? {} : { protectedFiles: pf }),
      });
      expect(methods).toEqual(["GET", mode === "created" ? "POST" : "PATCH"]);
    }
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
  const rel = mkRel(async () =>
    Response.json([
      {
        id: 81,
        handle: "h",
        name: "publish",
        task_id: 18,
        runs_on: ["kabiro-publication"],
        status: "running",
      },
    ]),
  );
  expect([
    await rel.attestTask(repo, "h", exp),
    await rel.attestTask(repo, "wrong", exp),
    await rel.attestTask(repo, "h", { ...exp, status: "success" }),
  ]).toEqual([true, false, false]);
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
