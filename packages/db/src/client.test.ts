import { expect, test } from "bun:test";
import { DrizzleQueryError, eq } from "drizzle-orm";
import type postgres from "postgres";
import { drizzleTransaction, isUniqueViolation } from "./client";
import { authUser } from "./schema";

function connection(rows: unknown[][]) {
  const statements: Array<{ text: string; parameters: unknown[] }> = [];
  const client = {
    unsafe(text: string, parameters: unknown[]) {
      statements.push({ text, parameters });
      return { values: async () => rows };
    },
    begin() {
      throw new Error("The adapter must not open another transaction");
    },
  } as unknown as postgres.TransactionSql;
  return { client, statements };
}

test("typed queries stay on an existing transaction without requiring pool options", async () => {
  const id = crypto.randomUUID();
  const owned = connection([[id, "Owned account"]]);
  const db = drizzleTransaction(owned.client);
  const rows = await db
    .select({ id: authUser.id, name: authUser.name })
    .from(authUser)
    .where(eq(authUser.id, id));
  expect(rows).toEqual([{ id, name: "Owned account" }]);
  expect(owned.statements).toHaveLength(1);
  expect(owned.statements[0]?.text).toContain('from "auth"."user"');
  expect(owned.statements[0]?.parameters).toEqual([id]);
  expect(drizzleTransaction(owned.client)).toBe(db);
});

test("transaction adapters do not share a connection or retain another transaction's rows", async () => {
  const first = connection([["First"]]);
  const second = connection([["Second"]]);
  const a = drizzleTransaction(first.client);
  const b = drizzleTransaction(second.client);
  expect(a).not.toBe(b);
  expect(await a.select({ name: authUser.name }).from(authUser)).toEqual([{ name: "First" }]);
  expect(await b.select({ name: authUser.name }).from(authUser)).toEqual([{ name: "Second" }]);
  expect(first.statements).toHaveLength(1);
  expect(second.statements).toHaveLength(1);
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
