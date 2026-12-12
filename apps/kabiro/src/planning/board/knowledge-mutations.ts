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
) {
  const rows = await db.execute<{ allowed: boolean }>(sql`
    WITH account AS (SELECT user_id, administrator_since FROM kabiro.account_access WHERE user_id=${userID}::uuid
      AND disabled_at IS NULL AND directory_disabled_at IS NULL FOR SHARE), membership AS (
      SELECT user_id FROM kabiro.project_membership
      WHERE project_id = ${projectID}::uuid AND user_id = ${userID}::uuid FOR SHARE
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
    where: (row, { and: whereAnd, eq: whereEq }) =>
      whereAnd(whereEq(row.projectId, args.projectId), whereEq(row.state, "active")),
  });
  const current = pages.find((page) => page.id === args.pageId);
  if (!current || current.metadataVersion !== args.expectedMetadataVersion) {
    throw new CommandError("conflict", "Wiki page order changed. Try again.");
  }
  let order: string[];
  try {
    order = movePageOrder(pages, args.pageId, args.parentId, args.beforeId);
  } catch (cause) {
    throw classifyMovePageError(cause);
  }
  let nextMetadataVersion = current.metadataVersion;
  let moved = false;
  for (const [sortOrder, id] of order.entries()) {
    const page = pages.find((item) => item.id === id);
    if (page && (page.sortOrder !== sortOrder || page.parentId !== args.parentId)) {
      const bumped = page.metadataVersion + 1;
      await db
        .update(knowledgePage)
        .set({ parentId: args.parentId, sortOrder, metadataVersion: bumped })
        .where(eq(knowledgePage.id, id));
      moved = true;
      if (id === args.pageId) nextMetadataVersion = bumped;
    }
  }
  if (moved) await notifyInvalidation(db, { projectId: args.projectId, scope: "knowledge" });
  return { pageId: args.pageId, parentId: args.parentId, metadataVersion: nextMetadataVersion };
}

export async function setKnowledgePageIcon(
  db: PlanningTransaction,
  userID: string,
  rawArgs: z.input<typeof knowledgePageIconInput>,
) {
  const args = knowledgePageIconInput.parse(rawArgs);
  await requireProjectAccess(db, userID, args.projectId);
  const rows = await db.execute<{ id: string; icon: string; metadataVersion: number }>(
    sql`SELECT id,icon,metadata_version::float8 AS "metadataVersion" FROM kabiro.knowledge_page WHERE id=${args.pageId}::uuid AND project_id=${args.projectId}::uuid AND state='active' FOR UPDATE`,
  );
  const page = rows[0];
  if (!page || page.metadataVersion !== args.expectedMetadataVersion) {
    throw new CommandError("conflict", "Wiki page changed. Try again.");
  }
  if (page.icon !== args.icon) {
    const nextVersion = page.metadataVersion + 1;
    await db
      .update(knowledgePage)
      .set({ icon: args.icon, metadataVersion: nextVersion })
      .where(eq(knowledgePage.id, page.id));
    await notifyInvalidation(db, { projectId: args.projectId, scope: "knowledge" });
    return { pageId: page.id, icon: args.icon, metadataVersion: nextVersion };
  }
  return { pageId: page.id, icon: args.icon, metadataVersion: page.metadataVersion };
}
