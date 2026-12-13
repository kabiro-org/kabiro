import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { mcpSourceInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { libraryItem } from "#db/schema";
import { type LibraryCoverKey, libraryCoverState } from "#domain/skills-and-mcp";
import { CommandError } from "../../shared/command-error";

type LibraryKind = "skill" | "mcp";

const coverInvalidationReturning = {
  scope: libraryItem.scope,
  projectId: libraryItem.projectId,
  ownerId: libraryItem.ownerId,
  projectGrants: libraryItem.projectGrants,
} as const;

async function notifyMCPCoverInvalidation(
  sql: DatabaseTransaction,
  kind: LibraryKind,
  updated:
    | {
        scope: "system" | "project" | "personal";
        projectId: string | null;
        ownerId: string | null;
        projectGrants: Record<string, unknown> | null;
      }
    | undefined,
) {
  if (kind !== "mcp" || !updated) return;
  await notifyInvalidation(
    sql,
    mcpSourceInvalidationEvents({
      scope: updated.scope,
      projectId: updated.projectId,
      ownerId: updated.ownerId,
      grantedProjectIds: Object.keys(updated.projectGrants ?? {}),
    }),
  );
}

export async function libraryCoversIn(
  sql: DatabaseTransaction,
  kind: LibraryKind,
  libraryIds: string[],
) {
  if (!libraryIds.length) return new Map();
  const rows = await drizzleTransaction(sql)
    .select({
      libraryId: libraryItem.id,
      key: libraryItem.coverKey,
      version: libraryItem.coverVersion,
    })
    .from(libraryItem)
    .where(
      and(
        eq(libraryItem.kind, kind),
        inArray(libraryItem.id, libraryIds),
        isNotNull(libraryItem.coverKey),
      ),
    );
  return new Map(rows.map((row) => [row.libraryId, libraryCoverState.parse(row)]));
}

export async function initializeLibraryCoverIn(
  sql: DatabaseTransaction,
  kind: LibraryKind,
  libraryId: string,
  key: LibraryCoverKey,
  userId: string,
) {
  const [updated] = await drizzleTransaction(sql)
    .update(libraryItem)
    .set({ coverKey: key, coverVersion: 1, coverUpdatedBy: userId })
    .where(
      and(eq(libraryItem.kind, kind), eq(libraryItem.id, libraryId), isNull(libraryItem.coverKey)),
    )
    .returning(coverInvalidationReturning);
  await notifyMCPCoverInvalidation(sql, kind, updated);
}

// Callers authorize the owning library and hold its existing write lock.
// Cover changes deliberately never touch content revisions, choices or connections.
export async function saveLibraryCoverIn(
  sql: DatabaseTransaction,
  kind: LibraryKind,
  input: { libraryId: string; key: LibraryCoverKey; expectedVersion: number },
  userId: string,
) {
  const db = drizzleTransaction(sql);
  const [current] = await db
    .select({
      key: libraryItem.coverKey,
      version: libraryItem.coverVersion,
      updatedBy: libraryItem.coverUpdatedBy,
    })
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, kind), eq(libraryItem.id, input.libraryId)))
    .for("update");
  if ((current?.version ?? 0) !== input.expectedVersion) {
    if (
      current?.version === input.expectedVersion + 1 &&
      current.key === input.key &&
      current.updatedBy === userId
    )
      return { saved: true };
    throw new CommandError("conflict", "This cover changed elsewhere. Reload before saving.");
  }
  if (current?.key === input.key) return { saved: true };
  const [updated] = await db
    .update(libraryItem)
    .set({
      coverKey: input.key,
      coverVersion: input.expectedVersion + 1,
      coverUpdatedBy: userId,
    })
    .where(and(eq(libraryItem.kind, kind), eq(libraryItem.id, input.libraryId)))
    .returning(coverInvalidationReturning);
  await notifyMCPCoverInvalidation(sql, kind, updated);
  return { saved: true };
}
