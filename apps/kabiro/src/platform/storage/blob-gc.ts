import { sql } from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { logFailure } from "../server/failure-log";
import { createPrivateObjects, objectStorageConfigured, type PrivateObjects } from "./objects";

const BLOB_PREFIX = "kabiro-blobs/v1/";
const DEFAULT_BLOB_GC_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BLOB_GC_MAX_DELETIONS = 200;
const DEFAULT_BLOB_GC_MAX_PAGES = 50;

const storeContinuationTokens = new WeakMap<PrivateObjects, string>();
let defaultContinuationToken: string | undefined;

export type BlobGcDatabase = {
  db: Pick<ReturnType<typeof createDatabase>["db"], "execute">;
  client?: Pick<ReturnType<typeof createDatabase>["client"], "begin"> | undefined;
};

export type BlobGcOptions = {
  minAgeMs?: number;
  maxDeletions?: number;
  maxPages?: number;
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
    SELECT text_content AS raw FROM kabiro.attachment WHERE state <> 'deleted' AND text_content LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT contexts::text AS raw FROM kabiro.ticket_conversation WHERE contexts::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT generated_body AS raw FROM kabiro.knowledge_page WHERE generated_body LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT revisions::text AS raw FROM kabiro.knowledge_page WHERE revisions::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT snapshot::text AS raw FROM kabiro.learning_case WHERE snapshot::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT input::text AS raw FROM kabiro.learning_review WHERE input::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT tools::text AS raw FROM kabiro.library_item WHERE tools::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT revisions::text AS raw FROM kabiro.library_item WHERE revisions::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT meta::text AS raw FROM kabiro.monitoring_incident WHERE meta::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT knowledge_docs::text AS raw FROM kabiro.project_agent WHERE knowledge_docs::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT revisions::text AS raw FROM kabiro.project_agent WHERE revisions::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT skills::text AS raw FROM kabiro.project_agent WHERE skills::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT output_text AS raw FROM kabiro.project_agent_run WHERE output_text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT steps::text AS raw FROM kabiro.project_agent_run WHERE steps::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT meta::text AS raw FROM kabiro.ticket_revision WHERE meta::text LIKE '%kabiro-blobs/v1/%'
    UNION ALL
    SELECT cached_messages::text AS raw FROM kabiro.workspace_coding_session WHERE cached_messages::text LIKE '%kabiro-blobs/v1/%'
  ) AS blob_rows,
  LATERAL regexp_matches(blob_rows.raw, 'kabiro-blobs/v1/[a-z0-9/_.-]+', 'g') AS m
`;

export async function collectReferencedBlobKeys(database: BlobGcDatabase): Promise<Set<string>> {
  const rows = database.client
    ? await database.client.begin(async (tx) => {
        await tx`SET LOCAL statement_timeout = '30s'`;
        const result = await drizzleTransaction(tx).execute<{ key: string }>(
          REFERENCED_BLOB_KEYS_QUERY,
        );
        return [...result];
      })
    : await database.db.execute<{ key: string }>(REFERENCED_BLOB_KEYS_QUERY);
  const keys = new Set<string>();
  for (const row of rows) {
    if (typeof row.key === "string" && row.key.startsWith(BLOB_PREFIX)) keys.add(row.key);
  }
  return keys;
}

async function deleteOrphanEntries(
  store: PrivateObjects,
  entries: ReadonlyArray<{ key: string }>,
  referenced: ReadonlySet<string>,
  remainingBudget: number,
): Promise<number> {
  let deleted = 0;
  for (const entry of entries) {
    if (deleted >= remainingBudget) break;
    if (referenced.has(entry.key)) continue;
    try {
      await store.remove(entry.key);
      deleted++;
    } catch (cause) {
      logFailure("Orphaned S3 blob deletion failed", cause, { key: entry.key });
    }
  }
  return deleted;
}

function loadContinuationToken(objects: PrivateObjects | undefined): string | undefined {
  return objects ? storeContinuationTokens.get(objects) : defaultContinuationToken;
}

function saveContinuationToken(
  objects: PrivateObjects | undefined,
  cursor: string | undefined,
): void {
  if (!objects) {
    defaultContinuationToken = cursor;
    return;
  }
  if (cursor) storeContinuationTokens.set(objects, cursor);
  else storeContinuationTokens.delete(objects);
}

async function sweepUnpagedBlobs(
  database: BlobGcDatabase,
  store: PrivateObjects,
  cutoffMs: number,
  maxDeletions: number,
): Promise<BlobGcResult> {
  const listed = await store.list(BLOB_PREFIX);
  const stale = listed.filter((entry) => entry.lastModified.getTime() < cutoffMs);
  if (stale.length === 0) return { scanned: listed.length, deleted: 0 };
  const referenced = await collectReferencedBlobKeys(database);
  const deleted = await deleteOrphanEntries(store, stale, referenced, maxDeletions);
  return { scanned: listed.length, deleted };
}

/**
 * Race-free periodic GC sweep for unreferenced UUID-keyed blobs under `kabiro-blobs/v1/`.
 * Only objects strictly older than `minAgeMs` (default 24h) are eligible so in-flight writes
 * and uncommitted PostgreSQL transactions are never touched. Uses cursor-paginated listing
 * across sweeps so high-volume namespaces can never starve later ones past 50k objects.
 */
export async function sweepOrphanedBlobs(
  database: BlobGcDatabase,
  objects?: PrivateObjects,
  options?: BlobGcOptions,
): Promise<BlobGcResult> {
  if (!objects && !objectStorageConfigured()) return { scanned: 0, deleted: 0 };
  const store = objects ?? createPrivateObjects();
  const minAgeMs = options?.minAgeMs ?? DEFAULT_BLOB_GC_MIN_AGE_MS;
  const maxDeletions = options?.maxDeletions ?? DEFAULT_BLOB_GC_MAX_DELETIONS;
  const maxPages = options?.maxPages ?? DEFAULT_BLOB_GC_MAX_PAGES;
  const cutoffMs = (options?.now ?? Date.now)() - minAgeMs;

  if (!store.listPage) {
    return sweepUnpagedBlobs(database, store, cutoffMs, maxDeletions);
  }

  let cursor = loadContinuationToken(objects);
  let referenced: Set<string> | undefined;
  let scanned = 0;
  let deleted = 0;

  for (let page = 0; page < maxPages; page++) {
    const listed = await store.listPage(BLOB_PREFIX, cursor);
    scanned += listed.entries.length;
    const stale = listed.entries.filter((entry) => entry.lastModified.getTime() < cutoffMs);
    if (stale.length > 0 && deleted < maxDeletions) {
      referenced ??= await collectReferencedBlobKeys(database);
      deleted += await deleteOrphanEntries(store, stale, referenced, maxDeletions - deleted);
    }
    cursor = listed.nextContinuationToken;
    if (!cursor || deleted >= maxDeletions) break;
  }

  saveContinuationToken(objects, cursor);
  return { scanned, deleted };
}
