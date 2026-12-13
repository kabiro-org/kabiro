import { eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { knowledgePage } from "#db/schema";
import { movePageOrder } from "#domain/knowledge";
import { CommandError } from "../../shared/command-error";
import { knowledgePageIconInput, moveKnowledgePageInput } from "./contracts";

export type PlanningTransaction = Pick<
  ReturnType<typeof createDatabase>["db"],
  "execute" | "query" | "select" | "insert" | "update" | "delete"
>;

export async function requireProjectAccess(
  db: PlanningTransaction,
  userID: string,
  projectID: string,
  lock = true,
) {
  const rows = lock
    ? await db.execute<{ allowed: boolean }>(sql`
        WITH account AS (SELECT user_id, administrator_since FROM kabiro.account_access WHERE user_id=${userID}::uuid
          AND disabled_at IS NULL AND directory_disabled_at IS NULL FOR SHARE), membership AS (
          SELECT user_id FROM kabiro.project_membership
          WHERE project_id = ${projectID}::uuid AND user_id = ${userID}::uuid FOR SHARE
        )
        SELECT (EXISTS(SELECT 1 FROM account WHERE administrator_since IS NOT NULL)
          OR EXISTS(SELECT 1 FROM membership)) AND EXISTS(SELECT 1 FROM account) AS allowed
      `)
    : await db.execute<{ allowed: boolean }>(sql`
        WITH account AS (SELECT user_id, administrator_since FROM kabiro.account_access WHERE user_id=${userID}::uuid
          AND disabled_at IS NULL AND directory_disabled_at IS NULL), membership AS (
          SELECT user_id FROM kabiro.project_membership
          WHERE project_id = ${projectID}::uuid AND user_id = ${userID}::uuid
        )
        SELECT (EXISTS(SELECT 1 FROM account WHERE administrator_since IS NOT NULL)
          OR EXISTS(SELECT 1 FROM membership)) AND EXISTS(SELECT 1 FROM account) AS allowed
      `);
  if (!rows[0]?.allowed) throw new CommandError("not-found", "Project not found");
}

function classifyMovePageError(cause: unknown): CommandError {
  if (cause instanceof CommandError) return cause;
  const message = cause instanceof Error ? cause.message : "Wiki page move failed";
  if (message.includes("not found")) return new CommandError("not-found", message);
  if (message.includes("cycle")) return new CommandError("conflict", message);
  return new CommandError("invalid", message);
}

export async function moveKnowledgePage(
  db: PlanningTransaction,
  userID: string,
  rawArgs: z.input<typeof moveKnowledgePageInput>,
) {
  const args = moveKnowledgePageInput.parse(rawArgs);
  await requireProjectAccess(db, userID, args.projectId);
  await db.execute(sql`SELECT id FROM kabiro.project WHERE id=${args.projectId}::uuid FOR UPDATE`);
  const pages = await db.query.knowledgePage.findMany({
    columns: { id: true, parentId: true, sortOrder: true, version: true, title: true },
    where: (row, { and: whereAnd, eq: whereEq }) =>
      whereAnd(whereEq(row.projectId, args.projectId), whereEq(row.state, "active")),
  });
  const current = pages.find((page) => page.id === args.pageId);
  if (!current || current.version !== args.expectedVersion) {
    throw new CommandError("conflict", "Wiki page order changed. Try again.");
  }
  let order: string[];
  try {
    order = movePageOrder(pages, args.pageId, args.parentId, args.beforeId);
  } catch (cause) {
    throw classifyMovePageError(cause);
  }
  const byId = new Map(pages.map((page) => [page.id, page]));
  const updates: Array<{ id: string; sortOrder: number; version: number }> = [];
  let nextVersion = current.version;
  for (const [sortOrder, id] of order.entries()) {
    const page = byId.get(id);
    if (page && (page.sortOrder !== sortOrder || page.parentId !== args.parentId)) {
      const bumped = page.version + 1;
      updates.push({ id, sortOrder, version: bumped });
      if (id === args.pageId) nextVersion = bumped;
    }
  }
  if (updates.length > 0) {
    const idArray = sql.join(
      updates.map((u) => sql`${u.id}::uuid`),
      sql`, `,
    );
    const sortOrderArray = sql.join(
      updates.map((u) => sql`${u.sortOrder}::integer`),
      sql`, `,
    );
    const versionArray = sql.join(
      updates.map((u) => sql`${u.version}::bigint`),
      sql`, `,
    );
    await db.execute(sql`
      UPDATE kabiro.knowledge_page AS kp
      SET parent_id = ${args.parentId}::uuid,
          sort_order = u.sort_order,
          version = u.version,
          updated_at = now()
      FROM unnest(
        ARRAY[${idArray}]::uuid[],
        ARRAY[${sortOrderArray}]::integer[],
        ARRAY[${versionArray}]::bigint[]
      ) AS u(id, sort_order, version)
      WHERE kp.id = u.id AND kp.project_id = ${args.projectId}::uuid
    `);
    await notifyInvalidation(db, { projectId: args.projectId, scope: "knowledge" });
  }
  return { pageId: args.pageId, parentId: args.parentId, version: nextVersion };
}

export async function setKnowledgePageIcon(
  db: PlanningTransaction,
  userID: string,
  rawArgs: z.input<typeof knowledgePageIconInput>,
) {
  const args = knowledgePageIconInput.parse(rawArgs);
  await requireProjectAccess(db, userID, args.projectId);
  const rows = await db.execute<{ id: string; icon: string; version: number }>(
    sql`SELECT id,icon,version::float8 AS version FROM kabiro.knowledge_page WHERE id=${args.pageId}::uuid AND project_id=${args.projectId}::uuid AND state='active' FOR UPDATE`,
  );
  const page = rows[0];
  if (!page || page.version !== args.expectedVersion) {
    throw new CommandError("conflict", "Wiki page changed. Try again.");
  }
  if (page.icon !== args.icon) {
    const nextVersion = page.version + 1;
    await db
      .update(knowledgePage)
      .set({ icon: args.icon, version: nextVersion, updatedAt: sql`now()` })
      .where(eq(knowledgePage.id, page.id));
    await notifyInvalidation(db, { projectId: args.projectId, scope: "knowledge" });
    return { pageId: page.id, icon: args.icon, version: nextVersion };
  }
  return { pageId: page.id, icon: args.icon, version: page.version };
}
