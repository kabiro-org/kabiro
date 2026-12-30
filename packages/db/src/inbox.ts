import { and, eq, sql } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import { notifyInvalidation, SYSTEM_PROJECT_ID } from "#db/invalidation";
import { inboxItem } from "#db/schema";

type InboxItemWrite = {
  userIds: readonly string[];
  itemKey: string;
  kind: string;
  eventId: string;
  projectId: string;
  ticketId?: string | null | undefined;
  title: string;
  preview: string;
  target: "ticket" | "conversation" | "review" | "coding";
  targetId?: string | null | undefined;
  needsAction: boolean;
};

export async function upsertInboxItemsIn(db: DbExecutor, input: InboxItemWrite): Promise<void> {
  const userIds = [...new Set(input.userIds.filter(Boolean))];
  if (!userIds.length) return;
  const preview = input.preview.trim().replace(/\s+/g, " ").slice(0, 240);
  const title = input.title.trim().slice(0, 180) || "Update";
  await db
    .insert(inboxItem)
    .values(
      userIds.map((userId) => ({
        id: crypto.randomUUID(),
        userId,
        itemKey: input.itemKey,
        kind: input.kind,
        eventId: input.eventId,
        projectId: input.projectId,
        ticketId: input.ticketId ?? null,
        title,
        preview,
        target: input.target,
        targetId: input.targetId ?? null,
        needsAction: input.needsAction,
      })),
    )
    .onConflictDoUpdate({
      target: [inboxItem.userId, inboxItem.itemKey],
      set: {
        kind: sql`EXCLUDED.kind`,
        eventId: sql`EXCLUDED.event_id`,
        projectId: sql`EXCLUDED.project_id`,
        ticketId: sql`EXCLUDED.ticket_id`,
        title: sql`EXCLUDED.title`,
        preview: sql`EXCLUDED.preview`,
        target: sql`EXCLUDED.target`,
        targetId: sql`EXCLUDED.target_id`,
        needsAction: sql`EXCLUDED.needs_action`,
        unread: true,
        archived: false,
        updates: sql`CASE WHEN ${inboxItem.eventId} = EXCLUDED.event_id THEN ${inboxItem.updates} ELSE ${inboxItem.updates} + 1 END`,
        updatedAt: sql`now()`,
      },
    });
  if (typeof db.execute === "function") {
    await notifyInvalidation(db, [
      ...userIds.map((userId) => ({
        projectId: SYSTEM_PROJECT_ID,
        scope: "inbox" as const,
        audience: userId,
      })),
      ...(input.needsAction
        ? [
            {
              kind: "push" as const,
              userIds,
              itemKey: input.itemKey,
              projectId: input.projectId,
              ticketId: input.ticketId ?? null,
              title,
              preview,
              target: input.target,
            },
          ]
        : []),
    ]);
  }
}

export async function resolveInboxItemsIn(
  db: DbExecutor,
  target:
    | { readonly itemKey: string }
    | { readonly ticketId: string; readonly kind?: string }
    | { readonly targetId: string; readonly kind: string },
): Promise<void> {
  const where =
    "itemKey" in target
      ? eq(inboxItem.itemKey, target.itemKey)
      : "ticketId" in target
        ? and(
            eq(inboxItem.ticketId, target.ticketId),
            ...(target.kind ? [eq(inboxItem.kind, target.kind)] : []),
          )
        : and(eq(inboxItem.targetId, target.targetId), eq(inboxItem.kind, target.kind));
  const deleted = await db.delete(inboxItem).where(where).returning({ userId: inboxItem.userId });
  if (deleted.length && typeof db.execute === "function") {
    const affected = [...new Set(deleted.map((row) => row.userId))];
    await notifyInvalidation(
      db,
      affected.map((userId) => ({
        projectId: SYSTEM_PROJECT_ID,
        scope: "inbox" as const,
        audience: userId,
      })),
    );
  }
}

export async function notifyTicketInboxSubscribersIn(
  db: DbExecutor,
  ticketId: string,
): Promise<void> {
  if (!ticketId || typeof db.execute !== "function") return;
  const rows = await db
    .selectDistinct({ userId: inboxItem.userId })
    .from(inboxItem)
    .where(eq(inboxItem.ticketId, ticketId));
  if (!rows.length) return;
  await notifyInvalidation(
    db,
    rows.map((row) => ({
      projectId: SYSTEM_PROJECT_ID,
      scope: "inbox" as const,
      audience: row.userId,
    })),
  );
}
