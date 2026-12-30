import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createDatabase } from "./client";
import { installationSetting } from "./schema";

async function waitForDatabase(
  client: ReturnType<typeof createDatabase>["client"],
  attempts = 600,
  delayMS = 100,
) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await client`SELECT 1`;
      return;
    } catch (cause) {
      if (attempt >= attempts) throw cause;
      await Bun.sleep(delayMS);
    }
  }
}

const localBaseline = resolve(import.meta.dir, "../migrations/0001_baseline.sql");
const baselineFile = existsSync(localBaseline)
  ? localBaseline
  : resolve("packages/db/migrations/0001_baseline.sql");

export async function runMigrations() {
  const { client, db } = createDatabase(1);
  try {
    await waitForDatabase(client);
    const [existing] = await client<{ present: boolean }[]>`
      SELECT to_regclass('kabiro.project') IS NOT NULL AS present
    `;
    let applied = false;
    if (!existing?.present) {
      await client.unsafe(await readFile(baselineFile, "utf8"));
      applied = true;
    }
    await db
      .insert(installationSetting)
      .values([{ key: "attachment_storage", payload: { id: crypto.randomUUID() } }])
      .onConflictDoNothing();
    return { applied: applied ? ["0001_baseline.sql"] : [], total: 1 };
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  const result = await runMigrations();
  if (result.applied.length > 0) console.log(`Applied baseline: ${result.applied.join(", ")}`);
}
