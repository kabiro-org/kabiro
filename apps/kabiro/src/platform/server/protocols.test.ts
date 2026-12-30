import { describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { authUser, project } from "#db/schema";
import { defaultSystemRuntime } from "#domain/system-contract";
import { withEnv, withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { runtimeSourceCapability } from "../../coding/runtime/git-http";
import { appRuntimeOrigin } from "../../shared/runtime-origins";
import type { KabiroApplication } from "./application";
import { createInternalProtocol, createKabiroProtocols, isRuntimeReady } from "./protocols";

test.each(["https://kabiro.test", "http://localhost:3000", "http://127.0.0.1:3000"])(
  "runtime redemption requires the isolated app origin (%s)",
  async (kabiroOrigin) => {
    const id = crypto.randomUUID();
    let redemptions = 0;
    const runtime = createKabiroProtocols({
      kabiroOrigin,
      runtimeAccess: {
        redeem: async () => {
          redemptions++;
          return new Response(null, { status: 302 });
        },
      },
    } as unknown as KabiroApplication).runtime;
    const path = `/runtime/${id}/preview/app/?kabiro-grant=bootstrap`;
    expect((await runtime(new Request(`${kabiroOrigin}${path}`))).status).toBe(404);
    expect(redemptions).toBe(0);
    expect(
      (await runtime(new Request(`${appRuntimeOrigin(kabiroOrigin, id, "app")}${path}`))).status,
    ).toBe(302);
    expect(redemptions).toBe(1);
  },
);

test.each([
  [undefined, undefined, "?1", "navigate"],
  ["same-origin", undefined, "?1", "navigate"],
  ["none", undefined, "?1", "navigate"],
  ["cross-site", undefined, "?1", "navigate"],
  ["same-site", undefined, "?1", "navigate"],
  ["cross-site", "document", "?1", "navigate"],
  ["same-site", "document", "?1", "navigate"],
  ["cross-site", "iframe", "?1", "navigate"],
  ["cross-site", "document", "?0", "navigate"],
  ["cross-site", "document", "absent", "navigate"],
  ["cross-site", "document", "?1", "cors"],
] as const)(
  "runtime access validates fetch metadata (%s %s) and limits bootstrap lifetime",
  async (site, dest, user, mode) => {
    const id = crypto.randomUUID();
    let issued = 0;
    const query = {
      from: () => query,
      innerJoin: () => query,
      leftJoin: () => query,
      where: () => query,
      limit: async () => [
        {
          projectID: "project",
          kind: "ticket",
          ownerID: null,
          role: "developer",
          disabledAt: null,
        },
      ],
    };
    const api = createKabiroProtocols({
      kabiroOrigin: "https://kabiro.test",
      kabiroAuth: { session: async () => ({ user: { id: "user" }, session: { id: "session" } }) },
      database: { db: { select: () => query } },
      demandRuntime: async () => true,
      runtimeAccess: {
        issue: async (grant: { expires: number }) => {
          expect(grant.expires - Date.now()).toBeGreaterThan(59_000);
          expect(grant.expires - Date.now()).toBeLessThanOrEqual(60_000);
          issued++;
          return "bootstrap";
        },
      },
    } as unknown as KabiroApplication).api;
    const response = await api(
      new Request(
        `https://kabiro.test/api/runtime-access?path=${encodeURIComponent(`/runtime/${id}/app/`)}`,
        {
          headers: {
            ...(site ? { "sec-fetch-site": site } : {}),
            ...(dest
              ? {
                  "sec-fetch-mode": mode,
                  "sec-fetch-dest": dest,
                  ...(user !== "absent" ? { "sec-fetch-user": user } : {}),
                }
              : {}),
          },
        },
      ),
    );
    const permitted =
      !site ||
      site === "same-origin" ||
      site === "none" ||
      (dest === "document" && user === "?1" && mode === "navigate");
    expect(response.status).toBe(permitted ? 302 : 403);
    expect(issued).toBe(permitted ? 1 : 0);
  },
);

test.each(["personal", "ticket", "verification"])(
  "%s companion source proxy is authorized and read-only",
  async (kind) => {
    const id = crypto.randomUUID();
    let authorized = true;
    let contributor = false;
    let approved = true;
    let upstreamCalls = 0;
    const forge = Bun.serve({
      port: 0,
      fetch(request) {
        upstreamCalls++;
        expect(new URL(request.url).pathname).toContain("/owner/library.git/");
        return new Response("git objects", {
          headers: { "content-type": "application/x-git-upload-pack-result" },
        });
      },
    });
    const row = {
      repository: `${forge.url.origin}/owner/primary`,
      projectID: "primary",
      kind,
      ownerUserId: "user",
      createdBy: "user",
      ticketID: null,
      spec: {
        approvedCompanionProjectSlugs: ["library"],
        systemContract: {
          version: 1,
          runtime: defaultSystemRuntime(`registry.test/work@sha256:${"a".repeat(64)}`),
          companionRepos: [{ alias: "lib", projectSlug: "library" }],
        },
      },
    };
    const tx = {
      select: () => {
        let table: unknown;
        const rows = () =>
          table === project
            ? [
                {
                  id: "companion",
                  repositoryUrl: `${forge.url.origin}/owner/library`,
                  defaultBranch: "main",
                },
              ]
            : table === authUser
              ? authorized
                ? [
                    {
                      projectId: "companion",
                      role: contributor ? "product-contributor" : "developer",
                      disabledAt: null,
                      administratorSince: null,
                      manageProject: false,
                    },
                  ]
                : []
              : [
                  {
                    ...row,
                    spec: {
                      ...row.spec,
                      approvedCompanionProjectSlugs: approved ? ["library"] : [],
                    },
                  },
                ];
        const query = {
          from: (value: unknown) => {
            table = value;
            return query;
          },
          innerJoin: () => query,
          leftJoin: () => query,
          where: () => query,
          limit: async () => rows(),
          // biome-ignore lint/suspicious/noThenProperty: Drizzle protocol query fixture.
          then: (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows()).then(resolve),
        };
        return query;
      },
    };
    const protocol = createInternalProtocol({
      database: { db: { transaction: async (run: (tx: unknown) => unknown) => run(tx) } },
      kabiroOrigin: "https://kabiro.test",
      forgeConfig: { apiURL: forge.url.origin, token: "token", owner: "owner" },
    } as unknown as KabiroApplication);
    const prefix = `/internal/runtime-source/${id}/${runtimeSourceCapability(id)}/companion/lib`;
    const request = (suffix: string, method = "GET") =>
      protocol(new Request(`https://kabiro.test${prefix}${suffix}`, { method }));
    try {
      expect((await request("/info/refs?service=git-upload-pack")).status).toBe(200);
      expect((await request("/git-upload-pack", "POST")).status).toBe(200);
      expect(upstreamCalls).toBe(2);
      contributor = true;
      expect((await request("/info/refs?service=git-upload-pack")).status).toBe(404);
      expect(upstreamCalls).toBe(2);
      contributor = false;
      approved = false;
      expect((await request("/info/refs?service=git-upload-pack")).status).toBe(
        kind === "personal" ? 200 : 404,
      );
      const permittedUploads = kind === "personal" ? 3 : 2;
      expect(upstreamCalls).toBe(permittedUploads);
      approved = true;
      expect((await request("/info/refs?service=git-receive-pack")).status).toBe(403);
      expect((await request("/git-receive-pack", "POST")).status).toBe(403);
      expect(upstreamCalls).toBe(permittedUploads);
      authorized = false;
      expect((await request("/info/refs?service=git-upload-pack")).status).toBe(404);
      expect(upstreamCalls).toBe(permittedUploads);
      expect(
        (
          await protocol(
            new Request(
              `https://kabiro.test${prefix.replace("/companion/lib", "/companion/unknown")}/info/refs?service=git-upload-pack`,
            ),
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await protocol(
            new Request(
              `https://kabiro.test${prefix.replace(runtimeSourceCapability(id), "0".repeat(64))}/info/refs?service=git-upload-pack`,
            ),
          )
        ).status,
      ).toBe(404);
    } finally {
      await forge.stop(true);
    }
  },
);

test("a persisted Workspace alone is not a ready Runtime", async () => {
  const q = {
    from: () => q,
    where: async () => [
      { id: "workspace", kind: "personal", createdAt: new Date(), updatedAt: new Date() },
    ],
  };
  const database = { db: { select: () => q } } as unknown as KabiroApplication["database"];
  expect(await isRuntimeReady(database, "workspace")).toBe(false);
});

describe("health startup marker and runtime source capability", () => {
  test("health readiness validates startup marker and runtimeSourceCapability derives scoped hex tokens", async () => {
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    const capA = runtimeSourceCapability(a);
    expect(capA).toMatch(/^[a-f0-9]{64}$/);
    expect(capA).toBe(runtimeSourceCapability(a));
    expect(capA).not.toBe(runtimeSourceCapability(b));

    await withTempDir("kabiro-ready-", (dir) =>
      withEnv({ KABIRO_STATE_DIRECTORY: dir }, async () => {
        const marker = join(dir, "kubernetes-ready.json");
        const health = createKabiroProtocols({
          kabiroOrigin: "http://127.0.0.1:3000",
          startupID: "s1",
        } as unknown as KabiroApplication).health;
        const complete = () =>
          health(new Request("http://127.0.0.1:3000/health/ready?installation=complete"));
        expect([
          (await health(new Request("http://127.0.0.1:3000/health/ready"))).status,
          (await complete()).status,
        ]).toEqual([200, 503]);
        await writeFile(marker, JSON.stringify({ startupID: "old" }));
        expect((await complete()).status).toBe(503);
        await writeFile(marker, JSON.stringify({ startupID: "s1" }));
        expect((await complete()).status).toBe(200);
        await rm(marker);
        expect((await complete()).status).toBe(503);
      }),
    );
  });
});
