import {
  and,
  asc,
  eq,
  sql as expression,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
} from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { mcpSourceInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { authUser, libraryChoice, libraryItem } from "#db/schema";
import type { SkillRole, SkillScope } from "#domain/skills-and-mcp";

type LibraryKind = "skill" | "mcp";
export type LibraryItemRow = Pick<typeof libraryItem.$inferSelect, keyof typeof libraryItemColumns>;

const libraryItemColumns = {
  id: libraryItem.id,
  kind: libraryItem.kind,
  scope: libraryItem.scope,
  ownerId: libraryItem.ownerId,
  projectId: libraryItem.projectId,
  latestRevision: libraryItem.latestRevision,
  currentContent: libraryItem.currentContent,
  currentCreatedBy: libraryItem.currentCreatedBy,
  connectionState: libraryItem.connectionState,
  secretKey: libraryItem.secretKey,
  tools: libraryItem.tools,
  allowedTools: libraryItem.allowedTools,
  projectGrants: libraryItem.projectGrants,
  authorizedBy: libraryItem.authorizedBy,
} as const;

export const mcpInvalidationReturning = {
  scope: libraryItem.scope,
  projectId: libraryItem.projectId,
  ownerId: libraryItem.ownerId,
  projectGrants: libraryItem.projectGrants,
} as const;

export async function notifyMCPItemInvalidationIn(
  target: Parameters<typeof notifyInvalidation>[0],
  item:
    | {
        scope: SkillScope;
        projectId: string | null;
        ownerId: string | null;
        projectGrants: Record<string, unknown> | null;
      }
    | undefined,
  extraProjectIds: readonly string[] = [],
) {
  if (!item) return;
  const grantedProjectIds = extraProjectIds.length
    ? new Set([...Object.keys(item.projectGrants ?? {}), ...extraProjectIds])
    : Object.keys(item.projectGrants ?? {});
  await notifyInvalidation(
    target,
    mcpSourceInvalidationEvents({
      scope: item.scope,
      projectId: item.projectId,
      ownerId: item.ownerId,
      grantedProjectIds,
    }),
  );
}

export async function updateMCPItemIn(
  db: DbExecutor,
  id: string,
  set: Partial<typeof libraryItem.$inferInsert> | Record<string, unknown>,
  extraWhere?: SQL | undefined,
  extraProjectIds?: readonly string[],
) {
  const base = and(eq(libraryItem.id, id), eq(libraryItem.kind, "mcp"));
  const [updated] = await db
    .update(libraryItem)
    .set(set as Partial<typeof libraryItem.$inferInsert>)
    .where(extraWhere ? and(base, extraWhere) : base)
    .returning(mcpInvalidationReturning);
  await notifyMCPItemInvalidationIn(db, updated, extraProjectIds);
  return updated;
}

export async function isAdministratorIn(db: DbExecutor, userId: string) {
  const [admin] = await db
    .select({ userId: authUser.id })
    .from(authUser)
    .where(and(eq(authUser.id, userId), isNotNull(authUser.administratorSince)));
  return Boolean(admin);
}

const visibleWhere = (kind: LibraryKind, userId: string, projectId?: string) =>
  and(
    eq(libraryItem.kind, kind),
    or(
      eq(libraryItem.scope, "system"),
      eq(libraryItem.ownerId, userId),
      projectId ? eq(libraryItem.projectId, projectId) : undefined,
    ),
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
            kind: libraryItem.kind,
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
    .where(visibleWhere("skill", userId, projectId))
    .orderBy(asc(libraryItem.scope), asc(libraryItem.id));

export const listVisibleMCPServersIn = (db: DbExecutor, userId: string, projectId?: string) =>
  db
    .select(libraryItemColumns)
    .from(libraryItem)
    .where(visibleWhere("mcp", userId, projectId))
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

export async function getLibraryItemIn(db: DbExecutor, kind: LibraryKind, id: string) {
  const [row] = await db
    .select(libraryItemColumns)
    .from(libraryItem)
    .where(and(eq(libraryItem.id, id), eq(libraryItem.kind, kind)));
  return row;
}

export async function upsertLibraryItemIn(
  db: DbExecutor,
  kind: LibraryKind,
  p: {
    libraryId: string;
    scope: SkillScope;
    projectId?: string | undefined;
    userId: string;
    storedContent: Record<string, unknown>;
    reconnectOnChange?: boolean;
  },
): Promise<LibraryItemRow> {
  const existing = await getLibraryItemIn(db, kind, p.libraryId);
  if (!existing) {
    const [created] = await db
      .insert(libraryItem)
      .values({
        id: p.libraryId,
        kind,
        scope: p.scope,
        ownerId: p.scope === "personal" ? p.userId : null,
        projectId: p.scope === "project" ? (p.projectId ?? null) : null,
        latestRevision: 1,
        currentContent: p.storedContent,
        currentCreatedBy: p.userId,
      })
      .returning(libraryItemColumns);
    if (!created) throw new Error("Failed to create library item");
    return created;
  }
  const reconnect =
    p.reconnectOnChange &&
    existing.connectionState !== null &&
    existing.connectionState !== "revoked";
  const [updated] = await db
    .update(libraryItem)
    .set({
      latestRevision: existing.latestRevision + 1,
      currentContent: p.storedContent,
      currentCreatedBy: p.userId,
      ...(reconnect ? { connectionState: "reconnect" as const } : {}),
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
    .returning({ itemId: libraryChoice.itemId });
  if (!updated) {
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
}
