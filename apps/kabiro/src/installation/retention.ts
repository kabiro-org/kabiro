import { and, inArray, isNotNull, lt, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { operation } from "#db/schema";

const TRANSIENT_COMPLETED_OPERATION_KINDS = [
  "workspace.personal_git",
  "workspace.command",
  "workspace.file_transfer",
  "workspace.file_op",
  "mcp.oauth_flow",
  "runtime.actor_rpc",
  "runtime.compute_wait",
  "attachments.draft",
  "access.change_editing_request",
] as const;

const RETENTION_DAYS = 30;
const BATCH_LIMIT = 500;

/**
 * Bounded periodic retention sweep for settled transient command/RPC receipts
 * stored in `kabiro.operation`. Never touches active rows or durable records.
 */
export async function pruneCompletedOperations(database: ReturnType<typeof createDatabase>) {
  const candidates = await database.db
    .select({ id: operation.id })
    .from(operation)
    .where(
      and(
        inArray(operation.kind, [...TRANSIENT_COMPLETED_OPERATION_KINDS]),
        isNotNull(operation.completedAt),
        lt(operation.completedAt, sql`now() - ${RETENTION_DAYS} * interval '1 day'`),
      ),
    )
    .limit(BATCH_LIMIT);
  if (!candidates.length) return 0;
  await database.db.delete(operation).where(
    inArray(
      operation.id,
      candidates.map((row) => row.id),
    ),
  );
  return candidates.length;
}
