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

export function databaseURL() {
  const { DATABASE_URL } = process.env;
  if (DATABASE_URL) return DATABASE_URL;
  if (process.env["NODE_ENV"] === "production")
    throw new Error("DATABASE_URL is required when NODE_ENV is production");
  return "postgresql://kabiro:kabiro-local-only@127.0.0.1:57432/kabiro";
}

const coordinationPools = new WeakMap<postgres.Sql, () => postgres.Sql>();

/**
 * Acquire a session advisory lock on a pooled coordination connection associated with `database`,
 * avoiding per-call TCP/Postgres handshakes while keeping connection usage bounded.
 */
export async function withAdvisoryLock<T>(
  database: Pick<ReturnType<typeof createDatabase>, "client" | "coordination">,
  lockKey: string,
  run: (sql: postgres.ReservedSql | postgres.Sql) => Promise<T>,
): Promise<T> {
  const getPool = coordinationPools.get(database.client);
  if (getPool) {
    const reserved = await getPool().reserve();
    try {
      await reserved`SELECT pg_advisory_lock(hashtext(${lockKey}))`;
      return await run(reserved);
    } finally {
      await reserved`SELECT pg_advisory_unlock_all()`.catch(() => {});
      reserved.release();
    }
  }
  const lock = database.coordination();
  try {
    await lock`SELECT pg_advisory_lock(hashtext(${lockKey}))`;
    return await run(lock);
  } finally {
    await lock`SELECT pg_advisory_unlock_all()`.catch(() => {});
    await lock.end({ timeout: 1 });
  }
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
  coordinationPools.set(client, getCoordinationPool);
  const originalEnd = client.end.bind(client);
  client.end = (async (options?: { timeout?: number }) => {
    const pool = coordinationPool;
    coordinationPool = null;
    await Promise.all([originalEnd(options), pool ? pool.end(options).catch(() => {}) : undefined]);
  }) as typeof client.end;
  return {
    client,
    db: drizzleTransaction(client),
    coordination: () => {
      const connection = postgres(url, { max: 1, idle_timeout: 0 });
      // Configure the same codecs before its first raw or typed transaction.
      // Binding only the transaction cannot initialize its pool serializers.
      drizzleTransaction(connection);
      return connection;
    },
  };
}
