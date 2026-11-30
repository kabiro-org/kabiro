import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { migrationDirectory, shippedMigrations } from "./migrations";

const rawSlug = process.argv[2]?.trim() ?? "";
const slug = rawSlug
  .toLowerCase()
  .replaceAll(/[^a-z0-9]+/g, "_")
  .replaceAll(/^_+|_+$/g, "");
if (!slug) {
  console.error("Usage: bun run db:migration:new <migration_name>");
  process.exit(1);
}

const existing = await shippedMigrations();
const nextVersion = existing.length + 1;
const name = `${String(nextVersion).padStart(4, "0")}_${slug}.sql`;
const target = resolve(migrationDirectory, name);
const template = [
  `-- Forward migration ${name}`,
  "-- Executed inside a transaction with search_path = kabiro, public.",
  "-- Keep forward migrations expand-and-contract safe for zero-downtime RollingUpdates.",
  "",
].join("\n");
await writeFile(target, template, { flag: "wx" });
console.log(`Created ${target}`);
