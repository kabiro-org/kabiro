import {
  createTableRelationsHelpers,
  type ExtractTablesWithRelations,
  extractTablesRelationalConfig,
  type Query,
} from "drizzle-orm";
import type { WithCacheConfig } from "drizzle-orm/cache/core/types";
import {
  PgDialect,
  type PgTransactionConfig,
  type PreparedQueryConfig,
  type SelectedFieldsOrdered,
} from "drizzle-orm/pg-core";
import {
  drizzle,
  PostgresJsDatabase,
  PostgresJsSession,
  PostgresJsTransaction,
} from "drizzle-orm/postgres-js";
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

const MAX_PREPARABLE_SQL_LENGTH = 4096;
const UNPREPARABLE_SQL_RE =
  /\b(?:in\s*\(\s*\$\d+|array\s*\[\s*\$\d+|set\s+local\b|create\s+|alter\s+|drop\s+|truncate\s+)/i;
const MULTI_ROW_VALUES_RE = /\bvalues\s*\(.*\)\s*,\s*\(/is;

export function shouldPrepareQuery(sql: string): boolean {
  return (
    sql.length <= MAX_PREPARABLE_SQL_LENGTH &&
    !UNPREPARABLE_SQL_RE.test(sql) &&
    !MULTI_ROW_VALUES_RE.test(sql)
  );
}

class PreparedPostgresJsTransaction extends PostgresJsTransaction<
  typeof schema,
  typeof tables.tables
> {
  constructor(
    private readonly txDialect: PgDialect,
    private readonly txClient: postgres.TransactionSql,
    session: PreparedPostgresJsSession,
    nestedIndex = 0,
  ) {
    super(
      txDialect,
      session as unknown as ConstructorParameters<
        typeof PostgresJsTransaction<typeof schema, typeof tables.tables>
      >[1],
      relationalSchema,
      nestedIndex,
    );
  }

  override transaction<T>(
    transaction: (tx: PostgresJsTransaction<typeof schema, typeof tables.tables>) => Promise<T>,
  ): Promise<T> {
    return this.txClient.savepoint((client) => {
      const txClient = client as unknown as postgres.TransactionSql;
      return transaction(
        new PreparedPostgresJsTransaction(
          this.txDialect,
          txClient,
          new PreparedPostgresJsSession(
            txClient as unknown as postgres.Sql,
            this.txDialect,
            relationalSchema,
          ),
          this.nestedIndex + 1,
        ),
      );
    }) as Promise<T>;
  }
}

class PreparedPostgresJsSession extends PostgresJsSession<
  postgres.Sql,
  typeof schema,
  typeof tables.tables
> {
  override prepareQuery<T extends PreparedQueryConfig = PreparedQueryConfig>(
    query: Query,
    fields: SelectedFieldsOrdered | undefined,
    name: string | undefined,
    isResponseInArrayMode: boolean,
    customResultMapper?: (rows: unknown[][]) => T["execute"],
    queryMetadata?: { type: "select" | "update" | "delete" | "insert"; tables: string[] },
    cacheConfig?: WithCacheConfig,
  ) {
    const prepare = name !== undefined || shouldPrepareQuery(query.sql);
    return super.prepareQuery(
      query,
      fields,
      prepare ? (name ?? "__kabiro_prepared__") : undefined,
      isResponseInArrayMode,
      customResultMapper,
      queryMetadata,
      cacheConfig,
    );
  }

  override transaction<T>(
    transaction: (tx: PostgresJsTransaction<typeof schema, typeof tables.tables>) => Promise<T>,
    config?: PgTransactionConfig,
  ): Promise<T> {
    return this.client.begin(async (client) => {
      const session = new PreparedPostgresJsSession(
        client as unknown as postgres.Sql,
        this.dialect,
        relationalSchema,
      );
      const tx = new PreparedPostgresJsTransaction(this.dialect, client, session);
      if (config) await tx.setTransaction(config);
      return transaction(tx);
    }) as Promise<T>;
  }
}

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
  if ("options" in client) drizzle(client, { schema });
  const db = new PostgresJsDatabase<typeof schema>(
    dialect,
    new PreparedPostgresJsSession(client as unknown as postgres.Sql, dialect, relationalSchema),
    relationalSchema,
  );
  (db as PostgresJsDatabase<typeof schema> & { $client: DatabaseConnection }).$client = client;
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
