import { expect, test } from "bun:test";
import { createForgejoAccess } from "./access";
import { createForgejoReleases, type PublicationRun } from "./releases";
import { forgeRepositoryFromURL } from "./repository";

type AccFetch = NonNullable<Parameters<typeof createForgejoAccess>[0]["fetch"]>;
const mkAcc = (fetch: AccFetch) =>
  createForgejoAccess({ apiURL: "https://forge.invalid/api/v1/", token: "owned-admin", fetch });

test("branch protection, releases, and repository parsing", async () => {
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
        repository: { owner: "kabiro", name: "fixture" },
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
  const norm = mkRel(async () =>
    Response.json({ ...exp, event: "", trigger_event: "workflow_dispatch" }),
  );
  expect((await norm.run(repo, 51))?.event).toBe("workflow_dispatch");

  expect([
    forgeRepositoryFromURL("https://forge.example/acme/site.git"),
    forgeRepositoryFromURL("https://forge.example/git/acme/site/"),
    forgeRepositoryFromURL("http://forge.local:3000/owned/repo.with-dots_and-dashes.git"),
  ]).toEqual([
    { owner: "acme", name: "site" },
    { owner: "acme", name: "site" },
    { owner: "owned", name: "repo.with-dots_and-dashes" },
  ]);
  for (const bad of [
    "",
    "not a url",
    "file:///acme/site.git",
    "ssh://forge.example/acme/site.git",
    "https://forge.example/site",
    "https://forge.example/acme/.git",
  ])
    expect(() => forgeRepositoryFromURL(bad)).toThrow("Forge repository");
  expect(() =>
    forgeRepositoryFromURL("https://forge.example/", () => new RangeError("custom")),
  ).toThrow("custom");
});
