import { defineRelations } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema";

const relations = defineRelations(schema);

/** True when `cause` (or any wrapped `.cause`) is a PostgreSQL unique_violation (`23505`). */
export function isUniqueViolation(cause: unknown): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    if ("code" in current && (current as { code?: unknown }).code === "23505") return true;
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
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

type Database = ReturnType<typeof createDatabase>;
type DrizzleDb = Database["db"];
type DrizzleTransaction = Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];
export type DbExecutor = DrizzleDb | DrizzleTransaction;

declare const transactionExecutor: unique symbol;
/** A transaction-scoped executor; the outer connection pool cannot satisfy this type. */
export type TxExecutor = DrizzleTransaction & { readonly [transactionExecutor]: true };

/** Retry database-only work after PostgreSQL SSI rejects a concurrent transaction. */
export async function runSerializableTransaction<T>(
  db: DrizzleDb,
  fn: (tx: TxExecutor) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction((tx) => fn(tx as TxExecutor), { isolationLevel: "serializable" });
    } catch (cause) {
      let current: unknown = cause;
      let serializationFailure = false;
      for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
        if ("code" in current && current.code === "40001") serializationFailure = true;
        current = "cause" in current ? current.cause : undefined;
      }
      if (!serializationFailure || attempt >= 4) throw cause;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(250, 10 * 2 ** attempt) + Math.floor(Math.random() * 15)),
      );
    }
  }
}

export function createDatabase(options?: number | { max?: number | undefined }) {
  const client = postgres(databaseURL(), {
    max: resolveMaxConnections(options),
    idle_timeout: 30,
    max_lifetime: 1800,
    connect_timeout: 10,
    connection: {
      application_name: "kabiro",
      lock_timeout: 10_000,
      statement_timeout: 30_000,
      idle_in_transaction_session_timeout: 30_000,
    },
  });
  return { client, db: drizzle({ client, relations }) };
}
