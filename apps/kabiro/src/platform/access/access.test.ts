import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { createDatabase } from "#db/client";
import { createForgejoClient } from "#forge/forge";
import { createProjectAppPreviews } from "../../coding/runtime/previews";
import { createDeveloperIDEEdge } from "../../coding/workspace/developer-ide-edge";
import { ownProfileInput, sessionSchema } from "./contracts";
import { createRuntimeAccess } from "./runtime";

const USER_A = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";

const makeSelectDb = (read: () => unknown[]) => {
  const c = {
    from: () => c,
    innerJoin: () => c,
    leftJoin: () => c,
    where: () => c,
    limit: async () => read(),
  };
  return { client: {}, db: { select: () => c } } as unknown as ReturnType<typeof createDatabase>;
};

describe("access profile, runtime grants, IDE edge, and previews", () => {
  test("ownProfileInput & sessionSchema validate names and raster avatars", () => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    expect(ownProfileInput.parse({ name: "  Ada  ", image: png })).toEqual({
      name: "Ada",
      image: png,
    });
    for (const bad of [
      { name: "   ", image: null },
      { name: "Ada", image: "data:image/svg+xml;base64,PHN2Zz4=" },
      { name: "Ada", image: "https://evil.example/a.png" },
      { name: "Ada", image: `data:image/png;base64,${"A".repeat(190_000)}` },
    ])
      expect(() => ownProfileInput.parse(bad)).toThrow();
    expect(
      sessionSchema.parse({
        user: { id: "u1", name: "Ada", email: "a@b.c", image: png },
        systemManager: true,
      }).user.image,
    ).toBe(png);
  });

  test("runtimeAccess verifies grants with 0 DB calls and honors instant revocations", async () => {
    let [nowMs, dbCalls, allow] = [10_000, 0, true];
    const access = createRuntimeAccess(
      makeSelectDb(() => {
        dbCalls++;
        return allow
          ? [
              {
                projectID: PROJECT_ID,
                kind: "ticket",
                ownerID: null,
                accountID: USER_A,
                disabledAt: null,
                administratorSince: new Date(),
                role: null,
                manageProject: false,
              },
            ]
          : [];
      }),
      () => {},
      { now: () => nowMs, cookieTtlMs: 30_000 },
    );
    const req = (tok: string) =>
      new Request("https://runtime.test/api/session", {
        headers: { cookie: `kabiro_runtime_access=${tok}` },
      });
    const issue = (sid: string) =>
      access.issue({
        attemptID: ATTEMPT_ID,
        channel: "app",
        userID: USER_A,
        sessionID: sid,
        expires: nowMs + 60_000,
        mode: "embedded",
      });

    const t1 = await issue("s1");
    dbCalls = 0;
    expect(await access.authorize(req(t1), ATTEMPT_ID, "app")).toBe(t1);
    expect(await access.user(t1)).toBe(USER_A);
    expect(dbCalls).toBe(0);
    expect(access.has(`${t1}x`)).toBe(false);
    expect(await access.authorize(req(t1), ATTEMPT_ID, "ide")).toBeUndefined();

    const redeemed = await access.redeem(
      new URL(`https://runtime.test/?kabiro-grant=${encodeURIComponent(t1)}`),
      ATTEMPT_ID,
      "app",
      "/",
    );
    const cookieTok =
      (redeemed?.headers.get("set-cookie") ?? "").match(/kabiro_runtime_access=([^;]+)/)?.[1] ?? "";
    expect([redeemed?.status, access.has(t1), Boolean(cookieTok)]).toEqual([302, false, true]);
    expect(await access.authorize(req(cookieTok), ATTEMPT_ID, "app")).toBe(cookieTok);

    nowMs += 30_000;
    expect(access.has(cookieTok)).toBe(false);
    await expect(access.user(cookieTok)).rejects.toThrow("Runtime access revoked");

    for (const fn of [
      () => access.revokeAttempt(ATTEMPT_ID),
      () => access.revokeMember(PROJECT_ID, USER_A),
      () => access.revokeUser(USER_A),
      (t: string) => access.revoke(t),
      () => access.revokeAll(),
    ]) {
      const tok = await issue("s");
      await fn(tok);
      expect(access.has(tok)).toBe(false);
    }
    allow = false;
    await expect(issue("s")).rejects.toThrow("Runtime access required");
  });

  test("developerIDEEdge caches verified grant and honors revocation", async () => {
    let checks = 0;
    const dir = mkdtempSync(join(tmpdir(), "kabiro-ide-"));
    writeFileSync(join(dir, "index.html"), "<html><head></head><body>ok</body></html>");
    writeFileSync(join(dir, "bundle.js"), "console.log(1);");
    try {
      const edge = createDeveloperIDEEdge(
        makeSelectDb(() => {
          checks++;
          return [{ id: "s1" }];
        }),
        dir,
        {
          get: async () => ({
            workspaceID: ATTEMPT_ID,
            label: "P",
            state: "ready" as const,
            serviceID: "s",
            epoch: 1,
            failure: null,
          }),
          forward: async () => Response.json({ ok: true }),
        } as never,
        "http://127.0.0.1:3000",
        {
          route: async () => null,
          socketData: async () => null,
          revokeEditor: () => {},
          sweep: () => {},
        } as never,
        { now: () => 100_000, skipAccessCheck: true },
      );
      const redeemed = await edge.route(new Request(await edge.issue(USER_A, "s1", false)));
      const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const base = new URL(redeemed.headers.get("location") ?? "");
      checks = 0;
      expect(
        (await edge.route(new Request(new URL("bundle.js", base), { headers: { cookie } }))).status,
      ).toBe(200);
      expect(checks).toBe(0);
      expect(
        (await edge.route(new Request(base, { headers: { cookie, accept: "text/html" } }))).status,
      ).toBe(200);
      expect(checks).toBe(1);
      await edge.revokeUser(USER_A);
      expect(
        (await edge.route(new Request(new URL("bundle.js", base), { headers: { cookie } }))).status,
      ).toBe(401);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("createProjectAppPreviews delegates commit-SHA caching to Forge client", async () => {
    let [rev, fetchCalls, qi] = ["a".repeat(40), 0, 0];
    const mk = (rows: () => unknown[]) => {
      const c = {
        from: () => c,
        innerJoin: () => c,
        leftJoin: () => c,
        where: () =>
          Object.assign(Promise.resolve(rows()), {
            orderBy: () => ({ limit: async () => rows() }),
          }),
      };
      return c;
    };
    const db = {
      client: {},
      db: {
        select(f?: Record<string, unknown>) {
          if (f && "disabledAt" in f)
            return mk(() => [
              {
                disabledAt: null,
                administratorSince: new Date(),
                projectId: USER_A,
                role: "developer",
                manageProject: false,
              },
            ]);
          return qi++ % 2 === 0
            ? mk(() => [])
            : mk(() => [
                {
                  id: "33333333-3333-4333-8333-333333333333",
                  owner: "Dev",
                  title: "T",
                  apps: ["app"],
                  state: "ready",
                  revision: rev,
                  repositoryURL: "https://forge.test/k/d.git",
                },
              ]);
        },
      },
    } as unknown as ReturnType<typeof createDatabase>;
    const contract = JSON.stringify({
      version: 1,
      primaryApp: "web",
      apps: [
        { id: "web", label: "Web App", command: ["node", "a.js"], port: 3000, healthPath: "/" },
      ],
    });
    const forge = createForgejoClient({
      apiURL: "https://forge.test/api/v1",
      token: "tok",
      fetch: async () => {
        fetchCalls++;
        return Response.json({
          encoding: "base64",
          sha: "b".repeat(40),
          content: Buffer.from(contract).toString("base64"),
        });
      },
    });
    const previews = createProjectAppPreviews(db, forge, () => ["app"]);
    expect((await previews(USER_A, ATTEMPT_ID))[0]?.label).toBe("Web App · T");
    await previews(USER_A, ATTEMPT_ID);
    expect(fetchCalls).toBe(1);
    rev = "main";
    await previews(USER_A, ATTEMPT_ID);
    await previews(USER_A, ATTEMPT_ID);
    expect(fetchCalls).toBe(3);
  });
});
