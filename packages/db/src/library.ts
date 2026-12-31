import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { DbExecutor } from "./client";
import { libraryChoice, libraryItem } from "./schema";

export type LibraryKind = "skill" | "mcp";
export type LibraryScope = "system" | "project" | "personal";
export type LibraryRole = "planning" | "build";

export const visibleLibraryWhere = (kind: LibraryKind, userId: string, projectId?: string) =>
  and(
    eq(libraryItem.kind, kind),
    or(
      eq(libraryItem.scope, "system"),
      eq(libraryItem.ownerId, userId),
      projectId ? eq(libraryItem.projectId, projectId) : undefined,
    ),
  );

export async function listLibraryChoicesIn(
  db: DbExecutor,
  itemIds: readonly string[],
  userId: string,
  projectId?: string,
) {
  if (!itemIds.length) return [];
  return db
    .select({
      libraryId: libraryChoice.itemId,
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
            ? and(eq(libraryChoice.scope, "project"), eq(libraryChoice.projectId, projectId))
            : undefined,
          and(
            eq(libraryChoice.scope, "personal"),
            eq(libraryChoice.userId, userId),
            projectId ? eq(libraryChoice.projectId, projectId) : isNull(libraryChoice.projectId),
          ),
        ),
      ),
    );
}

export async function saveLibraryChoiceIn(
  db: DbExecutor,
  input: {
    readonly libraryId: string;
    readonly scope: LibraryScope;
    readonly projectId?: string | undefined;
    readonly role: LibraryRole;
    readonly state: "inherit" | "enable" | "disable";
  },
  userId: string,
): Promise<void> {
  const scopedProject = input.scope === "system" ? null : (input.projectId ?? null);
  const scopedUser = input.scope === "personal" ? userId : null;
  if (input.state === "inherit") {
    await db
      .delete(libraryChoice)
      .where(
        and(
          eq(libraryChoice.itemId, input.libraryId),
          eq(libraryChoice.scope, input.scope),
          eq(libraryChoice.role, input.role),
          scopedProject
            ? eq(libraryChoice.projectId, scopedProject)
            : isNull(libraryChoice.projectId),
          scopedUser ? eq(libraryChoice.userId, scopedUser) : isNull(libraryChoice.userId),
        ),
      );
    return;
  }
  await db
    .insert(libraryChoice)
    .values({
      id: crypto.randomUUID(),
      itemId: input.libraryId,
      scope: input.scope,
      projectId: scopedProject,
      userId: scopedUser,
      role: input.role,
      state: input.state,
    })
    .onConflictDoUpdate({
      target: [
        libraryChoice.itemId,
        libraryChoice.scope,
        libraryChoice.projectId,
        libraryChoice.userId,
        libraryChoice.role,
      ],
      set: { state: input.state },
    });
}
