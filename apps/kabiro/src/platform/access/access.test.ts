import { describe, expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import {
  finishInstallationMaintenance,
  installationInMaintenance,
} from "../installation/maintenance";
import type { KabiroServices } from "../server-functions/context";
import { createServerFunctionEndpoint } from "../server-functions/endpoint";
import { ownProfileInput } from "./commands";
import { sessionSchema } from "./contracts";
import { createAccessRevocation, createAccountRevocation } from "./revocation";
import { createRuntimeAccess } from "./runtime";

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
});
