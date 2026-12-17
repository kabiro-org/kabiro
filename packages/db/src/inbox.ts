import { and, eq, sql } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { inboxItem } from "#db/schema";

type InboxDb = Pick<ReturnType<typeof createDatabase>["db"], "insert" | "delete" | "update">;

export type InboxItemWrite = {
  userIds: readonly string[];
  itemKey: string;
  kind: string;
  eventId: string;
  projectId: string;
  ticketId?: string | null | undefined;
  title: string;
  preview?: string | undefined;
  target: "ticket" | "conversation" | "coding" | "review" | "inputs";
  targetId?: string | null | undefined;
  contextId?: string | null | undefined;
  needsAction: boolean;
};

export async function upsertInboxItemsIn(db: InboxDb, input: InboxItemWrite): Promise<void> {
  const uniqueUsers = [...new Set(input.userIds)].filter(Boolean);
  if (!uniqueUsers.length) return;
  const preview = (input.preview ?? "").slice(0, 500);
  await db
    .insert(inboxItem)
    .values(
      uniqueUsers.map((userId) => ({
        id: crypto.randomUUID(),
        userId,
        itemKey: input.itemKey,
        kind: input.kind,
        eventId: input.eventId,
        projectId: input.projectId,
        ticketId: input.ticketId ?? null,
        title: input.title,
        preview,
        target: input.target,
        targetId: input.targetId ?? null,
        contextId: input.contextId ?? null,
        needsAction: input.needsAction,
        unread: true,
        archived: false,
        updates: 1,
      })),
    )
    .onConflictDoUpdate({
      target: [inboxItem.userId, inboxItem.itemKey],
      set: {
        kind: input.kind,
        eventId: input.eventId,
        title: input.title,
        preview,
        target: input.target,
        targetId: input.targetId ?? null,
        contextId: input.contextId ?? null,
        needsAction: input.needsAction,
        unread: true,
        archived: false,
        updates: sql`${inboxItem.updates} + 1`,
        updatedAt: sql`now()`,
      },
    });
}

export async function resolveInboxItemsIn(
  db: InboxDb,
  filter: { itemKey?: string; ticketId?: string; userId?: string },
): Promise<void> {
  const clauses = [
    filter.itemKey ? eq(inboxItem.itemKey, filter.itemKey) : undefined,
    filter.ticketId ? eq(inboxItem.ticketId, filter.ticketId) : undefined,
    filter.userId ? eq(inboxItem.userId, filter.userId) : undefined,
  ].filter((c): c is NonNullable<typeof c> => Boolean(c));
  if (!clauses.length) return;
  await db.delete(inboxItem).where(and(...clauses));
}
