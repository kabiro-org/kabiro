import { defineRelations } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  drizzle,
  PostgresJsDatabase,
  PostgresJsSession,
  postgresJsCodecs,
} from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

type DatabaseConnection = postgres.Sql | postgres.TransactionSql | postgres.ReservedSql;
export type DatabaseTransaction = postgres.TransactionSql;
const relations = defineRelations(schema);
type SchemaRelations = typeof relations;
const databases = new WeakMap<DatabaseConnection, PostgresJsDatabase<SchemaRelations>>();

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
): Omit<PostgresJsDatabase<SchemaRelations>, "transaction">;
export function drizzleTransaction(
  client: postgres.Sql | postgres.TransactionSql,
): PostgresJsDatabase<SchemaRelations>;
export function drizzleTransaction(client: DatabaseConnection) {
  const existing = databases.get(client);
  if (existing) return existing;
  // Root postgres.Sql exposes `options.parsers`; TransactionSql/ReservedSql do not.
  const db =
    "options" in client
      ? drizzle({ client: client as postgres.Sql, relations })
      : (() => {
          const txDialect = new PgDialect({
            codecs: postgresJsCodecs(client as unknown as postgres.Sql),
          });
          return Object.assign(
            new PostgresJsDatabase<SchemaRelations>(
              txDialect,
              new PostgresJsSession(client as unknown as postgres.Sql, txDialect, relations),
              relations,
            ),
            { $client: client },
          );
        })();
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

function resolveMaxConnections(options?: number | { max?: number | undefined }): number {
  const explicit = typeof options === "number" ? options : options?.max;
  if (explicit !== undefined) return explicit;
  const raw = process.env["KABIRO_DATABASE_MAX_CONNECTIONS"]?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10);
    if (parsed >= 1 && parsed <= 200) return parsed;
  }
  return 25;
}

export type Database = ReturnType<typeof createDatabase>;
export type DrizzleDb = Database["db"];
export type DrizzleTransaction = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];
export type DbExecutor = DrizzleDb | DrizzleTransaction;

export function createDatabase(options?: number | { max?: number | undefined }) {
  const client = postgres(databaseURL(), {
    max: resolveMaxConnections(options),
    idle_timeout: 30,
    max_lifetime: 1800,
    connect_timeout: 10,
    connection: { lock_timeout: 10_000 },
  });
  return { client, db: drizzleTransaction(client) };
}
