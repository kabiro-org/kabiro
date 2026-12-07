import { eq, sql } from "drizzle-orm";
import { knowledgePage } from "#db/schema";
import {
  type knowledgePageIconInput,
  type moveKnowledgePageInput,
  movePageOrder,
} from "#domain/knowledge/page-tree";
import { requireProjectAccess, type ZeroDrizzleTransaction } from "./server-authority";

export async function moveKnowledgePage(
  db: ZeroDrizzleTransaction,
  userId: string,
  args: typeof moveKnowledgePageInput._output,
) {
  await requireProjectAccess(db, userId, args.projectId);
  await db.execute(sql`SELECT id FROM kabiro.project WHERE id=${args.projectId}::uuid FOR UPDATE`);
  const pages = await db.query.knowledgePage.findMany({
    where: (row, { and, eq }) => and(eq(row.projectId, args.projectId), eq(row.state, "active")),
  });
  const current = pages.find((page) => page.id === args.pageId);
  if (!current || current.metadataVersion !== args.expectedMetadataVersion)
    throw new Error("Wiki page order changed. Try again.");
  const order = movePageOrder(pages, args.pageId, args.parentId, args.beforeId);
  for (const [sortOrder, id] of order.entries()) {
    const page = pages.find((page) => page.id === id);
    if (page && (page.sortOrder !== sortOrder || page.parentId !== args.parentId))
      await db
        .update(knowledgePage)
        .set({ parentId: args.parentId, sortOrder, metadataVersion: page.metadataVersion + 1 })
        .where(eq(knowledgePage.id, id));
  }
}
export async function setKnowledgePageIcon(
  db: ZeroDrizzleTransaction,
  userId: string,
  args: typeof knowledgePageIconInput._output,
) {
  await requireProjectAccess(db, userId, args.projectId);
  const rows = await db.execute<{ id: string; icon: string; metadataVersion: number }>(
    sql`SELECT id,icon,metadata_version::float8 AS "metadataVersion" FROM kabiro.knowledge_page WHERE id=${args.pageId}::uuid AND project_id=${args.projectId}::uuid AND state='active' FOR UPDATE`,
  );
  const page = rows[0];
  if (!page || page.metadataVersion !== args.expectedMetadataVersion)
    throw new Error("Wiki page changed. Try again.");
  if (page.icon !== args.icon)
    await db
      .update(knowledgePage)
      .set({ icon: args.icon, metadataVersion: page.metadataVersion + 1 })
      .where(eq(knowledgePage.id, page.id));
}
