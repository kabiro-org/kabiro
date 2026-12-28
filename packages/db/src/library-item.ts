import { and, asc, eq, sql as expression, inArray, isNull, or } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { libraryChoice, libraryItem } from "#db/schema";
import type { SkillRole, SkillScope } from "#domain/skills-and-mcp";

export type LibraryItemRow = Pick<typeof libraryItem.$inferSelect, keyof typeof libraryItemColumns>;

const libraryItemColumns = {
  id: libraryItem.id,
  scope: libraryItem.scope,
  ownerId: libraryItem.ownerId,
  projectId: libraryItem.projectId,
  latestRevision: libraryItem.latestRevision,
  currentContent: libraryItem.currentContent,
} as const;

const visibleWhere = (userId: string, projectId?: string) =>
  or(
    eq(libraryItem.scope, "system"),
    eq(libraryItem.ownerId, userId),
    projectId ? eq(libraryItem.projectId, projectId) : undefined,
  );

export const listVisibleSkillsIn = (
  db: DbExecutor,
  userId: string,
  projectId?: string,
  summaryOnly = false,
) =>
  db
    .select(
      summaryOnly
        ? {
            id: libraryItem.id,
            scope: libraryItem.scope,
            ownerId: libraryItem.ownerId,
            projectId: libraryItem.projectId,
            latestRevision: libraryItem.latestRevision,
            currentContent: expression<
              typeof libraryItem.$inferSelect.currentContent
            >`${libraryItem.currentContent} - 'instructions' - 'references' - 'files' - 'sourceSkill'`,
          }
        : libraryItemColumns,
    )
    .from(libraryItem)
    .where(visibleWhere(userId, projectId))
    .orderBy(asc(libraryItem.scope), asc(libraryItem.id));

export async function listVisibleLibraryChoicesIn(
  db: DbExecutor,
  itemIds: readonly string[],
  userId: string,
  projectId?: string,
) {
  if (!itemIds.length) return [];
  const rows = await db
    .select({
      itemId: libraryChoice.itemId,
      scope: libraryChoice.scope,
      role: libraryChoice.role,
      state: libraryChoice.state,
    })
    .from(libraryChoice)
    .where(
      and(
        inArray(libraryChoice.itemId, [...itemIds]),
        or(
          eq(libraryChoice.scope, "system"),
          projectId
            ? and(eq(libraryChoice.projectId, projectId), eq(libraryChoice.scope, "project"))
            : undefined,
          and(
            projectId ? eq(libraryChoice.projectId, projectId) : isNull(libraryChoice.projectId),
            eq(libraryChoice.scope, "personal"),
            eq(libraryChoice.userId, userId),
          ),
        ),
      ),
    );
  return rows.map((choice) => ({ libraryId: choice.itemId, choice }));
}

export async function getLibraryItemIn(db: DbExecutor, id: string) {
  const [row] = await db.select(libraryItemColumns).from(libraryItem).where(eq(libraryItem.id, id));
  return row;
}

export async function upsertLibraryItemIn(
  db: DbExecutor,
  p: {
    libraryId: string;
    scope: SkillScope;
    projectId?: string | undefined;
    userId: string;
    storedContent: Record<string, unknown>;
  },
): Promise<LibraryItemRow> {
  const existing = await getLibraryItemIn(db, p.libraryId);
  if (!existing) {
    const [created] = await db
      .insert(libraryItem)
      .values({
        id: p.libraryId,
        scope: p.scope,
        ownerId: p.scope === "personal" ? p.userId : null,
        projectId: p.scope === "project" ? (p.projectId ?? null) : null,
        latestRevision: 1,
        currentContent: p.storedContent,
      })
      .returning(libraryItemColumns);
    if (!created) throw new Error("Failed to create library item");
    return created;
  }
  const [updated] = await db
    .update(libraryItem)
    .set({
      latestRevision: existing.latestRevision + 1,
      currentContent: p.storedContent,
    })
    .where(eq(libraryItem.id, existing.id))
    .returning(libraryItemColumns);
  if (!updated) throw new Error("Failed to update library item");
  return updated;
}

export async function saveLibraryChoiceIn(
  db: DbExecutor,
  p: {
    libraryId: string;
    scope: SkillScope;
    projectId?: string | undefined;
    userId: string;
    role: SkillRole;
    state: "inherit" | "enable" | "disable";
  },
): Promise<void> {
  const projectId = p.scope === "system" ? null : (p.projectId ?? null);
  const ownerId = p.scope === "personal" ? p.userId : null;
  const pkWhere = and(
    eq(libraryChoice.itemId, p.libraryId),
    eq(libraryChoice.scope, p.scope),
    projectId ? eq(libraryChoice.projectId, projectId) : isNull(libraryChoice.projectId),
    ownerId ? eq(libraryChoice.userId, ownerId) : isNull(libraryChoice.userId),
    eq(libraryChoice.role, p.role),
  );
  if (p.state === "inherit") {
    await db.delete(libraryChoice).where(pkWhere);
    return;
  }
  const [updated] = await db
    .update(libraryChoice)
    .set({ state: p.state, updatedAt: expression`now()` })
    .where(pkWhere)
    .returning({ id: libraryChoice.id });
  if (updated) return;
  await db.insert(libraryChoice).values({
    id: crypto.randomUUID(),
    itemId: p.libraryId,
    scope: p.scope,
    projectId,
    userId: ownerId,
    role: p.role,
    state: p.state,
    createdBy: p.userId,
  });
}
