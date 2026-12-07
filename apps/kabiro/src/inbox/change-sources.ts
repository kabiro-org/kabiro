import { and, eq, inArray, notExists, notInArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { change, reviewFeedback } from "#db/schema";
import type { AttentionCapability } from "#domain/ticket/attention";
import { type AttentionSource, type InboxQueryContext, plainPreview } from "./attention-types";

export async function collectChangeSources(context: InboxQueryContext): Promise<AttentionSource[]> {
  const { db, projectIDs } = context;
  const sources: AttentionSource[] = [];

  const newerChange = alias(change, "newer_change");
  const changes = await db
    .select({
      id: sql<string>`'change:'||${change.id}::text`,
      eventId: sql<string>`${change.id}::text||':'||${change.version}::text`,
      projectId: change.projectId,
      ticketId: change.ticketId,
      title: sql<string>`'Implementation is blocked'`,
      preview: sql<string>`coalesce(${change.failure},'Implementation failed. Inspect the Ticket before retrying.')`,
      createdAt: change.createdAt,
      target: sql<AttentionSource["target"]>`'ticket'`,
      capability: sql<AttentionCapability>`'develop'`,
    })
    .from(change)
    .where(
      and(
        inArray(change.projectId, projectIDs),
        eq(change.state, "failed"),
        notExists(
          db
            .select({ id: newerChange.id })
            .from(newerChange)
            .where(
              and(
                eq(newerChange.ticketId, change.ticketId),
                sql<boolean>`(${newerChange.createdAt},${newerChange.id})>(${change.createdAt},${change.id})`,
              ),
            ),
        ),
      ),
    );
  for (const row of changes) sources.push(plainPreview(row));

  const feedback = await db
    .select({
      id: sql<string>`'recheck:'||${reviewFeedback.id}::text`,
      eventId: sql<string>`${reviewFeedback.id}::text||':'||${reviewFeedback.version}::text`,
      projectId: change.projectId,
      ticketId: change.ticketId,
      title: sql<string>`'Recheck implemented feedback'`,
      preview: sql<string>`'The Agent reports this Thread implemented. Inspect the result and resolve it or request changes.'`,
      createdAt: reviewFeedback.createdAt,
      target: sql<AttentionSource["target"]>`'review'`,
      targetId: reviewFeedback.id,
      capability: sql<AttentionCapability>`'develop'`,
      authorID: reviewFeedback.authorId,
    })
    .from(reviewFeedback)
    .innerJoin(change, eq(change.id, reviewFeedback.changeId))
    .where(
      and(
        inArray(change.projectId, projectIDs),
        eq(reviewFeedback.kind, "thread"),
        eq(reviewFeedback.state, "implemented"),
        notInArray(change.state, ["cancelled", "delivered"]),
      ),
    );
  sources.push(...feedback);

  return sources;
}
