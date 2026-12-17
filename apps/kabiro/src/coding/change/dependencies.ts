import { and, asc, desc, eq, exists, sql as query } from "drizzle-orm";
import type { DbExecutor } from "#db/client";
import {
  changeInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { change, ticket, ticketDependency, ticketRevision } from "#db/schema";
import { CommandError } from "../../shared/command-error";

export type ChangeDb = DbExecutor;

export async function stopChangeWork(tasks: Array<Promise<unknown>>): Promise<void> {
  const failed = (await Promise.allSettled(tasks)).find((item) => item.status === "rejected");
  if (failed) throw failed.reason;
}

export const notifyChangeIn = (
  target: DbExecutor,
  projectId: string,
  changeId: string,
  ticketId: string,
) => notifyInvalidation(target, changeInvalidationEvents({ projectId, changeId, ticketId }));

export const notifyTicketIn = (target: DbExecutor, projectId: string, ticketId: string) =>
  notifyInvalidation(
    target,
    ticketInvalidationEvents({ projectId, ticketId, planning: true, conversation: true }),
  );

export async function latestTicketRevisionIn(
  db: DbExecutor,
  ticketID: string,
  kind: "requirement" | "document" | "technical_design",
) {
  return (
    await db
      .select({
        id: ticketRevision.id,
        ordinal: ticketRevision.ordinal,
        canonical: ticketRevision.canonicalContent,
        requirementRevisionId: ticketRevision.requirementRevisionId,
      })
      .from(ticketRevision)
      .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, kind)))
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1)
  )[0];
}

// Call after acquiring the dependent Ticket lock and checking Project access.
export async function requireDeliveredPrerequisites(
  db: DbExecutor,
  projectID: string,
  ticketID: string,
) {
  const deliveredChange = db
    .select({ id: change.id })
    .from(change)
    .where(
      and(
        eq(change.ticketId, ticket.id),
        eq(change.projectId, ticketDependency.projectId),
        eq(change.state, "delivered"),
      ),
    );
  const prerequisites = await db
    .select({
      title: ticket.title,
      delivered: query<boolean>`(${eq(ticket.state, "done")} AND ${exists(deliveredChange)})`,
    })
    .from(ticketDependency)
    .innerJoin(
      ticket,
      and(
        eq(ticket.id, ticketDependency.prerequisiteId),
        eq(ticket.projectId, ticketDependency.projectId),
      ),
    )
    .where(and(eq(ticketDependency.projectId, projectID), eq(ticketDependency.ticketId, ticketID)))
    .orderBy(asc(ticket.title), asc(ticket.id));
  const blockers = prerequisites.filter((p) => !p.delivered);
  if (blockers.length)
    throw new CommandError(
      "conflict",
      `Prerequisites must be delivered before implementation: ${blockers.map((b) => b.title).join(", ")}`,
    );
}
