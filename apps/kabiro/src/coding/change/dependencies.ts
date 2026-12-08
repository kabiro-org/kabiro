import { and, asc, eq, exists, sql as query } from "drizzle-orm";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  change,
  deliveryApproval,
  operation,
  stagingPromotion,
  ticket,
  ticketDependency,
  verification,
} from "#db/schema";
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
      operation,
      and(
        eq(operation.kind, "delivery.merge"),
        eq(operation.scopeType, "change"),
        eq(operation.scopeId, query<string>`${change.id}::text`),
        eq(operation.state, "succeeded"),
        eq(
          query<string>`${operation.result}->>'mergeSha'`,
          query<string>`${operation.payload}->>'commitSha'`,
        ),
      ),
    )
    .innerJoin(
      deliveryApproval,
      and(
        eq(
          query<string>`${deliveryApproval.id}::text`,
          query<string>`${operation.payload}->>'approvalId'`,
        ),
        eq(deliveryApproval.changeId, change.id),
        eq(deliveryApproval.commitSha, query<string>`${operation.payload}->>'commitSha'`),
      ),
    )
    .innerJoin(
      verification,
      and(
        eq(verification.id, deliveryApproval.verificationId),
        eq(verification.changeId, change.id),
        eq(verification.commitSha, query<string>`${operation.payload}->>'commitSha'`),
        eq(verification.state, "succeeded"),
      ),
    )
    .innerJoin(
      stagingPromotion,
      and(
        eq(stagingPromotion.changeId, change.id),
        eq(stagingPromotion.projectId, ticketDependency.projectId),
        eq(stagingPromotion.commitSha, query<string>`${operation.payload}->>'commitSha'`),
        eq(stagingPromotion.state, "succeeded"),
      ),
    )
    .where(
      and(
        eq(change.ticketId, ticket.id),
        eq(change.projectId, ticketDependency.projectId),
        eq(change.state, "delivered"),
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
