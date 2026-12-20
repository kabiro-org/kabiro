import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import { createDatabase } from "#db/client";
import { verificationEnvironment } from "../../scripts/testing/test-prerequisites";
import { spawnText, uid, withEnvSync } from "../fixtures/integration-helpers";
import { ownedTestDatabase, resolveTestPostgres } from "../fixtures/postgres-server";

let sharedServer: Awaited<ReturnType<typeof resolveTestPostgres>> | undefined;
beforeAll(async () => {
  sharedServer = await resolveTestPostgres();
}, 60_000);
afterAll(async () => {
  const server = sharedServer;
  sharedServer = undefined;
  await server?.dispose();
}, 60_000);

const runMigrate = (url: string) =>
  spawnText([process.execPath, "--no-env-file", "packages/db/src/migrate.ts"], {
    env: { ...verificationEnvironment(process.env), DATABASE_URL: url },
  });

test("baseline schema applies cleanly and is idempotent", async () => {
  if (!sharedServer) throw new Error("Owned test PostgreSQL server is not initialized");
  const target = await ownedTestDatabase(sharedServer.identity, uid(), "template0");
  const client = postgres(target.url, { max: 1 });
  try {
    const first = await runMigrate(target.url);
    expect(first.exitCode, first.stderr).toBe(0);

    const second = await runMigrate(target.url);
    expect(second.exitCode, second.stderr).toBe(0);

    const rows = await client<{ key: string }[]>`
      SELECT key FROM kabiro.installation_setting ORDER BY key
    `;
    expect(rows.map((r) => r.key)).toEqual(["attachment_storage", "maintenance"]);

    const db = withEnvSync({ DATABASE_URL: target.url }, () => createDatabase({ max: 1 }));
    try {
      const ping = await db.client<{ ok: number }[]>`SELECT 1 AS ok`;
      expect(ping[0]?.ok).toBe(1);
    } finally {
      await db.client.end({ timeout: 2 });
    }
  } finally {
    await client.end({ timeout: 2 });
    await target.dispose();
  }
}, 60_000);
