import { and, asc, eq, sql as expression, isNotNull, ne, or, type SQL } from "drizzle-orm";
import {
  type createDatabase,
  type DatabaseTransaction,
  type DbExecutor,
  drizzleTransaction,
} from "#db/client";
import { mcpSourceInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { authUser, type LibraryChoiceRecord, libraryItem } from "#db/schema";
import {
  buildLibraryChoiceRecord,
  isLibraryChoiceVisible,
  libraryChoiceKey,
  NIL_UUID,
  type SkillRole,
  type SkillScope,
} from "#domain/skills-and-mcp";

export type LibraryKind = "skill" | "mcp";
export type LibraryItemRow = typeof libraryItem.$inferSelect;
export type LibraryItemFailure = (
  code: "not-found" | "conflict" | "forbidden",
  message: string,
) => never;

export const libraryInvalidationReturning = {
  scope: libraryItem.scope,
  projectId: libraryItem.projectId,
  ownerId: libraryItem.ownerId,
  projectGrants: libraryItem.projectGrants,
} as const;

export const libraryItemWhere = (kind: LibraryKind, id: string) =>
  and(eq(libraryItem.kind, kind), eq(libraryItem.id, id));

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
  db: ReturnType<typeof createDatabase>["db"] | ReturnType<typeof drizzleTransaction>,
  id: string,
  set: Partial<typeof libraryItem.$inferInsert> | Record<string, unknown>,
  extraWhere?: SQL | undefined,
  extraProjectIds?: readonly string[],
) {
  const [updated] = await db
    .update(libraryItem)
    .set(set as Partial<typeof libraryItem.$inferInsert>)
    .where(extraWhere ? and(libraryItemWhere("mcp", id), extraWhere) : libraryItemWhere("mcp", id))
    .returning(libraryInvalidationReturning);
  await notifyMCPItemInvalidationIn(db, updated, extraProjectIds);
  return updated;
}

export async function isAdministratorIn(sql: DatabaseTransaction, userId: string) {
  const [admin] = await drizzleTransaction(sql)
    .select({ userId: authUser.id })
    .from(authUser)
    .where(and(eq(authUser.id, userId), isNotNull(authUser.administratorSince)));
  return Boolean(admin);
}

export const listVisibleLibraryItemsIn = (
  sql: DatabaseTransaction,
  kind: LibraryKind,
  userId: string,
  projectId?: string,
) =>
  drizzleTransaction(sql)
    .select()
    .from(libraryItem)
    .where(
      and(
        eq(libraryItem.kind, kind),
        or(
          eq(libraryItem.scope, "system"),
          eq(libraryItem.ownerId, userId),
          projectId ? eq(libraryItem.projectId, projectId) : undefined,
        ),
      ),
    )
    .orderBy(asc(libraryItem.scope), asc(libraryItem.id));

export const visibleLibraryChoices = (
  rows: readonly Pick<LibraryItemRow, "id" | "choices">[],
  userId: string,
  projectId?: string,
) =>
  rows.flatMap((row) =>
    Object.values((row.choices ?? {}) as Record<string, LibraryChoiceRecord>)
      .filter((choice) => isLibraryChoiceVisible(choice, userId, projectId))
      .map((choice) => ({ libraryId: row.id, choice })),
  );

type UpsertRevisionParams = {
  kind: LibraryKind;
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
  verifyExisting?: (existing: LibraryItemRow) => Promise<void> | void;
  onInserted?: (inserted: LibraryItemRow) => Promise<void>;
  onUpdated?: (updated: LibraryItemRow) => Promise<void>;
  fail: LibraryItemFailure;
};

