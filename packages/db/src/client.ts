import {
  createTableRelationsHelpers,
  type ExtractTablesWithRelations,
  extractTablesRelationalConfig,
} from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle, PostgresJsDatabase, PostgresJsSession } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

type DatabaseConnection = postgres.Sql | postgres.TransactionSql | postgres.ReservedSql;
export type DatabaseTransaction = postgres.TransactionSql;
const databases = new WeakMap<DatabaseConnection, PostgresJsDatabase<typeof schema>>();
const tables = extractTablesRelationalConfig<ExtractTablesWithRelations<typeof schema>>(
  schema,
  createTableRelationsHelpers,
);
const relationalSchema = {
  fullSchema: schema,
  schema: tables.tables,
  tableNamesMap: tables.tableNamesMap,
};
const dialect = new PgDialect();

/** True when `cause` (or any wrapped `.cause`) is a PostgreSQL unique_violation (`23505`). */
export function isUniqueViolation(cause: unknown): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    if ("code" in current && (current as { code?: unknown }).code === "23505") return true;
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/** Bind typed queries to the caller's existing connection, without opening another transaction. */
export function drizzleTransaction(
  client: postgres.ReservedSql,
): Omit<PostgresJsDatabase<typeof schema>, "transaction">;
export function drizzleTransaction(
  client: postgres.Sql | postgres.TransactionSql,
): PostgresJsDatabase<typeof schema>;
export function drizzleTransaction(client: DatabaseConnection) {
  const existing = databases.get(client);
  if (existing) return existing;
  // The public driver constructor configures pool serializers. Transactions have
  // no pool options; Drizzle's native session binds their unsafe/begin methods.
  // Reserved connections expose only queries. Their owner sends BEGIN/COMMIT
  // explicitly; they must not call Drizzle's transaction helper on another pool.
  const db =
    "options" in client
      ? drizzle(client, { schema })
      : new PostgresJsDatabase<typeof schema>(
          dialect,
          new PostgresJsSession(client as unknown as postgres.Sql, dialect, relationalSchema),
          relationalSchema,
        );
  databases.set(client, db);
  return db;
}

function databaseURL() {
  const { DATABASE_URL } = process.env;
  if (DATABASE_URL) return DATABASE_URL;
  if (process.env["NODE_ENV"] === "production")
    throw new Error("DATABASE_URL is required when NODE_ENV is production");
  return "postgresql://kabiro:kabiro-local-only@127.0.0.1:57432/kabiro";
}

type CoordinationPoolEntry = {
  getPool: () => postgres.Sql;
  defaultCoordination: () => postgres.Sql;
};

const coordinationPools = new WeakMap<postgres.Sql, CoordinationPoolEntry>();

export type AdvisoryLockOptions = {
  hash?: "32" | "64";
};

export type TryAdvisoryLockResult<T> = { acquired: true; value: T } | { acquired: false };

type CoordinationDatabase = Pick<ReturnType<typeof createDatabase>, "client" | "coordination">;

function beginOnReserved(reserved: postgres.ReservedSql) {
  return async function begin<T>(
    modeOrFn: string | ((sql: postgres.TransactionSql) => T | Promise<T>),
    maybeFn?: (sql: postgres.TransactionSql) => T | Promise<T>,
  ): Promise<T> {
    const mode = typeof modeOrFn === "string" ? modeOrFn.replace(/[^a-z ]/gi, "") : "";
    const fn = typeof modeOrFn === "function" ? modeOrFn : maybeFn;
    if (typeof fn !== "function") {
      throw new TypeError("Transaction callback is required");
    }
    let savepointIndex = 0;
    let active = true;

    async function runSavepoint<R>(
      name: string | undefined,
      cb: (tx: postgres.TransactionSql) => R | Promise<R>,
    ): Promise<R> {
      const suffix = name ? `_${name.replace(/[^a-z0-9_]/gi, "")}` : "";
      const sp = `sp_${++savepointIndex}${suffix}`;
      await reserved.unsafe(`SAVEPOINT "${sp}"`);
      try {
        const value = await cb(makeTx(sp));
        await reserved.unsafe(`RELEASE SAVEPOINT "${sp}"`);
        return value;
      } catch (cause) {
        await reserved.unsafe(`ROLLBACK TO SAVEPOINT "${sp}"`).catch(() => {});
        throw cause;
      }
    }

    function makeTx(savepointName?: string): postgres.TransactionSql {
      return new Proxy(reserved as unknown as postgres.TransactionSql, {
        get(target, prop, receiver) {
          if (prop === "begin") {
            return (
              nestedModeOrFn: string | ((nested: postgres.TransactionSql) => unknown),
              nestedFn?: (nested: postgres.TransactionSql) => unknown,
            ) => {
              const cb = typeof nestedModeOrFn === "function" ? nestedModeOrFn : nestedFn;
              if (typeof cb !== "function") {
                throw new TypeError("Transaction callback is required");
              }
              return runSavepoint(undefined, cb);
            };
          }
          if (prop === "savepoint") {
            return (
              nameOrFn: string | ((nested: postgres.TransactionSql) => unknown),
              nestedFn?: (nested: postgres.TransactionSql) => unknown,
            ) => {
              const name = typeof nameOrFn === "string" ? nameOrFn : undefined;
              const cb = typeof nameOrFn === "function" ? nameOrFn : nestedFn;
              if (typeof cb !== "function") {
                throw new TypeError("Savepoint callback is required");
              }
              return runSavepoint(name, cb);
            };
          }
          if (prop === "rollback") {
            return async () => {
              if (savepointName) {
                await reserved.unsafe(`ROLLBACK TO SAVEPOINT "${savepointName}"`);
              } else if (active) {
                active = false;
                await reserved.unsafe("ROLLBACK");
              }
            };
          }
          return Reflect.get(target, prop, receiver);
        },
        has(target, prop) {
          if (prop === "begin" || prop === "savepoint" || prop === "rollback") return true;
          return Reflect.has(target, prop);
        },
      });
    }

    await reserved.unsafe(mode ? `BEGIN ${mode}` : "BEGIN");
    try {
      const result = await fn(makeTx());
      if (active) {
        active = false;
        await reserved.unsafe("COMMIT");
      }
      return result;
    } catch (cause) {
      if (active) {
        active = false;
        await reserved.unsafe("ROLLBACK").catch(() => {});
      }
      throw cause;
    }
  };
}

