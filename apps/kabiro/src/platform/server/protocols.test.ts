import { describe, expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withEnv, withTempDir } from "../../../../../test/fixtures/integration-helpers";
import { runtimeSourceCapability } from "../../coding/runtime/git-http";
import type { KabiroApplication } from "./application";
import { createKabiroProtocols, isRuntimeReady } from "./protocols";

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
