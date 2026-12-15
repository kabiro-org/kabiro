import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import { installationSetting } from "#db/schema";
import { createForgejoClient } from "#forge/forge";
import { createDeveloperIDEEdge } from "../../coding/workspace/developer-ide-edge";
import {
  finishInstallationMaintenance,
  installationInMaintenance,
  wireMaintenanceInvalidation,
} from "../installation/maintenance";
import { createReadInvalidationHub, getReadInvalidationHub } from "../server/invalidation-hub";
import type { KabiroServices } from "../server-functions/context";
import { createServerFunctionEndpoint } from "../server-functions/endpoint";
import { ownProfileInput } from "./commands";
import { sessionSchema } from "./contracts";
import { createIdentityConfiguration } from "./identity-configuration";
import { createAccessRevocation, createAccountRevocation } from "./revocation";
import { createProjectAppPreviews, createRuntimeAccess } from "./runtime";

describe("access profile contracts", () => {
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

    expect(
      sessionSchema.parse({
        user: { id: "u1", name: "Ada", email: "ada@kabiro.local" },
        systemManager: true,
      }),
    ).toEqual({
      user: { id: "u1", name: "Ada", email: "ada@kabiro.local" },
      systemManager: true,
    });
    expect(
      sessionSchema.parse({
        user: {
          id: "u1",
          name: "Ada",
          email: "ada@kabiro.local",
          image: "data:image/webp;base64,UklGRh4AAABXRUJQ",
        },
        systemManager: false,
      }).user.image,
    ).toBe("data:image/webp;base64,UklGRh4AAABXRUJQ");
  });

  test("runtimeAccess.sweep returns false with zero DB queries when no grants are active", async () => {
    let dbTouched = false;
    const database = {
      get db() {
        dbTouched = true;
        throw new Error("DB should not be touched when grants are empty");
      },
      get client() {
        dbTouched = true;
        throw new Error("DB client should not be touched when grants are empty");
      },
    } as unknown as ReturnType<typeof createDatabase>;
    const runtimeAccess = createRuntimeAccess(database, () => {});
    expect(await runtimeAccess.sweep()).toBe(false);
    expect(dbTouched).toBe(false);
  });

  test("runtimeAccess validates grants against DB and revokes expired or invalidated grants on authorize and sweep", async () => {
    let nowMs = 10_000;
    let allowDb = true;
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      limit: async () =>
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
    };
    const database = {
      client: {},
      db: { select: () => chain },
    } as unknown as ReturnType<typeof createDatabase>;

    const userA = "11111111-1111-4111-8111-111111111111";
    const attemptID = "22222222-2222-4222-8222-222222222222";
    const revokedTokens: string[] = [];
    const access = createRuntimeAccess(database, (token) => revokedTokens.push(token), {
      now: () => nowMs,
    });
    const reqFor = (token: string) =>
      new Request("https://runtime.test/app.js", {
        headers: { cookie: `kabiro_runtime_access=${token}` },
      });

    const t1 = await access.issue({
      attemptID,
      channel: "app",
      userID: userA,
      sessionID: "sess-1",
      expires: nowMs + 60_000,
      mode: "embedded",
    });
    expect(await access.authorize(reqFor(t1), attemptID, "app")).toBe(t1);
    expect(await access.user(t1)).toBe(userA);
    expect(await access.sweep()).toBe(false);

    allowDb = false;
    expect(await access.sweep()).toBe(true);
    expect(revokedTokens).toEqual([t1]);
    expect(access.has(t1)).toBe(false);

    allowDb = true;
    const t2 = await access.issue({
      attemptID,
      channel: "app",
      userID: userA,
      sessionID: "sess-2",
      expires: nowMs + 60_000,
      mode: "embedded",
    });
    nowMs += 60_000;
    expect(await access.authorize(reqFor(t2), attemptID, "app")).toBeUndefined();
    expect(access.has(t2)).toBe(false);
  });

  test("installationInMaintenance reads live state without stale TTL caching", async () => {
    let selectCalls = 0;
    let currentState: "enabled" | "disabled" = "disabled";
    const database = {
      db: {
        select() {
          selectCalls++;
          return {
            from() {
              return {
                where: async () => [{ state: currentState }],
              };
            },
          };
        },
        update() {
          return {
            set() {
              return {
                where: async () => {
                  currentState = "disabled";
                },
              };
            },
          };
        },
      },
    } as unknown as ReturnType<typeof createDatabase>;

    expect(await installationInMaintenance(database)).toBe(false);
    currentState = "enabled";
    expect(await installationInMaintenance(database)).toBe(true);
    await finishInstallationMaintenance(database);
    expect(await installationInMaintenance(database)).toBe(false);
    expect(selectCalls).toBe(3);
  });

  test.each([
    {
      name: "fresh session within 5 minutes skips requireFresh",
      ageMs: 60_000,
      expectedFresh: true,
      expectedWriteStatus: 200,
    },
    {
      name: "stale session older than 5 minutes rejects fresh write without requireFresh",
      ageMs: 6 * 60_000,
      expectedFresh: false,
      expectedWriteStatus: 403,
    },
  ])(
    "server function endpoint checks freshness from session.authenticatedAt: $name",
    async ({ ageMs, expectedFresh, expectedWriteStatus }) => {
      let requireFreshCalls = 0;
      const authenticatedAt = new Date(Date.now() - ageMs);
      const endpoint = createServerFunctionEndpoint({
        origin: "https://kabiro.test",
        services: {} as KabiroServices,
        session: async () => ({
          user: { id: "user-1" },
          session: { id: "sess-1", authenticatedAt },
        }),
        maintenance: async () => false,
        requireFresh: async () => {
          requireFreshCalls++;
        },
        async handle(_request, { context: { kabiro } }) {
          const fresh = await kabiro.isFresh();
          const freshUntilMs = (kabiro as { freshUntilMs?: number | null }).freshUntilMs;
          const write = await kabiro.run(async () => {
            await kabiro.beforeWrite(true);
            return "ok";
          });
          return Response.json({ fresh, freshUntilMs, write });
        },
      });
      const res = await endpoint(
        new Request("https://kabiro.test/_server/data/test", {
          method: "POST",
          headers: { origin: "https://kabiro.test" },
        }),
      );
      const body = (await res.json()) as {
        fresh: boolean;
        freshUntilMs: number | null;
        write: { ok: boolean; status?: number };
      };
      expect(requireFreshCalls).toBe(0);
      expect(body.fresh).toBe(expectedFresh);
      expect(body.freshUntilMs).toBe(authenticatedAt.getTime() + 5 * 60_000);
      expect(body.write.ok ? 200 : body.write.status).toBe(expectedWriteStatus);
    },
  );

  test("periodic access revocation drains only disabled accounts once, backs off when idle, and preserves explicit drainUser", async () => {
    const activeUser = "11111111-1111-4111-8111-111111111111";
    const disabledA = "22222222-2222-4222-8222-222222222222";
    const disabledB = "33333333-3333-4333-8333-333333333333";
    let disabledRows: Array<{
      userId: string;
      disabledAt: Date | null;
      directoryDisabledAt: Date | null;
    }> = [];
    const lookupRows = new Map<
      string,
      { disabledAt: Date | null; directoryDisabledAt: Date | null }
    >([
      [activeUser, { disabledAt: null, directoryDisabledAt: null }],
      [disabledA, { disabledAt: new Date(1_000), directoryDisabledAt: null }],
      [disabledB, { disabledAt: null, directoryDisabledAt: new Date(2_000) }],
    ]);

    const database = {
      db: {
        select(fields: Record<string, unknown>) {
          return {
            from() {
              return {
                innerJoin() {
                  return {
                    where: async () => [],
                  };
                },
                where() {
                  return Object.assign(
                    Promise.resolve("userID" in fields ? [{ userID: activeUser }] : []),
                    {
                      orderBy: async () => disabledRows,
                      limit: async () => {
                        const row = lookupRows.get(activeUser);
                        return row ? [row] : [];
                      },
                    },
                  );
                },
              };
            },
          };
        },
        selectDistinct() {
          return {
            from() {
              return {
                innerJoin() {
                  return {
                    where: async () => [],
                  };
                },
              };
            },
          };
        },
      },
    } as unknown as ReturnType<typeof createDatabase>;

    let sweepRuntimeCalls = 0;
    const realtimeRevoked: string[] = [];
    const forgeReconciled: string[] = [];
    const accountRevoker = createAccountRevocation({
      database,
      sweepRuntime: async () => {
        sweepRuntimeCalls++;
      },
      reconcileEditor: async () => {},
      reconcileSources: async () => {},
      revokeRealtime: (id) => {
        realtimeRevoked.push(id);
      },
      stopRuntime: async () => {},
      stopAgent: async () => {},
      reconcileForge: async (id) => {
        forgeReconciled.push(id);
      },
    });
    const revocation = createAccessRevocation(database, accountRevoker);

    // Idle when no accounts are disabled.
    expect(await revocation.drain()).toBe(false);
    expect(sweepRuntimeCalls).toBe(0);
    expect(realtimeRevoked).toEqual([]);
    expect(forgeReconciled).toEqual([]);

    // Periodic drain runs sweepRuntime once for N disabled accounts and backs off on repeat.
    disabledRows = [
      { userId: disabledA, disabledAt: new Date(1_000), directoryDisabledAt: null },
      { userId: disabledB, disabledAt: null, directoryDisabledAt: new Date(2_000) },
    ];
    expect(await revocation.drain()).toBe(true);
    expect(sweepRuntimeCalls).toBe(1);
    expect(realtimeRevoked.sort()).toEqual([disabledA, disabledB]);
    expect(forgeReconciled.sort()).toEqual([disabledA, disabledB]);

    expect(await revocation.drain()).toBe(false);
    expect(sweepRuntimeCalls).toBe(1);
    expect(forgeReconciled).toHaveLength(2);

    // Periodic mode does not disconnect active users' realtime; explicit drainUser does.
    await accountRevoker(activeUser, false, { periodic: true, skipRuntimeSweep: true });
    expect(realtimeRevoked).not.toContain(activeUser);

    expect(await revocation.drainUser(activeUser)).toBe(true);
    expect(sweepRuntimeCalls).toBe(2);
    expect(realtimeRevoked).toContain(activeUser);
    expect(forgeReconciled).toContain(activeUser);
  });

  test("maintenance and identity_configuration caches serve zero DB queries when LISTEN hub is active and refresh on setting/reconnect events", async () => {
    let onNotify: ((payload: string) => void) | undefined;
    let onListen: (() => void) | undefined;
    let maintenanceSelects = 0;
    let identitySelects = 0;
    let currentMaintenance: "enabled" | "disabled" = "disabled";
    const identityVersion = 0;
    let selectToggle: "maintenance" | "identity" = "maintenance";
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
        select() {
          return {
            from(table: unknown) {
              if (table !== installationSetting) return { where: async () => [] };
              if (selectToggle === "maintenance") {
                maintenanceSelects++;
                return { where: async () => [{ state: currentMaintenance }] };
              }
              identitySelects++;
              return {
                where: async () =>
                  identityVersion === 0
                    ? []
                    : [
                        {
                          payload: {
                            version: identityVersion,
                            setupId: "00000000-0000-4000-8000-000000000001",
                            secretKey: "identity/test",
                            metadata: {
                              mode: "local",
                              sessionDays: 7,
                              directoryEnabled: false,
                              directorySubjectClaim: "oid",
                            },
                            activatedBy: "u",
                            activatedAt: new Date().toISOString(),
                          },
                        },
                      ],
              };
            },
          };
        },
        update() {
          return {
            set: () => ({
              where: async () => {
                currentMaintenance = "disabled";
              },
            }),
          };
        },
      },
    } as unknown as ReturnType<typeof createDatabase>;

    const hub = createReadInvalidationHub(database);
    expect(getReadInvalidationHub(database)).toBe(hub);
    const unwireMaintenance = wireMaintenanceInvalidation(database, hub);
    const identity = createIdentityConfiguration(
      database,
      "secret-key",
      {
        configured: false,
        read: async () => undefined,
        create: async () => {},
      },
      [],
      { isCacheBacked: () => hub.isListening() },
    );
    const offIdSetting = hub.onSettingChange("identity_configuration", () => identity.invalidate());
    const offIdReconnect = hub.onListenReconnect(() => identity.invalidate());

    try {
      // Before hub.start(), cache is not active: reads hit DB every time.
      expect(await installationInMaintenance(database)).toBe(false);
      expect(await installationInMaintenance(database)).toBe(false);
      expect(maintenanceSelects).toBe(2);

      await hub.start();
      expect(hub.isListening()).toBe(true);

      // First read after LISTEN populates cache; steady-state reads hit DB 0 times.
      expect(await installationInMaintenance(database)).toBe(false);
      expect(await installationInMaintenance(database)).toBe(false);
      expect(await installationInMaintenance(database)).toBe(false);
      expect(maintenanceSelects).toBe(3);

      // Setting notification invalidates cache immediately.
      currentMaintenance = "enabled";
      onNotify?.(JSON.stringify({ kind: "setting", key: "maintenance" }));
      expect(await installationInMaintenance(database)).toBe(true);
      expect(await installationInMaintenance(database)).toBe(true);
      expect(maintenanceSelects).toBe(4);

      // Local write invalidates cache immediately.
      await finishInstallationMaintenance(database);
      expect(await installationInMaintenance(database)).toBe(false);
      expect(maintenanceSelects).toBe(5);

      // LISTEN reconnect invalidates cache.
      currentMaintenance = "enabled";
      onListen?.();
      expect(await installationInMaintenance(database)).toBe(true);
      expect(maintenanceSelects).toBe(6);

      // Identity configuration also serves from memory when hub is listening.
      selectToggle = "identity";
      await identity.currentPolicy();
      await identity.currentPolicy();
      await identity.currentPolicy();
      expect(identitySelects).toBe(1);

      onNotify?.(JSON.stringify({ kind: "setting", key: "identity_configuration" }));
      await identity.currentPolicy();
      await identity.currentPolicy();
      expect(identitySelects).toBe(2);

      onListen?.();
      await identity.currentPolicy();
      expect(identitySelects).toBe(3);
    } finally {
      offIdSetting();
      offIdReconnect();
      unwireMaintenance();
      await hub.close();
      expect(getReadInvalidationHub(database)).toBeUndefined();
    }
  });

  test.each([
    {
      name: "static JS subresource while verified hits 0 DB queries",
      url: "https://runtime.test/assets/chunk-abc.js",
      method: "GET",
      headers: {},
      expectedDbCalls: 0,
    },
    {
      name: "Vite module path while verified hits 0 DB queries",
      url: "https://runtime.test/@vite/client",
      method: "GET",
      headers: {},
      expectedDbCalls: 0,
    },
    {
      name: "review bridge asset while verified hits 0 DB queries",
      url: "https://runtime.test/__kabiro/review-bridge.js",
      method: "GET",
      headers: {},
      expectedDbCalls: 0,
    },
    {
      name: "API GET route always verifies against DB",
      url: "https://runtime.test/api/session",
      method: "GET",
      headers: {},
      expectedDbCalls: 1,
    },
    {
      name: "HTML document navigation always verifies against DB",
      url: "https://runtime.test/",
      method: "GET",
      headers: { "sec-fetch-dest": "document" },
      expectedDbCalls: 1,
    },
    {
      name: "POST mutation on asset path always verifies against DB",
      url: "https://runtime.test/assets/chunk-abc.js",
      method: "POST",
      headers: {},
      expectedDbCalls: 1,
    },
    {
      name: "WebSocket upgrade always verifies against DB",
      url: "https://runtime.test/@vite/client",
      method: "GET",
      headers: { upgrade: "websocket" },
      expectedDbCalls: 1,
    },
  ])(
    "runtimeAccess.authorize fast path: $name",
    async ({ url, method, headers, expectedDbCalls }) => {
      let nowMs = 50_000;
      let dbCalls = 0;
      const chain = {
        from: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        limit: async () => {
          dbCalls++;
          return [
            {
              administratorSince: new Date(),
              role: null,
              workspaceKind: "change",
              workspaceOwnerId: null,
            },
          ];
        },
      };
      const database = {
        client: {},
        db: { select: () => chain },
      } as unknown as ReturnType<typeof createDatabase>;

      const userA = "11111111-1111-4111-8111-111111111111";
      const attemptID = "22222222-2222-4222-8222-222222222222";
      const access = createRuntimeAccess(database, () => {}, { now: () => nowMs });
      const token = await access.issue({
        attemptID,
        channel: "app",
        userID: userA,
        sessionID: "sess-1",
        expires: nowMs + 60_000,
        mode: "embedded",
      });
      dbCalls = 0;

      const req = new Request(url, {
        method,
        headers: { ...headers, cookie: `kabiro_runtime_access=${token}` },
      });
      expect(await access.authorize(req, attemptID, "app")).toBe(token);
      expect(dbCalls).toBe(expectedDbCalls);

      // Event-driven invalidation forces re-verification without arbitrary TTL polling.
      if (expectedDbCalls === 0) {
        nowMs += 10_000;
        expect(await access.authorize(req, attemptID, "app")).toBe(token);
        expect(dbCalls).toBe(0);
        access.invalidateVerification();
        expect(await access.authorize(req, attemptID, "app")).toBe(token);
        expect(dbCalls).toBe(1);
        access.revokeAttempt(attemptID);
        expect(await access.authorize(req, attemptID, "app")).toBeUndefined();
      }
    },
  );

  test("developerIDEEdge caches verified grant for static assets and source bursts while honoring revocation and invalidation", async () => {
    const nowMs = 100_000;
    let sessionChecks = 0;
    let editorGetCalls = 0;
    const userID = "11111111-1111-4111-8111-111111111111";
    const wsID = "22222222-2222-4222-8222-222222222222";
    const sessionChain = {
      from: () => sessionChain,
      innerJoin: () => sessionChain,
      where: () => sessionChain,
      limit: async () => {
        sessionChecks++;
        return [{ id: "sess-1" }];
      },
    };
    const database = {
      db: { select: () => sessionChain },
    } as unknown as ReturnType<typeof createDatabase>;

    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("asset-ok"),
    });
    try {
      const origin = `http://127.0.0.1:${upstream.port}`;
      const editors = {
        get: async () => {
          editorGetCalls++;
          return { serviceID: "shared", state: "ready" as const, endpoint: origin, failure: null };
        },
        connection: async () => origin,
      };
      const sources = {
        get: async () => ({
          workspaceID: wsID,
          label: "Personal",
          state: "ready" as const,
          serviceID: "s",
          epoch: 1,
          failure: null,
        }),
        forward: async () => Response.json({ ok: true }),
      };
      const runtime = {
        route: async () => null,
        socketData: async () => null,
        revokeEditor: () => {},
        sweep: () => {},
      };
      const edge = createDeveloperIDEEdge(
        database,
        editors as never,
        sources as never,
        "http://127.0.0.1:3000",
        runtime as never,
        { now: () => nowMs },
      );

      const issued = new URL(await edge.issue(userID, "sess-1", false));
      const redeemed = await edge.route(new Request(issued));
      expect(redeemed.status).toBe(302);
      const cookie = (redeemed.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const editorBase = new URL(redeemed.headers.get("location") ?? "");
      sessionChecks = 0;
      editorGetCalls = 0;

      // Static editor asset & source burst hit 0 edge DB queries within 10s TTL.
      const bundleRes = await edge.route(
        new Request(new URL("bundle.js", editorBase), { headers: { cookie } }),
      );
      expect(bundleRes.status).toBe(200);
      await bundleRes.text();
      const sourceRes = await edge.route(
        new Request(new URL(`__kabiro/workspaces/${wsID}/source/read`, editorBase), {
          method: "POST",
          headers: { cookie, origin: editorBase.origin },
          body: '{"path":"a.ts"}',
        }),
      );
      expect(sourceRes.status).toBe(200);
      expect([sessionChecks, editorGetCalls]).toEqual([0, 0]);

      // Document navigation always verifies fresh.
      const docRes = await edge.route(
        new Request(editorBase, { headers: { cookie, accept: "text/html" } }),
      );
      expect(docRes.status).toBe(200);
      await docRes.text();
      expect([sessionChecks, editorGetCalls]).toEqual([1, 1]);

      // invalidateVerification forces fresh check on next static asset.
      edge.invalidateVerification();
      const bundleRes2 = await edge.route(
        new Request(new URL("bundle.css", editorBase), { headers: { cookie } }),
      );
      expect(bundleRes2.status).toBe(200);
      await bundleRes2.text();
      expect([sessionChecks, editorGetCalls]).toEqual([2, 2]);

      // revokeUser immediately invalidates active grant.
      await edge.revokeUser(userID);
      const denied = await edge.route(
        new Request(new URL("bundle.js", editorBase), { headers: { cookie } }),
      );
      expect(denied.status).toBe(401);
    } finally {
      await upstream.stop(true);
    }
  });

  test("createProjectAppPreviews delegates commit-SHA caching to the wired Forge client without reading KABIRO_FORGEJO_TOKEN", async () => {
    const projectID = "11111111-1111-4111-8111-111111111111";
    const userID = "22222222-2222-4222-8222-222222222222";
    const attemptID = "33333333-3333-4333-8333-333333333333";
    const sha = "a".repeat(40);
    let currentRevision = sha;
    let fetchCalls = 0;

    const prevApi = process.env["KABIRO_FORGEJO_API_URL"];
    const prevOwner = process.env["KABIRO_FORGEJO_OWNER"];
    const prevToken = process.env["KABIRO_FORGEJO_TOKEN"];
    process.env["KABIRO_FORGEJO_API_URL"] = "https://forge.test/api/v1";
    process.env["KABIRO_FORGEJO_OWNER"] = "kabiro";
    delete process.env["KABIRO_FORGEJO_TOKEN"];

    try {
      let queryIndex = 0;
      const makeSelectChain = (result: () => unknown[]) => {
        const chain = {
          from: () => chain,
          innerJoin: () => chain,
          leftJoin: () => chain,
          where: () =>
            Object.assign(Promise.resolve(result()), {
              orderBy: () => ({ limit: async () => result() }),
            }),
        };
        return chain;
      };
      const database = {
        client: {
          // Used by drizzleTransaction in access.canDevelop -> select auth_user/account_access/project/membership
        },
        db: {
          select() {
            const idx = queryIndex++ % 2;
            if (idx === 0) return makeSelectChain(() => []);
            return makeSelectChain(() => [
              {
                id: attemptID,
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

      // Stub authority query on database.client via a lightweight select-bearing db object:
      // createAccessController calls projectAccessIn(database.client, ...), which accepts { select } directly.
      (database as unknown as { client: unknown }).client = {
        select: () =>
          makeSelectChain(() => [
            {
              disabledAt: null,
              directoryDisabledAt: null,
              administratorSince: new Date(),
              projectId: projectID,
              role: "developer",
              manageProject: false,
            },
          ]),
      };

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

      // 40-char commit SHA is cached by the wired Forge client across calls.
      const first = await previews(projectID, userID);
      const second = await previews(projectID, userID);
      expect(first[0]?.label).toBe("Web App · Ticket");
      expect(second[0]?.label).toBe("Web App · Ticket");
      expect(fetchCalls).toBe(1);

      // Mutable branch ref is NOT cached across calls.
      currentRevision = "main";
      await previews(projectID, userID);
      await previews(projectID, userID);
      expect(fetchCalls).toBe(3);
    } finally {
      if (prevApi === undefined) delete process.env["KABIRO_FORGEJO_API_URL"];
      else process.env["KABIRO_FORGEJO_API_URL"] = prevApi;
      if (prevOwner === undefined) delete process.env["KABIRO_FORGEJO_OWNER"];
      else process.env["KABIRO_FORGEJO_OWNER"] = prevOwner;
      if (prevToken === undefined) delete process.env["KABIRO_FORGEJO_TOKEN"];
      else process.env["KABIRO_FORGEJO_TOKEN"] = prevToken;
    }
  });
});