/**
 * Wrap a reserved pooled coordination connection so callers can run tagged queries,
 * `drizzleTransaction(sql)`, and `sql.begin(...)` on the same pinned connection without
 * borrowing a second connection from the coordination pool.
 */
export function wrapReservedCoordinationSql(reserved: postgres.ReservedSql): postgres.Sql {
  const begin = beginOnReserved(reserved);
  return new Proxy(reserved as unknown as postgres.Sql, {
    get(target, prop, receiver) {
      if (prop === "begin") return begin;
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (prop === "begin") return true;
      return Reflect.has(target, prop);
    },
  });
}

/**
 * Reserve a pooled coordination connection associated with `database`, always releasing any
 * session advisory locks before returning the connection to the pool.
 */
export async function withCoordinationConnection<T>(
  database: CoordinationDatabase,
  run: (sql: postgres.Sql) => Promise<T>,
): Promise<T> {
  const entry = coordinationPools.get(database.client);
  if (entry && database.coordination === entry.defaultCoordination) {
    const reserved = await entry.getPool().reserve();
    const sql = wrapReservedCoordinationSql(reserved);
    try {
      return await run(sql);
    } finally {
      const unlocked = await reserved`SELECT pg_advisory_unlock_all()`
        .then(() => true)
        .catch(() => false);
      if (!unlocked) {
        await reserved`ROLLBACK`.catch(() => {});
        await reserved`SELECT pg_advisory_unlock_all()`.catch(() => {});
      }
      reserved.release();
    }
  }
  const connection = database.coordination();
  try {
    return await run(connection);
  } finally {
    await connection`SELECT pg_advisory_unlock_all()`.catch(() => {});
    await connection.end({ timeout: 1 });
  }
}

/**
 * Acquire a session advisory lock on a pooled coordination connection associated with `database`,
 * avoiding per-call TCP/Postgres handshakes while keeping connection usage bounded.
 */
export async function withAdvisoryLock<T>(
  database: CoordinationDatabase,
  lockKey: string,
  run: (sql: postgres.Sql) => Promise<T>,
  options?: AdvisoryLockOptions,
): Promise<T> {
  const hash = options?.hash ?? "64";
  return withCoordinationConnection(database, async (sql) => {
    if (hash === "64") {
      await sql`SELECT pg_advisory_lock(hashtextextended(${lockKey}, 0))`;
    } else {
      await sql`SELECT pg_advisory_lock(hashtext(${lockKey}))`;
    }
    return await run(sql);
  });
}

/**
 * Try to acquire a non-blocking session advisory lock on a pooled coordination connection.
 * Returns `{ acquired: false }` immediately when another session holds `lockKey`.
 */
export async function withTryAdvisoryLock<T>(
  database: CoordinationDatabase,
  lockKey: string,
  run: (sql: postgres.Sql) => Promise<T>,
  options?: AdvisoryLockOptions,
): Promise<TryAdvisoryLockResult<T>> {
  const hash = options?.hash ?? "64";
  return withCoordinationConnection(database, async (sql) => {
    const [row] =
      hash === "64"
        ? await sql<
            { acquired: boolean }[]
          >`SELECT pg_try_advisory_lock(hashtextextended(${lockKey}, 0)) AS acquired`
        : await sql<
            { acquired: boolean }[]
          >`SELECT pg_try_advisory_lock(hashtext(${lockKey})) AS acquired`;
    if (!row?.acquired) return { acquired: false };
    return { acquired: true, value: await run(sql) };
  });
}

export function createDatabase(max = 10) {
  const url = databaseURL();
  const client = postgres(url, { max });
  let coordinationPool: postgres.Sql | null = null;
  const getCoordinationPool = () => {
    if (!coordinationPool) {
      coordinationPool = postgres(url, { max: 16, idle_timeout: 20 });
      drizzleTransaction(coordinationPool);
    }
    return coordinationPool;
  };
  const coordination = () => {
    const connection = postgres(url, { max: 1, idle_timeout: 0 });
    // Configure the same codecs before its first raw or typed transaction.
    // Binding only the transaction cannot initialize its pool serializers.
    drizzleTransaction(connection);
    return connection;
  };
  coordinationPools.set(client, {
    getPool: getCoordinationPool,
    defaultCoordination: coordination,
  });
  const originalEnd = client.end.bind(client);
  client.end = (async (options?: { timeout?: number }) => {
    const pool = coordinationPool;
    coordinationPool = null;
    await Promise.all([originalEnd(options), pool ? pool.end(options).catch(() => {}) : undefined]);
  }) as typeof client.end;
  return {
    client,
    db: drizzleTransaction(client),
    coordination,
  };
}
