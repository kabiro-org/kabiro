import { expect, test } from "bun:test";
import { DrizzleQueryError, eq } from "drizzle-orm";
import type postgres from "postgres";
import {
  drizzleTransaction,
  isUniqueViolation,
  withAdvisoryLock,
  withCoordinationConnection,
  withTryAdvisoryLock,
  wrapReservedCoordinationSql,
} from "./client";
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

function fakeCoordinationDatabase(options: { tryLockAcquired?: boolean } = {}) {
  const queries: Array<{ text: string; parameters: unknown[] }> = [];
  let ended = 0;
  const conn = ((strings: TemplateStringsArray, ...parameters: unknown[]) => {
    const text = strings.join("?");
    queries.push({ text, parameters });
    if (text.includes("pg_try_advisory_lock")) {
      return Promise.resolve([{ acquired: options.tryLockAcquired ?? true }]);
    }
    return Promise.resolve([]);
  }) as unknown as postgres.Sql;
  Object.assign(conn, {
    unsafe(text: string, parameters: unknown[] = []) {
      queries.push({ text, parameters });
      return Promise.resolve([]);
    },
    async end() {
      ended++;
    },
  });
  return {
    database: {
      client: {} as postgres.Sql,
      coordination: () => conn,
    },
    queries,
    get ended() {
      return ended;
    },
  };
}

test.each([
  { hash: undefined, expectedFn: "pg_advisory_lock(hashtextextended(?, 0))" },
  { hash: "32" as const, expectedFn: "pg_advisory_lock(hashtext(?))" },
  { hash: "64" as const, expectedFn: "pg_advisory_lock(hashtextextended(?, 0))" },
])(
  "withAdvisoryLock uses $expectedFn and always unlocks and cleans up",
  async ({ hash, expectedFn }) => {
    const fake = fakeCoordinationDatabase();
    const value = await withAdvisoryLock(
      fake.database,
      "my-lock-key",
      async (sql) => {
        await sql`SELECT 1`;
        return "ok";
      },
      hash ? { hash } : undefined,
    );
    expect(value).toBe("ok");
    expect(fake.queries.map((q) => q.text)).toEqual([
      `SELECT ${expectedFn}`,
      "SELECT 1",
      "SELECT pg_advisory_unlock_all()",
    ]);
    expect(fake.queries[0]?.parameters).toEqual(["my-lock-key"]);
    expect(fake.ended).toBe(1);

    const failing = fakeCoordinationDatabase();
    await expect(
      withAdvisoryLock(
        failing.database,
        "fail-key",
        async () => {
          throw new Error("boom");
        },
        hash ? { hash } : undefined,
      ),
    ).rejects.toThrow("boom");
    expect(failing.queries.at(-1)?.text).toBe("SELECT pg_advisory_unlock_all()");
    expect(failing.ended).toBe(1);
  },
);

test.each([
  {
    hash: undefined,
    acquired: true,
    expectedFn: "pg_try_advisory_lock(hashtextextended(?, 0))",
  },
  {
    hash: "64" as const,
    acquired: true,
    expectedFn: "pg_try_advisory_lock(hashtextextended(?, 0))",
  },
  { hash: "32" as const, acquired: false, expectedFn: "pg_try_advisory_lock(hashtext(?))" },
  {
    hash: "64" as const,
    acquired: false,
    expectedFn: "pg_try_advisory_lock(hashtextextended(?, 0))",
  },
])(
  "withTryAdvisoryLock ($hash, acquired=$acquired) respects non-blocking semantics",
  async ({ hash, acquired, expectedFn }) => {
    const fake = fakeCoordinationDatabase({ tryLockAcquired: acquired });
    let ran = false;
    const result = await withTryAdvisoryLock(
      fake.database,
      "try-key",
      async () => {
        ran = true;
        return 42;
      },
      hash ? { hash } : undefined,
    );
    expect(ran).toBe(acquired);
    expect(result).toEqual(acquired ? { acquired: true, value: 42 } : { acquired: false });
    expect(fake.queries[0]?.text).toBe(`SELECT ${expectedFn} AS acquired`);
    expect(fake.queries.at(-1)?.text).toBe("SELECT pg_advisory_unlock_all()");
    expect(fake.ended).toBe(1);
  },
);

test("withCoordinationConnection always unlocks all advisory locks on completion or error", async () => {
  const fake = fakeCoordinationDatabase();
  await expect(
    withCoordinationConnection(fake.database, async (sql) => {
      await sql`SELECT pg_advisory_lock(123)`;
      throw new Error("aborted");
    }),
  ).rejects.toThrow("aborted");
  expect(fake.queries.map((q) => q.text)).toEqual([
    "SELECT pg_advisory_lock(123)",
    "SELECT pg_advisory_unlock_all()",
  ]);
  expect(fake.ended).toBe(1);
});

test("wrapReservedCoordinationSql runs begin, nested savepoints, and rollback on the reserved connection", async () => {
  const statements: string[] = [];
  const reserved = ((strings: TemplateStringsArray) => {
    statements.push(strings.join("?"));
    return Promise.resolve([]);
  }) as unknown as postgres.ReservedSql;
  Object.assign(reserved, {
    unsafe(text: string) {
      statements.push(text);
      return Promise.resolve([]);
    },
    release() {},
  });

  const sql = wrapReservedCoordinationSql(reserved);
  expect("begin" in sql).toBe(true);
  expect("savepoint" in sql).toBe(false);

  const committed = await sql.begin(async (tx) => {
    expect("savepoint" in tx).toBe(true);
    await tx`SELECT 1`;
    await tx.savepoint("inner", async (nested) => {
      await nested`SELECT 2`;
    });
    return "committed";
  });
  expect(committed).toBe("committed");
  expect(statements).toEqual([
    "BEGIN",
    "SELECT 1",
    'SAVEPOINT "sp_1_inner"',
    "SELECT 2",
    'RELEASE SAVEPOINT "sp_1_inner"',
    "COMMIT",
  ]);

  statements.length = 0;
  await expect(
    sql.begin(async (tx) => {
      await tx`SELECT 3`;
      throw new Error("tx-fail");
    }),
  ).rejects.toThrow("tx-fail");
  expect(statements).toEqual(["BEGIN", "SELECT 3", "ROLLBACK"]);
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
