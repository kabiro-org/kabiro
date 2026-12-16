import { sql } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { notifyInvalidation } from "#db/invalidation";
import { knowledgePage } from "#db/schema";
import { lockWikiTreeIn } from "#db/ticket-authoring";
import { movePageOrder } from "#domain/knowledge";
import { projectAuthorityIn } from "../../platform/access/authority";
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
  _lock = true,
  manage = false,
) {
  await projectAuthorityIn(db, userID, projectID, manage);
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
  await lockWikiTreeIn(db, args.projectId);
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
  const updates: Array<{
    id: string;
    sortOrder: number;
    expectedVersion: number;
    version: number;
  }> = [];
  let nextVersion = current.version;
  for (const [sortOrder, id] of order.entries()) {
    const page = byId.get(id);
    if (page && (page.sortOrder !== sortOrder || page.parentId !== args.parentId)) {
      const bumped = page.version + 1;
      updates.push({ id, sortOrder, expectedVersion: page.version, version: bumped });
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
    const expectedVersionArray = sql.join(
      updates.map((u) => sql`${u.expectedVersion}::bigint`),
      sql`, `,
    );
    const versionArray = sql.join(
      updates.map((u) => sql`${u.version}::bigint`),
      sql`, `,
    );
    const updated = await db.execute<{ id: string }>(sql`
      UPDATE kabiro.knowledge_page AS kp
      SET parent_id = ${args.parentId}::uuid,
          sort_order = u.sort_order,
          version = u.version,
          updated_at = now()
      FROM unnest(
        ARRAY[${idArray}]::uuid[],
        ARRAY[${sortOrderArray}]::integer[],
        ARRAY[${expectedVersionArray}]::bigint[],
        ARRAY[${versionArray}]::bigint[]
      ) AS u(id, sort_order, expected_version, version)
      WHERE kp.id = u.id
        AND kp.project_id = ${args.projectId}::uuid
        AND kp.state = 'active'
        AND kp.version = u.expected_version
      RETURNING kp.id
    `);
    if (updated.length !== updates.length) {
      throw new CommandError("conflict", "Wiki page order changed. Try again.");
    }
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
  const [updated] = await db
    .update(knowledgePage)
    .set({
      icon: args.icon,
      version: sql`CASE WHEN ${knowledgePage.icon} = ${args.icon} THEN ${knowledgePage.version} ELSE ${knowledgePage.version} + 1 END`,
      updatedAt: sql`CASE WHEN ${knowledgePage.icon} = ${args.icon} THEN ${knowledgePage.updatedAt} ELSE now() END`,
    })
    .where(
      sql`${knowledgePage.id} = ${args.pageId}::uuid AND ${knowledgePage.projectId} = ${args.projectId}::uuid AND ${knowledgePage.state} = 'active' AND ${knowledgePage.version} = ${args.expectedVersion}`,
    )
    .returning({ id: knowledgePage.id, icon: knowledgePage.icon, version: knowledgePage.version });
  if (!updated) throw new CommandError("conflict", "Wiki page changed. Try again.");
  if (updated.version !== args.expectedVersion)
    await notifyInvalidation(db, { projectId: args.projectId, scope: "knowledge" });
  return { pageId: updated.id, icon: updated.icon, version: updated.version };
}
