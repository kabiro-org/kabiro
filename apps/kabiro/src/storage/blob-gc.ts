import { sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { logFailure } from "../server/failure-log";
import { createPrivateObjects, objectStorageConfigured, type PrivateObjects } from "./objects";

const BLOB_PREFIX = "kabiro-blobs/v1/";
const DEFAULT_BLOB_GC_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BLOB_GC_MAX_DELETIONS = 200;

export type BlobGcDatabase = {
  db: Pick<ReturnType<typeof createDatabase>["db"], "execute">;
};

export type BlobGcOptions = {
  minAgeMs?: number;
  maxDeletions?: number;
  now?: () => number;
};

export type BlobGcResult = {
  scanned: number;
  deleted: number;
};

const REFERENCED_BLOB_KEYS_QUERY = sql`
  SELECT DISTINCT m[1] AS key
  FROM (
    SELECT meta::text AS raw FROM kabiro.agent_turn WHERE meta::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT text_content AS raw FROM kabiro.attachment WHERE text_content LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT transcript::text AS raw FROM kabiro.conversation_context WHERE transcript::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT generated_body AS raw FROM kabiro.knowledge_page WHERE generated_body LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT snapshot::text AS raw FROM kabiro.learning_case WHERE snapshot::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT input::text AS raw FROM kabiro.learning_review WHERE input::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT tools::text AS raw FROM kabiro.library_item WHERE tools::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT content::text AS raw FROM kabiro.library_revision WHERE content::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT meta::text AS raw FROM kabiro.monitoring_incident WHERE meta::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT knowledge_docs::text AS raw FROM kabiro.project_agent WHERE knowledge_docs::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT revisions::text AS raw FROM kabiro.project_agent WHERE revisions::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT output_text AS raw FROM kabiro.project_agent_run WHERE output_text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT steps::text AS raw FROM kabiro.project_agent_run WHERE steps::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT meta::text AS raw FROM kabiro.ticket_revision WHERE meta::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT cached_messages::text AS raw FROM kabiro.workspace_coding_session WHERE cached_messages::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT CASE
      WHEN octet_length(y_state) >= 17
        AND substring(y_state FROM 1 FOR 17) = convert_to('KABIRO_S3BLOB_V1:', 'UTF8')
      THEN convert_from(substring(y_state FROM 18), 'UTF8')
      ELSE ''
    END AS raw
    FROM kabiro.workspace_shared_document
    WHERE octet_length(y_state) >= 17
      AND substring(y_state FROM 1 FOR 17) = convert_to('KABIRO_S3BLOB_V1:', 'UTF8')
  ) AS blob_rows,
  LATERAL regexp_matches(blob_rows.raw, 'kabiro-blobs/v1/[a-z0-9/_.-]+', 'g') AS m
`;

async function collectReferencedBlobKeys(database: BlobGcDatabase): Promise<Set<string>> {
  const rows = await database.db.execute<{ key: string }>(REFERENCED_BLOB_KEYS_QUERY);
  const keys = new Set<string>();
  for (const row of rows) {
    if (typeof row.key === "string" && row.key.startsWith(BLOB_PREFIX)) keys.add(row.key);
  }
  return keys;
}

/**
 * Race-free periodic GC sweep for unreferenced content-addressed blobs under `kabiro-blobs/v1/`.
 * Only objects strictly older than `minAgeMs` (default 24h) are eligible so in-flight writes
 * and uncommitted PostgreSQL transactions are never touched.
 */
export async function sweepOrphanedBlobs(
  database: BlobGcDatabase,
  objects?: PrivateObjects,
  options?: BlobGcOptions,
): Promise<BlobGcResult> {
  if (!objects && !objectStorageConfigured()) return { scanned: 0, deleted: 0 };
  const store = objects ?? createPrivateObjects();
  const listed = await store.list(BLOB_PREFIX);
  const minAgeMs = options?.minAgeMs ?? DEFAULT_BLOB_GC_MIN_AGE_MS;
  const maxDeletions = options?.maxDeletions ?? DEFAULT_BLOB_GC_MAX_DELETIONS;
  const cutoffMs = (options?.now ?? Date.now)() - minAgeMs;
  const stale = listed.filter((entry) => entry.lastModified.getTime() < cutoffMs);
  if (stale.length === 0) return { scanned: listed.length, deleted: 0 };

  const referenced = await collectReferencedBlobKeys(database);
  const orphans = stale.filter((entry) => !referenced.has(entry.key)).slice(0, maxDeletions);
  let deleted = 0;
  for (const entry of orphans) {
    try {
      await store.remove(entry.key);
      deleted++;
    } catch (cause) {
      logFailure("Orphaned S3 blob deletion failed", cause, { key: entry.key });
    }
  }
  return { scanned: listed.length, deleted };
}
