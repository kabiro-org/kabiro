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

const DEFAULT_MAX_CONNECTIONS = 25;
const MIN_MAX_CONNECTIONS = 1;
const MAX_MAX_CONNECTIONS = 200;
const DEFAULT_IDLE_TIMEOUT_SECONDS = 30;
const DEFAULT_MAX_LIFETIME_SECONDS = 1800;
const DEFAULT_CONNECT_TIMEOUT_SECONDS = 10;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

function resolveMaxConnections(options?: number | { max?: number | undefined }): number {
  const explicit = typeof options === "number" ? options : options?.max;
  if (explicit !== undefined) return explicit;
  const raw = process.env["KABIRO_DATABASE_MAX_CONNECTIONS"]?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (parsed >= MIN_MAX_CONNECTIONS && parsed <= MAX_MAX_CONNECTIONS) return parsed;
  }
  return DEFAULT_MAX_CONNECTIONS;
}

export function createDatabase(options?: number | { max?: number | undefined }) {
  const url = databaseURL();
  const client = postgres(url, {
    max: resolveMaxConnections(options),
    idle_timeout: DEFAULT_IDLE_TIMEOUT_SECONDS,
    max_lifetime: DEFAULT_MAX_LIFETIME_SECONDS,
    connect_timeout: DEFAULT_CONNECT_TIMEOUT_SECONDS,
    connection: {
      lock_timeout: DEFAULT_LOCK_TIMEOUT_MS,
    },
  });
  const coordination = () => {
    const connection = postgres(url, { max: 1, idle_timeout: 0 });
    // Configure the same codecs before its first raw or typed transaction.
    // Binding only the transaction cannot initialize its pool serializers.
    drizzleTransaction(connection);
    return connection;
  };
  return {
    client,
    db: drizzleTransaction(client),
    coordination,
  };
}
