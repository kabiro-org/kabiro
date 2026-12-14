import { and, asc, eq, exists, sql as query } from "drizzle-orm";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { change, ticket, ticketDependency } from "#db/schema";
import { CommandError } from "../../shared/command-error";

// Call after acquiring the dependent Ticket lock and checking Project access.
export async function requireDeliveredPrerequisites(
  sql: DatabaseTransaction | ReturnType<typeof createDatabase>["client"],
  projectID: string,
  ticketID: string,
) {
  const db = drizzleTransaction(sql);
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
  const blockers = prerequisites.filter((prerequisite) => !prerequisite.delivered);
  if (blockers.length)
    throw new CommandError(
      "conflict",
      `Prerequisites must be delivered before implementation: ${blockers.map((blocker) => blocker.title).join(", ")}`,
    );
}
