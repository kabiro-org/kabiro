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

  test("installationInMaintenance caches for 2s and invalidates on finishInstallationMaintenance", async () => {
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
    expect(await installationInMaintenance(database)).toBe(false);
    expect(selectCalls).toBe(1);

    currentState = "enabled";
    expect(await installationInMaintenance(database)).toBe(false);
    expect(selectCalls).toBe(1);

    await finishInstallationMaintenance(database);
    expect(await installationInMaintenance(database)).toBe(false);
    expect(selectCalls).toBe(2);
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
});
