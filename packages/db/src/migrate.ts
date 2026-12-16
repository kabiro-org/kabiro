import { createDatabase } from "./client";
import { migrationDigest, pendingMigrations, readMigration, shippedMigrations } from "./migrations";
import { installationSetting } from "./schema";
import { waitForDatabase } from "./wait";

export async function runMigrations() {
  const { client, db } = createDatabase(1);
  let locked = false;
  try {
    await waitForDatabase(client);
    await client`SELECT pg_advisory_lock(hashtextextended('kabiro-schema-migration', 0))`;
    locked = true;
    const files = await shippedMigrations();
    const baseline = files[0];
    if (!baseline) throw new Error("Kabiro ships no native baseline");
    const sources = new Map<number, { source: string; digest: string }>();
    for (const file of files) {
      const source = await readMigration(file);
      sources.set(file.version, { source, digest: migrationDigest(file, source) });
    }
    const current = await client<{ relation: string }[]>`
      SELECT COALESCE(to_regclass('kabiro.schema_migration')::text, '') AS relation
    `;
    if (!current[0]?.relation) {
      const [existing] = await client<{ present: boolean }[]>`
        SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname IN ('auth','kabiro')) AS present`;
      if (existing?.present)
        throw new Error(
          "Kabiro requires an empty database for its Greenfield baseline; existing schemas were not changed",
        );
      await client.unsafe(sources.get(1)?.source ?? "");
    }
    const [registered] = await client<{ present: boolean }[]>`
      SELECT EXISTS(SELECT 1 FROM information_schema.columns
        WHERE table_schema='kabiro' AND table_name='schema_migration' AND column_name='source_digest') AS present`;
    if (!registered?.present)
      throw new Error(
        "Kabiro requires its native Greenfield baseline; historical schemas were not changed",
      );
    const applied = await client<{ version: number; digest: string }[]>`
      SELECT version, source_digest AS digest FROM kabiro.schema_migration ORDER BY version
    `;
    const pending = pendingMigrations(
      files,
      applied.map((row) => row.version),
    );
    for (const row of applied) {
      const expected = sources.get(row.version);
      if (!expected || row.digest !== expected.digest)
        throw new Error(
          row.version === 1
            ? "Kabiro native baseline differs from this image; existing schemas were not changed"
            : `Kabiro migration ${String(row.version).padStart(4, "0")} differs from this image; existing schemas were not changed`,
        );
    }
    for (const file of pending) {
      const entry = sources.get(file.version);
      if (!entry) throw new Error(`Missing migration SQL for ${file.name}`);
      await client.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path = kabiro, public;\n${entry.source}`);
        await tx`
          INSERT INTO kabiro.schema_migration(version, source_digest)
          VALUES (${file.version}, ${entry.digest})
        `;
      });
    }
    await db
      .insert(installationSetting)
      .values([
        { key: "maintenance", state: "disabled", payload: { enabled: false, requestedAt: null } },
        { key: "attachment_storage", state: "ready", payload: { id: crypto.randomUUID() } },
      ])
      .onConflictDoNothing();
    return { applied: pending.map((file) => file.name), total: files.length };
  } catch (cause) {
    // A failed transactional step must roll back before releasing the session
    // lock, otherwise 25P02 masks the actual migration error.
    await client`ROLLBACK`.catch(() => undefined);
    throw cause;
  } finally {
    if (locked)
      await client`SELECT pg_advisory_unlock(hashtextextended('kabiro-schema-migration', 0))`.catch(
        () => undefined,
      );
    await client.end();
  }
}

if (import.meta.main) {
  const result = await runMigrations();
  if (result.applied.length > 0) {
    console.log(
      `Applied ${result.applied.length} forward migration(s): ${result.applied.join(", ")}`,
    );
  }
}
