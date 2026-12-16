import { expect, test } from "bun:test";
import { DrizzleQueryError, eq } from "drizzle-orm";
import type postgres from "postgres";
import { drizzleTransaction, isUniqueViolation } from "./client";
import { authUser } from "./schema";

const encode = new TextEncoder();
function rawRows(rows: unknown[][]) {
  return Object.assign(
    rows.map((row) =>
      row.map((v) =>
        v === null || v === undefined
          ? null
          : encode.encode(
              typeof v === "string" ? v : v instanceof Date ? v.toISOString() : JSON.stringify(v),
            ),
      ),
    ),
    {
      columns: (rows[0] ?? []).map((v, i) => ({
        name: `c${i}`,
        type: v instanceof Date ? 1184 : typeof v === "string" || v == null ? 25 : 3802,
        parser:
          typeof v === "string" || v instanceof Date || v == null
            ? undefined
            : (s: string) => JSON.parse(s),
      })),
    },
  );
}

function connection(rows: unknown[][]) {
  const statements: Array<{ text: string; parameters: unknown[] }> = [];
  const client = {
    unsafe(text: string, parameters: unknown[]) {
      statements.push({ text, parameters });
      return { values: async () => rows, raw: async () => rawRows(rows) };
    },
    begin() {
      throw new Error("The adapter must not open another transaction");
    },
  } as unknown as postgres.TransactionSql;
  return { client, statements };
}

test("drizzleTransaction binds existing connections and caches per-connection instances", async () => {
  const id = crypto.randomUUID();
  const owned = connection([[id, "Owned account"]]);
  const db = drizzleTransaction(owned.client);
  expect((db as { $client?: unknown }).$client).toBe(owned.client);
  expect(
    await db
      .select({ id: authUser.id, name: authUser.name })
      .from(authUser)
      .where(eq(authUser.id, id)),
  ).toEqual([{ id, name: "Owned account" }]);
  expect(owned.statements).toEqual([expect.objectContaining({ parameters: [id] })]);
  expect(owned.statements[0]?.text).toContain('from "auth"."user"');
  expect(drizzleTransaction(owned.client)).toBe(db);

  const other = connection([["Second"]]);
  const db2 = drizzleTransaction(other.client);
  expect(db2).not.toBe(db);
  expect(await db2.select({ name: authUser.name }).from(authUser)).toEqual([{ name: "Second" }]);
});

const cyclicError: Record<string, unknown> = { code: "23503" };
cyclicError["cause"] = cyclicError;

test.each([
  { label: "direct postgres 23505", cause: { code: "23505" }, expected: true },
  {
    label: "DrizzleQueryError wrapping 23505",
    cause: new DrizzleQueryError(
      "insert into t",
      [],
      Object.assign(new Error("dup"), { code: "23505" }),
    ),
    expected: true,
  },
  {
    label: "nested Error cause wrapping 23505",
    cause: new Error("outer", { cause: new Error("mid", { cause: { code: "23505" } }) }),
    expected: true,
  },
  { label: "other postgres error code", cause: { code: "23503" }, expected: false },
  { label: "plain Error", cause: new Error("boom"), expected: false },
  { label: "null", cause: null, expected: false },
  { label: "undefined", cause: undefined, expected: false },
  { label: "string primitive", cause: "23505", expected: false },
  { label: "cyclic cause chain", cause: cyclicError, expected: false },
])("isUniqueViolation handles $label", ({ cause, expected }) => {
  expect(isUniqueViolation(cause)).toBe(expected);
});
