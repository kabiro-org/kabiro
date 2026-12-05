import type { RetentionConfig } from "@mastra/core/storage";
import { PostgresStore } from "@mastra/pg";

export const MASTRA_PG_SCHEMA = "mastra";

export const MASTRA_STORAGE_RETENTION = {
  workflows: {
    workflowSnapshot: { maxAge: "14d", batchSize: 200 },
    runOwnership: { maxAge: "7d", batchSize: 500 },
  },
} satisfies RetentionConfig;

export interface MastraPostgresStoreOptions {
  connectionString: string;
  schemaName?: string;
  max?: number;
}

/**
 * Initializes Mastra's PostgreSQL store in its own isolated schema (`mastra`)
 * so Drizzle (`kabiro`/`auth`) and Zero publications remain untouched.
 */
export async function createMastraPostgresStore(options: MastraPostgresStoreOptions) {
  const schemaName = options.schemaName ?? MASTRA_PG_SCHEMA;
  const store = new PostgresStore({
    id: `kabiro-mastra-pg:${schemaName}`,
    connectionString: options.connectionString,
    schemaName,
    max: options.max ?? 5,
    idleTimeoutMillis: 30_000,
    retention: MASTRA_STORAGE_RETENTION,
  });
  await store.init();
  // JSONB workflow snapshots churn dead tuples fast during multi-step runs;
  // tune autovacuum aggressively when this role owns the table.
  await store.db
    .none(
      `ALTER TABLE "${schemaName}"."mastra_workflow_snapshot" SET (
        autovacuum_vacuum_scale_factor = 0.01,
        toast.autovacuum_vacuum_scale_factor = 0.01
      )`,
    )
    .catch(() => {});
  return store;
}
