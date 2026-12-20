import { and, asc, eq, sql as expression, inArray, isNotNull, or, type SQL } from "drizzle-orm";
import { type DbExecutor, isUniqueViolation } from "#db/client";
import { mcpSourceInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { authUser, libraryChoice, libraryItem } from "#db/schema";
import {
  isLibraryChoiceVisible,
  NIL_UUID,
  type SkillRole,
  type SkillScope,
} from "#domain/skills-and-mcp";

type LibraryKind = "skill" | "mcp";
export type LibraryItemRow = typeof libraryItem.$inferSelect;
export type LibraryItemFailure = (
  code: "not-found" | "conflict" | "forbidden",
  message: string,
) => never;

export const libraryItemColumns = {
  id: libraryItem.id,
  kind: libraryItem.kind,
  scope: libraryItem.scope,
  ownerId: libraryItem.ownerId,
  projectId: libraryItem.projectId,
  coverKey: libraryItem.coverKey,
  latestRevision: libraryItem.latestRevision,
  currentRevisionId: libraryItem.currentRevisionId,
  currentContent: libraryItem.currentContent,
  currentContentDigest: libraryItem.currentContentDigest,
  currentCreatedBy: libraryItem.currentCreatedBy,
  connectionRevisionId: libraryItem.connectionRevisionId,
  connectionState: libraryItem.connectionState,
  connectionVersion: libraryItem.connectionVersion,
  secretKey: libraryItem.secretKey,
  tools: libraryItem.tools,
  allowedTools: libraryItem.allowedTools,
  projectGrants: libraryItem.projectGrants,
  authorizedBy: libraryItem.authorizedBy,
} as const;

const libraryChoiceColumns = {
  itemKind: libraryChoice.itemKind,
  itemId: libraryChoice.itemId,
  scope: libraryChoice.scope,
  contextId: libraryChoice.contextId,
  userId: libraryChoice.userId,
  role: libraryChoice.role,
  state: libraryChoice.state,
  revisionId: libraryChoice.revisionId,
  version: libraryChoice.version,
  createdBy: libraryChoice.createdBy,
  createdAt: libraryChoice.createdAt,
  updatedAt: libraryChoice.updatedAt,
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

const visibleLibraryItemsWhere = (kind: LibraryKind, userId: string, projectId?: string) =>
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
) => {
  const where = visibleLibraryItemsWhere("skill", userId, projectId);
  if (summaryOnly) {
    return db
      .select({
        id: libraryItem.id,
        kind: libraryItem.kind,
        scope: libraryItem.scope,
        ownerId: libraryItem.ownerId,
        projectId: libraryItem.projectId,
        coverKey: libraryItem.coverKey,
        currentRevisionId: libraryItem.currentRevisionId,
        latestRevision: libraryItem.latestRevision,
        currentContent: expression<
          typeof libraryItem.$inferSelect.currentContent
        >`${libraryItem.currentContent} - 'instructions' - 'references' - 'files' - 'sourceSkill'`,
        currentContentDigest: libraryItem.currentContentDigest,
      })
      .from(libraryItem)
      .where(where)
      .orderBy(asc(libraryItem.scope), asc(libraryItem.id));
  }
  return db
    .select(libraryItemColumns)
    .from(libraryItem)
    .where(where)
    .orderBy(asc(libraryItem.scope), asc(libraryItem.id));
};

export const listVisibleMCPServersIn = (db: DbExecutor, userId: string, projectId?: string) =>
  db
    .select(libraryItemColumns)
    .from(libraryItem)
    .where(visibleLibraryItemsWhere("mcp", userId, projectId))
    .orderBy(asc(libraryItem.scope), asc(libraryItem.id));

export async function listVisibleLibraryChoicesIn(
  db: DbExecutor,
  kind: LibraryKind,
  itemIds: readonly string[],
  userId: string,
  projectId?: string,
) {
  if (!itemIds.length) return [];
  const ctxId = projectId ?? NIL_UUID;
  const rows = await db
    .select(libraryChoiceColumns)
    .from(libraryChoice)
    .where(
      and(
        eq(libraryChoice.itemKind, kind),
        inArray(libraryChoice.itemId, [...itemIds]),
        or(
          eq(libraryChoice.scope, "system"),
          and(eq(libraryChoice.contextId, ctxId), eq(libraryChoice.scope, "project")),
          and(
            eq(libraryChoice.contextId, ctxId),
            eq(libraryChoice.scope, "personal"),
            eq(libraryChoice.userId, userId),
          ),
        ),
      ),
    );
  return rows
    .filter((row) => isLibraryChoiceVisible(row, userId, projectId))
    .map((row) => ({ libraryId: row.itemId, choice: row }));
}

type UpsertRevisionParams = {
  libraryId: string;
  revisionId: string;
  expectedRevision: number;
  scope: SkillScope;
  projectId?: string | undefined;
  userId: string;
  storedContent: Record<string, unknown>;
  digest: string;
  requireZeroOnCreate?: boolean;
  verifyExisting?: (existing: LibraryItemRow) => Promise<void> | void;
  onInserted?: (inserted: LibraryItemRow) => Promise<void>;
  onUpdated?: (updated: LibraryItemRow) => Promise<void>;
  fail: LibraryItemFailure;
};

export const upsertSkillCurrentRevisionIn = (db: DbExecutor, p: UpsertRevisionParams) =>
  upsertRevisionIn(db, "skill", p);

export const upsertMCPCurrentRevisionIn = (db: DbExecutor, p: UpsertRevisionParams) =>
  upsertRevisionIn(db, "mcp", p);

async function ensureLibraryRowIn(
  db: DbExecutor,
  kind: LibraryKind,
  p: UpsertRevisionParams,
): Promise<LibraryItemRow> {
  const load = async () =>
    (
      await db
        .select(libraryItemColumns)
        .from(libraryItem)
        .where(and(eq(libraryItem.id, p.libraryId), eq(libraryItem.kind, kind)))
    )[0];
  let item = await load();
  if (!item) {
    if (p.requireZeroOnCreate && p.expectedRevision !== 0)
      p.fail("conflict", "The previous skill version is unavailable");
    const [inserted] = await db
      .insert(libraryItem)
      .values({
        id: p.libraryId,
        kind,
        scope: p.scope,
        ownerId: p.scope === "personal" ? p.userId : null,
        projectId: p.scope === "project" ? (p.projectId ?? null) : null,
      })
      .onConflictDoNothing({ target: libraryItem.id })
      .returning();
    if (inserted) {
      await p.onInserted?.(inserted);
      item = inserted;
    } else item = await load();
  }
  if (!item) p.fail("not-found", `${kind === "skill" ? "Skill" : "MCP"} not found`);
  await p.verifyExisting?.(item);
  return item;
}

async function upsertRevisionIn(db: DbExecutor, kind: LibraryKind, p: UpsertRevisionParams) {
  const isSkill = kind === "skill";
  const changedMsg = isSkill
    ? "This skill changed elsewhere. Reload before saving."
    : "The MCP entry changed. Reload before saving";
  const item = await ensureLibraryRowIn(db, kind, p);
  if (item.currentRevisionId === p.revisionId)
    return { libraryId: item.id, revisionId: p.revisionId, item };
  if (item.latestRevision !== p.expectedRevision) p.fail("conflict", changedMsg);

  let updated: LibraryItemRow | undefined;
  try {
    [updated] = await db
      .update(libraryItem)
      .set({
        latestRevision: p.expectedRevision + 1,
        currentRevisionId: p.revisionId,
        currentContent: p.storedContent,
        currentContentDigest: p.digest,
        currentCreatedBy: p.userId,
      })
      .where(and(eq(libraryItem.id, item.id), eq(libraryItem.latestRevision, p.expectedRevision)))
      .returning();
  } catch (cause) {
    if (isUniqueViolation(cause)) p.fail("conflict", changedMsg);
    throw cause;
  }
  if (!updated) {
    const [latest] = await db
      .select(libraryItemColumns)
      .from(libraryItem)
      .where(eq(libraryItem.id, p.libraryId));
    if (latest?.currentRevisionId === p.revisionId)
      return { libraryId: latest.id, revisionId: p.revisionId, item: latest };
    p.fail("conflict", changedMsg);
  }
  await p.onUpdated?.(updated);
  return { libraryId: item.id, revisionId: p.revisionId, item: updated };
}

async function applyChoiceMutation(
  db: DbExecutor,
  pkWhere: SQL | undefined,
  current: typeof libraryChoice.$inferSelect | undefined,
  p: {
    kind: LibraryKind;
    libraryId: string;
    scope: SkillScope;
    contextId: string;
    ownerId: string;
    userId: string;
    role: SkillRole;
    state: "inherit" | "enable" | "disable" | "required";
    revisionId?: string | null;
    expectedVersion?: number;
    deleteOnInherit?: boolean;
    fail: LibraryItemFailure;
  },
) {
  if (p.deleteOnInherit && p.state === "inherit") {
    await db.delete(libraryChoice).where(pkWhere);
    return;
  }
  const nextVersion = p.expectedVersion !== undefined ? p.expectedVersion + 1 : 0;
  if (!current) {
    await db.insert(libraryChoice).values({
      itemKind: p.kind,
      itemId: p.libraryId,
      scope: p.scope,
      contextId: p.contextId,
      userId: p.ownerId,
      role: p.role,
      state: p.state,
      revisionId: p.revisionId ?? null,
      version: nextVersion,
      createdBy: p.userId,
    });
    return;
  }
  const where =
    p.expectedVersion !== undefined
      ? and(pkWhere, eq(libraryChoice.version, p.expectedVersion))
      : pkWhere;
  const [saved] = await db
    .update(libraryChoice)
    .set({
      state: p.state,
      revisionId: p.revisionId ?? null,
      version: nextVersion,
      updatedAt: expression`now()`,
    })
    .where(where)
    .returning({ itemId: libraryChoice.itemId });
  if (!saved && p.expectedVersion !== undefined)
    p.fail("conflict", "The MCP choice changed. Reload before saving");
}

export async function saveLibraryChoiceIn(
  db: DbExecutor,
  p: {
    kind: LibraryKind;
    libraryId: string;
    scope: SkillScope;
    projectId?: string | undefined;
    userId: string;
    role: SkillRole;
    state: "inherit" | "enable" | "disable" | "required";
    revisionId?: string | null;
    expectedVersion?: number;
    deleteOnInherit?: boolean;
    beforeWrite?: (item: LibraryItemRow | undefined) => Promise<void>;
    fail: LibraryItemFailure;
    notFoundMessage: string;
  },
) {
  const [item] = await db
    .select(libraryItemColumns)
    .from(libraryItem)
    .where(and(eq(libraryItem.id, p.libraryId), eq(libraryItem.kind, p.kind)));
  await p.beforeWrite?.(item);
  if (!item) p.fail("not-found", p.notFoundMessage);

  const contextId = p.scope === "system" ? NIL_UUID : (p.projectId ?? NIL_UUID);
  const ownerId = p.scope === "personal" ? p.userId : NIL_UUID;
  const pkWhere = and(
    eq(libraryChoice.itemKind, p.kind),
    eq(libraryChoice.itemId, p.libraryId),
    eq(libraryChoice.scope, p.scope),
    eq(libraryChoice.contextId, contextId),
    eq(libraryChoice.userId, ownerId),
    eq(libraryChoice.role, p.role),
  );
  const [current] = await db.select(libraryChoiceColumns).from(libraryChoice).where(pkWhere);

  if (p.expectedVersion !== undefined) {
    if ((current?.version ?? 0) !== p.expectedVersion)
      p.fail("conflict", "The MCP choice changed. Reload before saving");
    if (!current && p.state === "inherit") return { saved: true, updated: undefined };
  }

  await applyChoiceMutation(db, pkWhere, current, { ...p, contextId, ownerId });

  const updated =
    p.kind === "mcp"
      ? {
          scope: item.scope,
          projectId: item.projectId,
          ownerId: item.ownerId,
          projectGrants: item.projectGrants,
        }
      : undefined;
  return { saved: true, updated };
}

export async function saveLibraryCoverIn(
  db: DbExecutor,
  p: {
    kind: LibraryKind;
    libraryId: string;
    key: string;
    fail: LibraryItemFailure;
    authorize: (item: {
      scope: SkillScope;
      ownerId: string | null;
      projectId: string | null;
    }) => Promise<void>;
  },
) {
  const where = and(eq(libraryItem.id, p.libraryId), eq(libraryItem.kind, p.kind));
  const [item] = await db
    .select({
      scope: libraryItem.scope,
      ownerId: libraryItem.ownerId,
      projectId: libraryItem.projectId,
    })
    .from(libraryItem)
    .where(where);
  if (!item) p.fail("not-found", p.kind === "skill" ? "Skill not found" : "MCP server not found");
  await p.authorize(item);
  if (p.kind === "mcp") {
    const [updated] = await db
      .update(libraryItem)
      .set({ coverKey: p.key })
      .where(where)
      .returning(mcpInvalidationReturning);
    await notifyMCPItemInvalidationIn(db, updated);
  } else {
    await db.update(libraryItem).set({ coverKey: p.key }).where(where);
  }
  return { coverKey: p.key };
}
