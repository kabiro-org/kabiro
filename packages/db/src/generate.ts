import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { generateDrizzleJson, generateMigration } from "drizzle-kit/api-postgres";
import * as schema from "./schema";

const nativeDirectory = resolve(import.meta.dir, "../native");
const baseline = resolve(import.meta.dir, "../migrations/0001_baseline.sql");

export async function generateBaseline() {
  const statements = await generateMigration(
    await generateDrizzleJson({}),
    await generateDrizzleJson(schema),
  );
  const namespaces = statements.filter((s) => s.startsWith("CREATE SCHEMA "));
  const enums = statements.filter((s) => s.startsWith("CREATE TYPE "));
  const tables = statements.filter(
    (s) => !s.startsWith("CREATE SCHEMA ") && !s.startsWith("CREATE TYPE "),
  );
  const files = (await readdir(nativeDirectory))
    .filter((f) => /^\d{2}-[a-z-]+\.sql$/.test(f))
    .sort();
  const nativeSQL = await Promise.all(
    files.map(
      async (file) =>
        `-- Native ${file}.\n${(await readFile(resolve(nativeDirectory, file), "utf8")).trim()}\n`,
    ),
  );
  return [
    "-- Generated from Drizzle schema and native PostgreSQL helpers. Do not edit.",
    "BEGIN;",
    ...namespaces,
    "SET LOCAL search_path = kabiro, public;",
    ...enums,
    ...nativeSQL,
    ...tables,
    "COMMIT;",
    "",
  ].join("\n");
}

if (import.meta.main) {
  const source = await generateBaseline();
  if (process.argv.includes("--check")) {
    if ((await readFile(baseline, "utf8")) !== source)
      throw new Error("Database baseline differs from its sources; run bun run db:generate");
  } else {
    await writeFile(baseline, source);
  }
}
