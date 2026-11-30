import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  baselineDigest,
  migrationDigest,
  migrationFiles,
  pendingMigrations,
  readMigration,
  shippedMigrations,
} from "./migrations";

describe("native baseline and forward migrations", () => {
  test("ships transactional baseline with exact SQL fingerprint and supports contiguous forward migrations", async () => {
    const files = await shippedMigrations();
    expect(files[0]).toEqual({ name: "0001_baseline.sql", version: 1 });
    const file = files[0];
    if (!file) throw new Error("Missing native baseline");
    const sql = await readMigration(file);
    expect(sql).toContain("\nBEGIN;\n");
    expect(sql.endsWith("\nCOMMIT;\n")).toBe(true);
    expect(baselineDigest(sql)).toMatch(/^[a-f0-9]{64}$/);
    expect(sql.includes("protect_substrate_source_preservation")).toBe(false);
    expect(/\bpreservation\b/.test(sql)).toBe(false);
    expect(
      pendingMigrations(
        files,
        files.map((item) => item.version),
      ),
    ).toEqual([]);

    const sequence = migrationFiles([
      "0001_baseline.sql",
      "0002_add_index.sql",
      "0003_add_column.sql",
      "notes.txt",
    ]);
    expect(sequence).toEqual([
      { name: "0001_baseline.sql", version: 1 },
      { name: "0002_add_index.sql", version: 2 },
      { name: "0003_add_column.sql", version: 3 },
    ]);
    expect(pendingMigrations(sequence, [1])).toEqual([
      { name: "0002_add_index.sql", version: 2 },
      { name: "0003_add_column.sql", version: 3 },
    ]);
    expect(pendingMigrations(sequence, [1, 2])).toEqual([
      { name: "0003_add_column.sql", version: 3 },
    ]);
    expect(pendingMigrations(sequence, [1, 2, 3])).toEqual([]);
    expect(migrationDigest({ name: "0002_add_index.sql", version: 2 }, "SELECT 1;\n")).toBe(
      createHash("sha256").update("SELECT 1;\n").digest("hex"),
    );
  });

  test("refuses missing baseline, gaps, duplicates, and incompatible applied history", () => {
    const files = migrationFiles(["0001_baseline.sql", "0002_next.sql", "notes.txt"]);
    for (const names of [
      [],
      ["0001_a.sql"],
      ["0001_baseline.sql", "0003_gap.sql"],
      ["0001_baseline.sql", "0001_duplicate.sql"],
      ["0002_baseline.sql"],
    ])
      expect(() => migrationFiles(names)).toThrow();
    for (const applied of [[], [0], [2], [1, 3], [1, 2, 3], [1, 1]])
      expect(() => pendingMigrations(files, applied)).toThrow();
    expect(() => pendingMigrations([{ name: "0002_baseline.sql", version: 2 }], [1])).toThrow();
  });

  test("detects edited SQL, missing or duplicate registration and unverified trailing commands", () => {
    const prefix = "BEGIN;\nSELECT 1;\n";
    const hash = createHash("sha256").update(prefix).digest("hex");
    const registration = `-- Baseline registration.\nINSERT INTO kabiro.schema_migration(version,source_digest) VALUES(1,'${hash}');\nCOMMIT;\n`;
    const sql = prefix + registration;
    expect(baselineDigest(sql)).toBe(hash);
    for (const altered of [
      sql.replace("SELECT 1", "SELECT 2"),
      prefix,
      sql + registration,
      `${sql}DROP SCHEMA factory CASCADE;\n`,
      sql.replace(hash, "0".repeat(64)),
      sql.replace("VALUES(1,", "VALUES(2,"),
    ])
      expect(() => baselineDigest(altered)).toThrow("exact SQL source");
  });
});
