import { and, asc, eq, sql as expression, inArray, isNotNull, ne, or, type SQL } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { mcpSourceInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { authUser, libraryChoice, mcpServer, skill } from "#db/schema";
import {
  isLibraryChoiceVisible,
  NIL_UUID,
  type SkillRole,
  type SkillScope,
} from "#domain/skills-and-mcp";

export type LibraryKind = "skill" | "mcp";
export type SkillRow = typeof skill.$inferSelect;
export type MCPServerRow = typeof mcpServer.$inferSelect;
export type LibraryItemFailure = (
  code: "not-found" | "conflict" | "forbidden",
  message: string,
) => never;

export const mcpInvalidationReturning = {
  scope: mcpServer.scope,
  projectId: mcpServer.projectId,
  ownerId: mcpServer.ownerId,
  projectGrants: mcpServer.projectGrants,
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
  set: Partial<typeof mcpServer.$inferInsert> | Record<string, unknown>,
  extraWhere?: SQL | undefined,
  extraProjectIds?: readonly string[],
) {
  const [updated] = await db
    .update(mcpServer)
    .set(set as Partial<typeof mcpServer.$inferInsert>)
    .where(extraWhere ? and(eq(mcpServer.id, id), extraWhere) : eq(mcpServer.id, id))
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

export const listVisibleSkillsIn = (db: DbExecutor, userId: string, projectId?: string) =>
  db
    .select()
    .from(skill)
    .where(
      or(
        eq(skill.scope, "system"),
        eq(skill.ownerId, userId),
        projectId ? eq(skill.projectId, projectId) : undefined,
      ),
    )
    .orderBy(asc(skill.scope), asc(skill.id));

export const listVisibleMCPServersIn = (db: DbExecutor, userId: string, projectId?: string) =>
  db
    .select()
    .from(mcpServer)
    .where(
      or(
        eq(mcpServer.scope, "system"),
        eq(mcpServer.ownerId, userId),
        projectId ? eq(mcpServer.projectId, projectId) : undefined,
      ),
    )
    .orderBy(asc(mcpServer.scope), asc(mcpServer.id));

export async function listVisibleLibraryChoicesIn(
  db: DbExecutor,
  kind: LibraryKind,
  itemIds: readonly string[],
  userId: string,
  projectId?: string,
) {
  if (!itemIds.length) return [];
  const rows = await db
    .select()
    .from(libraryChoice)
    .where(and(eq(libraryChoice.itemKind, kind), inArray(libraryChoice.itemId, [...itemIds])));
  return rows
    .filter((row) => isLibraryChoiceVisible(row, userId, projectId))
    .map((row) => ({ libraryId: row.itemId, choice: row }));
}

type UpsertRevisionParams<Row> = {
  libraryId: string;
  revisionId: string;
  expectedRevision: number;
  scope: SkillScope;
  projectId?: string | undefined;
  userId: string;
  storedContent: Record<string, unknown>;
  digest: string;
  requireZeroOnCreate?: boolean;
  strictReplay?: boolean;
  verifyExisting?: (existing: Row) => Promise<void> | void;
  onInserted?: (inserted: Row) => Promise<void>;
  onUpdated?: (updated: Row) => Promise<void>;
  fail: LibraryItemFailure;
};

export async function upsertSkillCurrentRevisionIn(
  db: DbExecutor,
  p: UpsertRevisionParams<SkillRow>,
) {
  return upsertRevisionIn(db, skill, "skill", p);
}

export async function upsertMCPCurrentRevisionIn(
  db: DbExecutor,
  p: UpsertRevisionParams<MCPServerRow>,
) {
  return upsertRevisionIn(db, mcpServer, "mcp", p);
}

async function ensureLibraryRowIn<Row extends SkillRow>(
  db: DbExecutor,
  table: typeof skill | typeof mcpServer,
  kind: LibraryKind,
  p: UpsertRevisionParams<Row>,
): Promise<Row> {
  const load = async () =>
    (await db.select().from(table).where(eq(table.id, p.libraryId)))[0] as Row | undefined;
  let item = await load();
  if (!item) {
    if (p.requireZeroOnCreate && p.expectedRevision !== 0)
      p.fail("conflict", "The previous skill version is unavailable");
    const [inserted] = (await db
      .insert(table)
      .values({
        id: p.libraryId,
        scope: p.scope,
        ownerId: p.scope === "personal" ? p.userId : null,
        projectId: p.scope === "project" ? (p.projectId ?? null) : null,
      })
      .onConflictDoNothing({ target: table.id })
      .returning()) as Row[];
    if (inserted) {
      await p.onInserted?.(inserted);
      item = inserted;
    } else item = await load();
  }
  if (!item) p.fail("not-found", `${kind === "skill" ? "Skill" : "MCP"} not found`);
  await p.verifyExisting?.(item);
  return item;
}

async function upsertRevisionIn<Row extends SkillRow>(
  db: DbExecutor,
  table: typeof skill | typeof mcpServer,
  kind: LibraryKind,
  p: UpsertRevisionParams<Row>,
) {
  const isSkill = kind === "skill";
  const changedMsg = isSkill
    ? "This skill changed elsewhere. Reload before saving."
    : "The MCP entry changed. Reload before saving";
  const replayMsg = `${isSkill ? "Skill" : "MCP"} save identity was reused with different ${isSkill ? "input" : "content"}`;
  const item = await ensureLibraryRowIn(db, table, kind, p);

  const checkReplay = (row: Row) => {
    if (row.currentRevisionId !== p.revisionId) return null;
    const bad =
      row.currentContentDigest !== p.digest ||
      (p.strictReplay &&
        (row.latestRevision !== p.expectedRevision + 1 || row.currentCreatedBy !== p.userId));
    if (bad) p.fail("conflict", replayMsg);
    return { libraryId: row.id, revisionId: p.revisionId, item: row };
  };
  const replayed = checkReplay(item);
  if (replayed) return replayed;
  const [other] = await db
    .select({ id: table.id })
    .from(table)
    .where(and(ne(table.id, item.id), eq(table.currentRevisionId, p.revisionId)))
    .limit(1);
  if (other) p.fail("conflict", replayMsg);
  if (item.latestRevision !== p.expectedRevision) p.fail("conflict", changedMsg);

  const [updated] = (await db
    .update(table)
    .set({
      latestRevision: p.expectedRevision + 1,
      currentRevisionId: p.revisionId,
      currentContent: p.storedContent,
      currentContentDigest: p.digest,
      currentCreatedBy: p.userId,
      currentCreatedAt: new Date(),
    })
    .where(and(eq(table.id, item.id), eq(table.latestRevision, p.expectedRevision)))
    .returning()) as Row[];
  if (!updated) {
    const [latest] = (await db.select().from(table).where(eq(table.id, p.libraryId))) as Row[];
    const concurrentReplay = latest ? checkReplay(latest) : null;
    if (concurrentReplay) return concurrentReplay;
    p.fail("conflict", changedMsg);
  }
  await p.onUpdated?.(updated);
  return { libraryId: item.id, revisionId: p.revisionId, item: updated };
}

async function writeLibraryChoiceRow(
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
    beforeWrite?: (locked: SkillRow | MCPServerRow | undefined) => Promise<void>;
    fail: LibraryItemFailure;
    notFoundMessage: string;
  },
) {
  const table = p.kind === "skill" ? skill : mcpServer;
  const [locked] = await db.select().from(table).where(eq(table.id, p.libraryId));
  await p.beforeWrite?.(locked);
  if (!locked) p.fail("not-found", p.notFoundMessage);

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
  const [current] = await db.select().from(libraryChoice).where(pkWhere);

  if (p.expectedVersion !== undefined) {
    if ((current?.version ?? 0) !== p.expectedVersion)
      p.fail("conflict", "The MCP choice changed. Reload before saving");
    if (!current && p.state === "inherit") return { saved: true, updated: undefined };
  }

  await writeLibraryChoiceRow(db, pkWhere, current, { ...p, contextId, ownerId });

  const updated =
    p.kind === "mcp"
      ? {
          scope: locked.scope,
          projectId: locked.projectId,
          ownerId: locked.ownerId,
          projectGrants: (locked as MCPServerRow).projectGrants,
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
  const table = p.kind === "skill" ? skill : mcpServer;
  const [item] = await db
    .select({
      scope: table.scope,
      ownerId: table.ownerId,
      projectId: table.projectId,
    })
    .from(table)
    .where(eq(table.id, p.libraryId));
  if (!item) p.fail("not-found", p.kind === "skill" ? "Skill not found" : "MCP server not found");
  await p.authorize(item);
  if (p.kind === "mcp") {
    const [updated] = await db
      .update(mcpServer)
      .set({ coverKey: p.key })
      .where(eq(mcpServer.id, p.libraryId))
      .returning(mcpInvalidationReturning);
    await notifyMCPItemInvalidationIn(db, updated);
  } else {
    await db.update(skill).set({ coverKey: p.key }).where(eq(skill.id, p.libraryId));
  }
  return { coverKey: p.key };
}
