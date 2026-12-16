import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import { createDatabase } from "#db/client";
import { baselineDigest, readMigration, shippedMigrations } from "#db/migrations";
import { verificationEnvironment } from "../../scripts/testing/test-prerequisites";
import { spawnText, uid, withEnvSync } from "../fixtures/integration-helpers";
import { ownedPostgresServer, ownedTestDatabase } from "../fixtures/postgres-server";

let sharedServer: Awaited<ReturnType<typeof ownedPostgresServer>> | undefined;
beforeAll(async () => {
  sharedServer = await ownedPostgresServer();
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

test("shipped baseline migration applies cleanly, is idempotent, and records its digest", async () => {
  if (!sharedServer) throw new Error("Owned test PostgreSQL server is not initialized");
  const target = await ownedTestDatabase(sharedServer.identity, uid(), "template0");
  const client = postgres(target.url, { max: 1 });
  try {
    const first = await runMigrate(target.url);
    expect(first.exitCode, first.stderr).toBe(0);

    const second = await runMigrate(target.url);
    expect(second.exitCode, second.stderr).toBe(0);

    const file = (await shippedMigrations())[0];
    if (!file) throw new Error("Missing shipped baseline migration");
    const expected = baselineDigest(await readMigration(file));
    const rows = await client<{ digest: string }[]>`
      SELECT source_digest AS digest FROM kabiro.schema_migration WHERE version = ${file.version}
    `;
    expect(rows.map((r) => r.digest)).toEqual([expected]);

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