async function ensureLibraryItemIn(
  db: ReturnType<typeof drizzleTransaction>,
  p: UpsertRevisionParams,
  isSkill: boolean,
): Promise<LibraryItemRow> {
  const load = async () =>
    (await db.select().from(libraryItem).where(eq(libraryItem.id, p.libraryId)))[0];
  let item = await load();
  if (!item) {
    if (p.requireZeroOnCreate && p.expectedRevision !== 0)
      p.fail("conflict", "The previous skill version is unavailable");
    const [inserted] = await db
      .insert(libraryItem)
      .values({
        id: p.libraryId,
        kind: p.kind,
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
  if (!item) p.fail("not-found", `${isSkill ? "Skill" : "MCP"} not found`);
  if (item.kind !== p.kind)
    p.fail(
      isSkill ? "not-found" : "conflict",
      isSkill ? "Skill not found" : "MCP library identity is already in use",
    );
  await p.verifyExisting?.(item);
  return item;
}

export async function upsertLibraryCurrentRevisionIn(
  sql: DatabaseTransaction,
  p: UpsertRevisionParams,
) {
  const db = drizzleTransaction(sql);
  const isSkill = p.kind === "skill";
  const changedMsg = isSkill
    ? "This skill changed elsewhere. Reload before saving."
    : "The MCP entry changed. Reload before saving";
  const replayMsg = `${isSkill ? "Skill" : "MCP"} save identity was reused with different ${isSkill ? "input" : "content"}`;
  const item = await ensureLibraryItemIn(db, p, isSkill);

  const checkReplay = (row: LibraryItemRow) => {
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
    .select({ id: libraryItem.id })
    .from(libraryItem)
    .where(and(ne(libraryItem.id, item.id), eq(libraryItem.currentRevisionId, p.revisionId)))
    .limit(1);
  if (other) p.fail("conflict", replayMsg);
  if (item.latestRevision !== p.expectedRevision) p.fail("conflict", changedMsg);

  const [updated] = await db
    .update(libraryItem)
    .set({
      latestRevision: p.expectedRevision + 1,
      currentRevisionId: p.revisionId,
      currentContent: p.storedContent,
      currentContentDigest: p.digest,
      currentCreatedBy: p.userId,
      currentCreatedAt: new Date(),
    })
    .where(
      and(libraryItemWhere(p.kind, item.id), eq(libraryItem.latestRevision, p.expectedRevision)),
    )
    .returning();
  if (!updated) {
    const [latest] = await db
      .select()
      .from(libraryItem)
      .where(libraryItemWhere(p.kind, item.id))
      .limit(1);
    const concurrentReplay = latest ? checkReplay(latest) : null;
    if (concurrentReplay) return concurrentReplay;
    p.fail("conflict", changedMsg);
  }
  await p.onUpdated?.(updated);
  return { libraryId: item.id, revisionId: p.revisionId, item: updated };
}

export async function saveLibraryChoiceIn(
  sql: DatabaseTransaction,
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
    beforeWrite?: (locked: LibraryItemRow | undefined) => Promise<void>;
    fail: LibraryItemFailure;
    notFoundMessage: string;
  },
) {
  const db = drizzleTransaction(sql);
  const where = libraryItemWhere(p.kind, p.libraryId);
  const [locked] = await db.select().from(libraryItem).where(where);
  await p.beforeWrite?.(locked);
  if (!locked) p.fail("not-found", p.notFoundMessage);

  const contextId = p.scope === "system" ? NIL_UUID : (p.projectId ?? NIL_UUID);
  const ownerId = p.scope === "personal" ? p.userId : NIL_UUID;
  const key = libraryChoiceKey(p.scope, contextId, ownerId, p.role);
  const current = ((locked.choices ?? {}) as Record<string, LibraryChoiceRecord>)[key];

  if (p.expectedVersion !== undefined) {
    if ((current?.version ?? 0) !== p.expectedVersion)
      p.fail("conflict", "The MCP choice changed. Reload before saving");
    if (!current && p.state === "inherit") return { saved: true, updated: undefined };
  }
  const nextExpr =
    p.deleteOnInherit && p.state === "inherit"
      ? expression`${libraryItem.choices} - ${key}::text`
      : expression`jsonb_set(${libraryItem.choices}, ARRAY[${key}::text], ${JSON.stringify(
          buildLibraryChoiceRecord({
            scope: p.scope,
            contextId,
            userId: ownerId,
            role: p.role,
            state: p.state,
            revisionId: p.revisionId ?? null,
            version: p.expectedVersion !== undefined ? p.expectedVersion + 1 : 0,
            createdBy: current?.createdBy ?? p.userId,
            createdAt: current?.createdAt,
          }),
        )}::text::jsonb, true)`;
  const updateWhere =
    p.expectedVersion !== undefined
      ? and(
          where,
          expression`COALESCE((${libraryItem.choices}->${key}->>'version')::int, 0) = ${p.expectedVersion}`,
        )
      : where;
  const [updated] = await db
    .update(libraryItem)
    .set({ choices: nextExpr })
    .where(updateWhere)
    .returning(libraryInvalidationReturning);
  if (!updated && p.expectedVersion !== undefined)
    p.fail("conflict", "The MCP choice changed. Reload before saving");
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
  const [item] = await db
    .select({
      scope: libraryItem.scope,
      ownerId: libraryItem.ownerId,
      projectId: libraryItem.projectId,
    })
    .from(libraryItem)
    .where(libraryItemWhere(p.kind, p.libraryId));
  if (!item) p.fail("not-found", p.kind === "skill" ? "Skill not found" : "MCP server not found");
  await p.authorize(item);
  const [updated] = await db
    .update(libraryItem)
    .set({ coverKey: p.key })
    .where(libraryItemWhere(p.kind, p.libraryId))
    .returning(libraryInvalidationReturning);
  if (p.kind === "mcp") await notifyMCPItemInvalidationIn(db, updated);
  return { coverKey: p.key };
}
