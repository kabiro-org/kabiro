import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { installationSetting } from "#db/schema";
import { createForgejoClient } from "#forge/forge";
import { withEnv } from "../../../../../test/fixtures/integration-helpers";
import { createDeveloperIDEEdge } from "../../coding/workspace/developer-ide-edge";
import {
  finishInstallationMaintenance,
  installationInMaintenance,
  wireMaintenanceInvalidation,
} from "../installation/maintenance";
import { createReadInvalidationHub, getReadInvalidationHub } from "../server/invalidation-hub";
import { ownProfileInput, sessionSchema } from "./contracts";
import { createProjectAppPreviews, createRuntimeAccess } from "./runtime";

const USER_A = "11111111-1111-4111-8111-111111111111";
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

  test("runtimeAccess.sweep skips DB when empty and revokes expired or invalidated grants", async () => {
    let dbTouched = false;
    const emptyDb = {
      get db() {
        dbTouched = true;
        throw new Error("DB should not be touched when grants are empty");
      },
      get client() {
        dbTouched = true;
        throw new Error("DB client should not be touched when grants are empty");
      },
    } as unknown as ReturnType<typeof createDatabase>;
    expect(await createRuntimeAccess(emptyDb, () => {}).sweep()).toBe(false);
    expect(dbTouched).toBe(false);

    let nowMs = 10_000;
    let allowDb = true;
    const revokedTokens: string[] = [];
    const access = createRuntimeAccess(
      makeSelectDb(() =>
        allowDb
          ? [
              {
                administratorSince: new Date(),
                role: null,
                workspaceKind: "change",
                workspaceOwnerId: null,
              },
            ]
          : [],
      ),
      (token) => revokedTokens.push(token),
      { now: () => nowMs },
    );
    const reqFor = (token: string) =>
      new Request("https://runtime.test/app.js", {
        headers: { cookie: `kabiro_runtime_access=${token}` },
      });
    const issue = (sessionID: string) =>
      access.issue({
        attemptID: ATTEMPT_ID,
        channel: "app",
        userID: USER_A,
        sessionID,
        expires: nowMs + 60_000,
        mode: "embedded",
      });

    const t1 = await issue("sess-1");
    expect(await access.authorize(reqFor(t1), ATTEMPT_ID, "app")).toBe(t1);
    expect(await access.user(t1)).toBe(USER_A);
    expect(await access.sweep()).toBe(false);

    allowDb = false;
    expect(await access.sweep()).toBe(true);
    expect(revokedTokens).toEqual([t1]);
    expect(access.has(t1)).toBe(false);

    allowDb = true;
    const t2 = await issue("sess-2");
    nowMs += 60_000;
    expect(await access.authorize(reqFor(t2), ATTEMPT_ID, "app")).toBeUndefined();
    expect(access.has(t2)).toBe(false);
  });

  test("maintenance cache reads live before LISTEN, serves 0 DB queries while listening, and invalidates on notify/write/reconnect", async () => {
    let onNotify: ((payload: string) => void) | undefined;
    let onListen: (() => void) | undefined;
    let selects = 0;
    let currentState: "enabled" | "disabled" = "disabled";
    const database = {
      client: {
        async listen(_channel: string, notify: (payload: string) => void, listen?: () => void) {
          onNotify = notify;
          onListen = listen;
          listen?.();
          return { async unlisten() {} };
        },
      },
      db: {
        select: () => ({
          from(table: unknown) {
            if (table !== installationSetting) return { where: async () => [] };
            selects++;
            return { where: async () => [{ state: currentState }] };
          },
        }),
        update: () => ({
          set: () => ({
            where: async () => {
              currentState = "disabled";
            },
          }),
        }),
      },
    } as unknown as ReturnType<typeof createDatabase>;

    const hub = createReadInvalidationHub(database);
    expect(getReadInvalidationHub(database)).toBe(hub);
    const unwire = wireMaintenanceInvalidation(database, hub);
    try {
      expect(await installationInMaintenance(database)).toBe(false);
      expect(await installationInMaintenance(database)).toBe(false);
      expect(selects).toBe(2);

      await hub.start();
      expect(hub.isListening()).toBe(true);
      expect(await installationInMaintenance(database)).toBe(false);
      expect(await installationInMaintenance(database)).toBe(false);
      expect(selects).toBe(3);

      currentState = "enabled";
      onNotify?.(JSON.stringify({ kind: "setting", key: "maintenance" }));
      expect(await installationInMaintenance(database)).toBe(true);
      expect(await installationInMaintenance(database)).toBe(true);
      expect(selects).toBe(4);

      await finishInstallationMaintenance(database);
      expect(await installationInMaintenance(database)).toBe(false);
      expect(selects).toBe(5);

      currentState = "enabled";
      onListen?.();
      expect(await installationInMaintenance(database)).toBe(true);
      expect(selects).toBe(6);
    } finally {
      unwire();
      await hub.close();
      expect(getReadInvalidationHub(database)).toBeUndefined();
    }
  });

  test.each([
    ["static JS subresource", "https://runtime.test/assets/chunk-abc.js", "GET", {}, 0],
    ["Vite module path", "https://runtime.test/@vite/client", "GET", {}, 0],
    ["review bridge asset", "https://runtime.test/__kabiro/review-bridge.js", "GET", {}, 0],
    ["API GET route", "https://runtime.test/api/session", "GET", {}, 1],
    [
      "HTML document navigation",
      "https://runtime.test/",
      "GET",
      { "sec-fetch-dest": "document" },
      1,
    ],
    ["POST on asset path", "https://runtime.test/assets/chunk-abc.js", "POST", {}, 1],
    ["WebSocket upgrade", "https://runtime.test/@vite/client", "GET", { upgrade: "websocket" }, 1],
  ] as const)(
    "runtimeAccess.authorize fast path (%s -> %i DB calls)",
    async (_name, url, method, headers, expectedDbCalls) => {
      let nowMs = 50_000;
      let dbCalls = 0;
      const access = createRuntimeAccess(
        makeSelectDb(() => {
          dbCalls++;
          return [
            {
              administratorSince: new Date(),
              role: null,
              workspaceKind: "change",
              workspaceOwnerId: null,
            },
          ];
        }),
        () => {},
        { now: () => nowMs },
      );
      const token = await access.issue({
        attemptID: ATTEMPT_ID,
        channel: "app",
        userID: USER_A,
        sessionID: "sess-1",
        expires: nowMs + 60_000,
        mode: "embedded",
      });
      dbCalls = 0;

      const req = new Request(url, {
        method,
        headers: { ...headers, cookie: `kabiro_runtime_access=${token}` },
      });
      expect(await access.authorize(req, ATTEMPT_ID, "app")).toBe(token);
      expect(dbCalls).toBe(expectedDbCalls);
      if (expectedDbCalls === 0) {
        nowMs += 10_000;
        expect(await access.authorize(req, ATTEMPT_ID, "app")).toBe(token);
        expect(dbCalls).toBe(0);
        access.revokeAttempt(ATTEMPT_ID);
        expect(await access.authorize(req, ATTEMPT_ID, "app")).toBeUndefined();
      }
    },
  );

  test("developerIDEEdge caches verified grant for static assets/source bursts and honors revocation", async () => {
    let [sessionChecks, editorGetCalls] = [0, 0];
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("asset-ok"),
    });
    try {
      const origin = `http://127.0.0.1:${upstream.port}`;
      const edge = createDeveloperIDEEdge(
        makeSelectDb(() => {
          sessionChecks++;
          return [{ id: "sess-1" }];
        }),
        async () => {
          editorGetCalls++;
          return origin;
        },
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
        { now: () => 100_000 },
      );

      const redeemed = await edge.route(new Request(await edge.issue(USER_A, "sess-1", false)));
      expect(redeemed.status).toBe(302);
      const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const editorBase = new URL(redeemed.headers.get("location") ?? "");
      sessionChecks = 0;
      editorGetCalls = 0;

      const bundleRes = await edge.route(
        new Request(new URL("bundle.js", editorBase), { headers: { cookie } }),
      );
      expect(bundleRes.status).toBe(200);
      await bundleRes.text();
      const sourceRes = await edge.route(
        new Request(new URL(`__kabiro/workspaces/${ATTEMPT_ID}/source/read`, editorBase), {
          method: "POST",
          headers: { cookie, origin: editorBase.origin },
          body: '{"path":"a.ts"}',
        }),
      );
      expect(sourceRes.status).toBe(200);
      expect([sessionChecks, editorGetCalls]).toEqual([0, 0]);

      const docRes = await edge.route(
        new Request(editorBase, { headers: { cookie, accept: "text/html" } }),
      );
      expect(docRes.status).toBe(200);
      await docRes.text();
      expect([sessionChecks, editorGetCalls]).toEqual([1, 1]);

      await edge.revokeUser(USER_A);
      expect(
        (await edge.route(new Request(new URL("bundle.js", editorBase), { headers: { cookie } })))
          .status,
      ).toBe(401);
    } finally {
      await upstream.stop(true);
    }
  });

  test("createProjectAppPreviews delegates commit-SHA caching to the wired Forge client", async () => {
    const projectID = USER_A;
    let currentRevision = "a".repeat(40);
    let fetchCalls = 0;

    await withEnv(
      {
        KABIRO_FORGEJO_API_URL: "https://forge.test/api/v1",
        KABIRO_FORGEJO_OWNER: "kabiro",
        KABIRO_FORGEJO_TOKEN: undefined,
      },
      async () => {
        let queryIndex = 0;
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
              if (fields && "disabledAt" in fields) {
                return makeChain(() => [
                  {
                    disabledAt: null,
                    administratorSince: new Date(),
                    projectId: projectID,
                    role: "developer",
                    manageProject: false,
                  },
                ]);
              }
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
            {
              id: "web",
              label: "Web App",
              command: ["node", "app.js"],
              port: 3000,
              healthPath: "/",
            },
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
        const previews = createProjectAppPreviews(database, () => ["app"], undefined, { forge });

        expect((await previews(projectID, ATTEMPT_ID))[0]?.label).toBe("Web App · Ticket");
        expect((await previews(projectID, ATTEMPT_ID))[0]?.label).toBe("Web App · Ticket");
        expect(fetchCalls).toBe(1);

        currentRevision = "main";
        await previews(projectID, ATTEMPT_ID);
        await previews(projectID, ATTEMPT_ID);
        expect(fetchCalls).toBe(3);
      },
    );
  });
});
