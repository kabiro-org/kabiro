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

function makeSelectDb(read: () => unknown[]) {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    limit: async () => read(),
  };
  return { client: {}, db: { select: () => chain } } as unknown as ReturnType<
    typeof createDatabase
  >;
}

describe("access profile, runtime grants, maintenance cache, and previews", () => {
  test("ownProfileInput and sessionSchema validate display names and raster avatar data URLs", () => {
    const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    expect(ownProfileInput.parse({ name: "  Ada Lovelace  ", image: png })).toEqual({
      name: "Ada Lovelace",
      image: png,
    });
    expect(ownProfileInput.parse({ name: "Ada", image: null })).toEqual({
      name: "Ada",
      image: null,
    });
    for (const bad of [
      { name: "   ", image: null },
      { name: "Ada", image: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" },
      { name: "Ada", image: "https://evil.example/avatar.png" },
      { name: "Ada", image: `data:image/png;base64,${"A".repeat(190_000)}` },
    ])
      expect(() => ownProfileInput.parse(bad)).toThrow();

    const user = { id: "u1", name: "Ada", email: "ada@kabiro.local" };
    expect(sessionSchema.parse({ user, systemManager: true })).toEqual({
      user,
      systemManager: true,
    });
    expect(
      sessionSchema.parse({
        user: { ...user, image: "data:image/webp;base64,UklGRh4AAABXRUJQ" },
        systemManager: false,
      }).user.image,
    ).toBe("data:image/webp;base64,UklGRh4AAABXRUJQ");
  });

  test("runtimeAccess issues opaque grants verified with 0 DB calls and honors instant revocations", async () => {
    let [nowMs, dbCalls, allowDb] = [10_000, 0, true];
    const revokedMatchers: Array<string | ((token: string) => boolean)> = [];
    const access = createRuntimeAccess(
      makeSelectDb(() => {
        dbCalls++;
        return allowDb
          ? [
              {
                projectId: PROJECT_ID,
                administratorSince: new Date(),
                role: null,
                workspaceKind: "change",
                workspaceOwnerId: null,
              },
            ]
          : [];
      }),
      (match) => revokedMatchers.push(match),
      { now: () => nowMs, cookieTtlMs: 30_000 },
    );
    const reqFor = (token: string, url = "https://runtime.test/api/session", method = "GET") =>
      new Request(url, { method, headers: { cookie: `kabiro_runtime_access=${token}` } });
    const issue = (sessionID: string, expires = nowMs + 60_000) =>
      access.issue({
        attemptID: ATTEMPT_ID,
        channel: "app",
        userID: USER_A,
        sessionID,
        expires,
        mode: "embedded",
      });

    const t1 = await issue("sess-1");
    expect(dbCalls).toBe(1);
    dbCalls = 0;

    expect(await access.authorize(reqFor(t1), ATTEMPT_ID, "app")).toBe(t1);
    expect(
      await access.authorize(reqFor(t1, "https://runtime.test/", "POST"), ATTEMPT_ID, "app"),
    ).toBe(t1);
    expect(await access.user(t1)).toBe(USER_A);
    expect(access.has(t1)).toBe(true);
    expect(dbCalls).toBe(0);

    expect(access.has(`${t1}tamper`)).toBe(false);
    expect(await access.authorize(reqFor(t1), ATTEMPT_ID, "ide")).toBeUndefined();

    const redeemed = await access.redeem(
      new URL(`https://runtime.test/?kabiro-grant=${encodeURIComponent(t1)}`),
      ATTEMPT_ID,
      "app",
      "/",
    );
    expect(redeemed?.status).toBe(302);
    expect(access.has(t1)).toBe(false);
    const cookieToken =
      (redeemed?.headers.get("set-cookie") ?? "").match(/kabiro_runtime_access=([^;]+)/)?.[1] ?? "";
    expect(cookieToken).toBeTruthy();
    expect(redeemed?.headers.get("set-cookie")).toContain("Max-Age=30");
    expect(await access.authorize(reqFor(cookieToken), ATTEMPT_ID, "app")).toBe(cookieToken);
    expect(
      await access.redeem(
        new URL(`https://runtime.test/?kabiro-grant=${t1}`),
        ATTEMPT_ID,
        "app",
        "/",
      ),
    ).toBeUndefined();

    nowMs += 30_000;
    expect(access.has(cookieToken)).toBe(false);
    expect(await access.authorize(reqFor(cookieToken), ATTEMPT_ID, "app")).toBeUndefined();
    await expect(access.user(cookieToken)).rejects.toThrow("Runtime access revoked");

    const tAttempt = await issue("sess-2");
    access.revokeAttempt(ATTEMPT_ID);
    expect(access.has(tAttempt)).toBe(false);

    const tMember = await issue("sess-3");
    await access.revokeMember(PROJECT_ID, USER_A);
    expect(access.has(tMember)).toBe(false);

    const tUser = await issue("sess-4");
    access.revokeUser(USER_A);
    expect(access.has(tUser)).toBe(false);

    const tSingle = await issue("sess-5");
    access.revoke(tSingle);
    expect(access.has(tSingle)).toBe(false);
    expect(revokedMatchers.at(-1)).toBe(tSingle);

    const tAll = await issue("sess-6");
    access.revokeAll();
    expect(access.has(tAll)).toBe(false);

    allowDb = false;
    await expect(issue("sess-7")).rejects.toThrow("Runtime access required");
  });

  test("developerIDEEdge caches verified grant for static assets/source bursts and honors revocation", async () => {
    let sessionChecks = 0;
    const bundleDir = mkdtempSync(join(tmpdir(), "kabiro-ide-edge-"));
    writeFileSync(join(bundleDir, "index.html"), "<html><head></head><body>ok</body></html>");
    writeFileSync(join(bundleDir, "bundle.js"), "console.log('ok');");
    try {
      const edge = createDeveloperIDEEdge(
        makeSelectDb(() => {
          sessionChecks++;
          return [{ id: "sess-1" }];
        }),
        bundleDir,
        {
          get: async () => ({
            workspaceID: ATTEMPT_ID,
            label: "Personal",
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

      const redeemed = await edge.route(new Request(await edge.issue(USER_A, "sess-1", false)));
      expect(redeemed.status).toBe(302);
      const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const editorBase = new URL(redeemed.headers.get("location") ?? "");
      sessionChecks = 0;

      const bundleRes = await edge.route(
        new Request(new URL("bundle.js", editorBase), { headers: { cookie } }),
      );
      expect(bundleRes.status).toBe(200);
      await bundleRes.text();
      const sourceRes = await edge.route(
        new Request(new URL(`__kabiro/workspaces/${ATTEMPT_ID}/source/read`, editorBase), {
          method: "POST",
          headers: {
            cookie,
            origin: editorBase.origin,
            "x-kabiro-source-raw": "1",
            "x-kabiro-source-path": "a.ts",
          },
        }),
      );
      expect(sourceRes.status).toBe(200);
      expect(sessionChecks).toBe(0);

      const docRes = await edge.route(
        new Request(editorBase, { headers: { cookie, accept: "text/html" } }),
      );
      expect(docRes.status).toBe(200);
      await docRes.text();
      expect(sessionChecks).toBe(1);

      await edge.revokeUser(USER_A);
      expect(
        (await edge.route(new Request(new URL("bundle.js", editorBase), { headers: { cookie } })))
          .status,
      ).toBe(401);
    } finally {
      rmSync(bundleDir, { recursive: true, force: true });
    }
  });

  test("createProjectAppPreviews delegates commit-SHA caching to the injected Forge client", async () => {
    const projectID = USER_A;
    let [currentRevision, fetchCalls, queryIndex] = ["a".repeat(40), 0, 0];
    const makeChain = (rows: () => unknown[]) => {
      const chain = {
        from: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () =>
          Object.assign(Promise.resolve(rows()), {
            orderBy: () => ({ limit: async () => rows() }),
          }),
      };
      return chain;
    };
    const database = {
      client: {},
      db: {
        select(fields?: Record<string, unknown>) {
          if (fields && "disabledAt" in fields)
            return makeChain(() => [
              {
                disabledAt: null,
                administratorSince: new Date(),
                projectId: projectID,
                role: "developer",
                manageProject: false,
              },
            ]);
          return queryIndex++ % 2 === 0
            ? makeChain(() => [])
            : makeChain(() => [
                {
                  id: "33333333-3333-4333-8333-333333333333",
                  owner: "Dev",
                  title: "Ticket",
                  apps: ["app"],
                  state: "ready",
                  revision: currentRevision,
                  repositoryURL: "https://forge.test/kabiro/demo.git",
                },
              ]);
        },
      },
    } as unknown as ReturnType<typeof createDatabase>;

    const contractJson = JSON.stringify({
      version: 1,
      primaryApp: "web",
      apps: [
        { id: "web", label: "Web App", command: ["node", "app.js"], port: 3000, healthPath: "/" },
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
          content: Buffer.from(contractJson).toString("base64"),
        });
      },
    });
    const previews = createProjectAppPreviews(database, forge, () => ["app"]);

    expect((await previews(projectID, ATTEMPT_ID))[0]?.label).toBe("Web App · Ticket");
    expect((await previews(projectID, ATTEMPT_ID))[0]?.label).toBe("Web App · Ticket");
    expect(fetchCalls).toBe(1);

    currentRevision = "main";
    await previews(projectID, ATTEMPT_ID);
    await previews(projectID, ATTEMPT_ID);
    expect(fetchCalls).toBe(3);
  });
});
