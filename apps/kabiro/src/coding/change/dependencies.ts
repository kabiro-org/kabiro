import { and, asc, eq, exists, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { change, ticket, ticketDependency, verification } from "#db/schema";
import { CommandError } from "../../shared/command-error";

// Call after acquiring the dependent Ticket lock and checking Project access.
export async function requireDeliveredPrerequisites(
  sql: DatabaseTransaction,
  projectID: string,
  ticketID: string,
) {
  const db = drizzleTransaction(sql);
  const deliveredChange = db
    .select({ id: change.id })
    .from(change)
    .innerJoin(
      verification,
      and(
        eq(verification.changeId, change.id),
        eq(verification.commitSha, query<string>`${change.meta}->'merge'->>'commitSha'`),
        eq(verification.state, "succeeded"),
        query<boolean>`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${change.deliveryApprovals}) AS approval
          WHERE approval->>'id' = ${change.meta}->'merge'->>'approvalId'
            AND approval->>'commitSha' = ${change.meta}->'merge'->>'commitSha'
            AND approval->>'verificationId' = ${verification.id}::text
        )`,
      ),
    )
    .where(
      and(
        eq(change.ticketId, ticket.id),
        eq(change.projectId, ticketDependency.projectId),
        eq(change.state, "delivered"),
        query`${change.meta}->'merge'->>'state' = 'succeeded'`,
        query`${change.meta}->'merge'->>'mergeSha' = ${change.meta}->'merge'->>'commitSha'`,
        query<boolean>`EXISTS (
          SELECT 1 FROM jsonb_array_elements(${change.stagingPromotions}) AS promotion
          WHERE promotion->>'commitSha' = ${change.meta}->'merge'->>'commitSha'
            AND promotion->>'state' = 'succeeded'
        )`,
      ),
    );
  const prerequisites = await db
    .select({
      id: ticket.id,
      title: ticket.title,
      state: ticket.state,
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
