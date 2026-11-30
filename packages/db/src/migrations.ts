import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

export type MigrationFile = { version: number; name: string };

export const migrationDirectory = resolve(import.meta.dir, "../migrations");

export function migrationFiles(names: string[]): MigrationFile[] {
  const files = names
    .map((name) => ({ name, match: /^(\d{4})_[a-z0-9_]+\.sql$/.exec(name) }))
    .filter((file) => file.match)
    .map((file) => ({ name: file.name, version: Number(file.match?.[1]) }))
    .sort((a, b) => a.version - b.version || a.name.localeCompare(b.name));
  if (files.length === 0 || files[0]?.name !== "0001_baseline.sql" || files[0]?.version !== 1)
    throw new Error("Factory requires 0001_baseline.sql as its initial migration");
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    if (!file || file.version !== index + 1)
      throw new Error(
        `Factory migration versions must be contiguous starting at 0001 (got ${file?.name ?? "missing"})`,
      );
  }
  return files;
}

/** Applied versions must be a contiguous prefix [1..k] of the shipped migrations. */
export function pendingMigrations(files: MigrationFile[], applied: number[]) {
  if (files.length === 0 || files[0]?.name !== "0001_baseline.sql" || files[0]?.version !== 1)
    throw new Error("Factory requires 0001_baseline.sql as its initial migration");
  if (applied.length === 0 || applied.length > files.length)
    throw new Error(
      "Factory Greenfield baseline migration history is ahead of or incompatible with this image; existing schemas were not changed",
    );
  for (let index = 0; index < applied.length; index++) {
    if (applied[index] !== index + 1 || files[index]?.version !== index + 1)
      throw new Error(
        "Factory Greenfield baseline migration history is non-contiguous or incompatible with this image; existing schemas were not changed",
      );
  }
  return files.slice(applied.length);
}

export function migrationDigest(file: MigrationFile, source: string) {
  if (file.version === 1) return baselineDigest(source);
  return createHash("sha256").update(source).digest("hex");
}

export function baselineDigest(source: string) {
  const marker = "-- Baseline registration.\n";
  const parts = source.split(marker);
  const digest = createHash("sha256")
    .update(parts[0] ?? "")
    .digest("hex");
  const registered = parts[1]?.match(
    /^INSERT INTO factory\.schema_migration\(version,source_digest\) VALUES\(1,'([a-f0-9]{64})'\);\nCOMMIT;\n$/,
  );
  if (parts.length !== 2 || registered?.[1] !== digest)
    throw new Error("Factory native baseline registration differs from its exact SQL source");
  return digest;
}

export async function readMigration(file: MigrationFile) {
  return readFile(resolve(migrationDirectory, file.name), "utf8");
}

export async function shippedMigrations() {
  return migrationFiles(await readdir(migrationDirectory));
}
