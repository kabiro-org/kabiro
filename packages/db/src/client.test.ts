import { expect, test } from "bun:test";
import { DrizzleQueryError, eq, inArray } from "drizzle-orm";
import type postgres from "postgres";
import { drizzleTransaction, isUniqueViolation, shouldPrepareQuery } from "./client";
import { authUser } from "./schema";

function connection(rows: unknown[][]) {
  const statements: Array<{ text: string; parameters: unknown[]; prepare?: boolean | undefined }> =
    [];
  const client = {
    unsafe(text: string, parameters: unknown[], options?: { prepare?: boolean | undefined }) {
      statements.push({ text, parameters, prepare: options?.prepare });
      return { values: async () => rows };
    },
    begin() {
      throw new Error("The adapter must not open another transaction");
    },
  } as unknown as postgres.TransactionSql;
  return { client, statements };
}

test("drizzleTransaction binds existing connections, isolates instances, and preserves prepared sessions across nested transactions", async () => {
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
  expect(owned.statements).toEqual([expect.objectContaining({ parameters: [id], prepare: true })]);
  expect(owned.statements[0]?.text).toContain('from "auth"."user"');
  expect(drizzleTransaction(owned.client)).toBe(db);

  const other = connection([["Second"]]);
  const db2 = drizzleTransaction(other.client);
  expect(db2).not.toBe(db);
  expect(await db2.select({ name: authUser.name }).from(authUser)).toEqual([{ name: "Second" }]);

  const prepared: Array<boolean | undefined> = [];
  const makeTxClient = () => {
    const txClient = {
      unsafe(_text: string, _params: unknown[], options?: { prepare?: boolean | undefined }) {
        prepared.push(options?.prepare);
        return { values: async () => [["Nested"]] };
      },
      savepoint<T>(fn: (sql: postgres.TransactionSql) => T) {
        return fn(txClient as unknown as postgres.TransactionSql);
      },
    };
    return txClient as unknown as postgres.TransactionSql;
  };
  const rootClient = {
    unsafe() {
      throw new Error("Unexpected root query");
    },
    begin<T>(fn: (sql: postgres.TransactionSql) => Promise<T>) {
      return fn(makeTxClient());
    },
  } as unknown as postgres.Sql;

  const rootDb = drizzleTransaction(rootClient);
  expect((rootDb as { $client?: unknown }).$client).toBe(rootClient);
  await rootDb.transaction(async (tx) => {
    await tx.select({ name: authUser.name }).from(authUser).where(eq(authUser.id, "u1"));
    await tx
      .select({ name: authUser.name })
      .from(authUser)
      .where(inArray(authUser.id, ["u1", "u2"]));
    await tx.transaction(async (nested) => {
      await nested.select({ name: authUser.name }).from(authUser).where(eq(authUser.id, "u3"));
    });
  });
  expect(prepared).toEqual([true, false, true]);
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

test.each([
  {
    label: "fixed-shape select",
    sql: 'select "id" from "auth"."user" where "id" = $1',
    expected: true,
  },
  {
    label: "single-row VALUES with nested function calls",
    sql: 'insert into "t" ("at", "v") values (now(), coalesce($1, ($2 + 1)))',
    expected: true,
  },
  {
    label: "variable IN list",
    sql: 'select "id" from "kabiro"."ticket" where "id" in ($1, $2)',
    expected: false,
  },
  { label: "multi-row VALUES", sql: 'insert into "t" values ($1), ($2)', expected: false },
  {
    label: "multi-row VALUES with nested parens",
    sql: 'insert into "t" ("at", "v") values (now(), $1), (now(), $2)',
    expected: false,
  },
  {
    label: "unnest ARRAY",
    sql: "SELECT pg_notify($1, p) FROM unnest(ARRAY[$2, $3]::text[]) AS p",
    expected: false,
  },
  { label: "SET LOCAL", sql: "SET LOCAL statement_timeout = '30s'", expected: false },
  { label: "DDL", sql: "CREATE TABLE foo (id int)", expected: false },
  { label: "oversized SQL", sql: `select ${"a".repeat(4100)}`, expected: false },
])("shouldPrepareQuery filters $label", ({ sql, expected }) => {
  expect(shouldPrepareQuery(sql)).toBe(expected);
});
