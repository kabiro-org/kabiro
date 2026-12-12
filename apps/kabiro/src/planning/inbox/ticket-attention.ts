import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  accountAccess,
  agentTurn,
  auditEvent,
  authUser,
  change,
  conversationEntry,
  projectMembership,
  reviewFeedback,
  ticket,
  ticketConversation,
} from "#db/schema";
import type { AttentionMember } from "#domain/ticket";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { InboxTicket, InboxTransactionDB } from "./attention-sources";
import { type AttentionPerson, type responsibilityInput, ticketAttentionSchema } from "./contracts";

const memberCapabilities = {
  develop: sql<boolean>`${projectMembership.role}='developer' OR ${accountAccess.administratorSince} IS NOT NULL`,
  manage: sql<boolean>`${projectMembership.manageProject} OR ${accountAccess.administratorSince} IS NOT NULL`,
};

export async function peopleIn(
  transaction: DatabaseTransaction,
  projectID: string,
): Promise<AttentionPerson[]> {
  return drizzleTransaction(transaction)
    .select({
      id: authUser.id,
      name: authUser.name,
      ...memberCapabilities,
    })
    .from(projectMembership)
    .innerJoin(authUser, eq(authUser.id, projectMembership.userId))
    .innerJoin(accountAccess, eq(accountAccess.userId, authUser.id))
    .where(
      and(
        eq(projectMembership.projectId, projectID),
        isNull(accountAccess.disabledAt),
        isNull(accountAccess.directoryDisabledAt),
      ),
    )
    .orderBy(sql`lower(${authUser.name})`, authUser.id);
}

export async function responsibleMembersIn(
  db: InboxTransactionDB,
  projectIDs: string[],
  responsibleIDs: string[],
): Promise<Map<string, AttentionMember>> {
  const rows = await db
    .select({
      id: projectMembership.userId,
      projectId: projectMembership.projectId,
      ...memberCapabilities,
    })
    .from(projectMembership)
    .innerJoin(accountAccess, eq(accountAccess.userId, projectMembership.userId))
    .where(
      and(
        inArray(projectMembership.userId, responsibleIDs),
        inArray(projectMembership.projectId, projectIDs),
        isNull(accountAccess.disabledAt),
        isNull(accountAccess.directoryDisabledAt),
      ),
    );
  return new Map(rows.map((row) => [`${row.projectId}:${row.id}`, row]));
}

export function ticketFollowingExpression(db: InboxTransactionDB, userID: string) {
  const participated = or(
    eq(ticket.createdBy, userID),
    eq(ticket.responsibleUserId, userID),
    exists(
      db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .where(and(eq(agentTurn.ticketId, ticket.id), eq(agentTurn.createdBy, userID))),
    ),
    exists(
      db
        .select({ id: conversationEntry.id })
        .from(conversationEntry)
        .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
        .where(
          and(
            eq(ticketConversation.ticketId, ticket.id),
            eq(conversationEntry.createdBy, userID),
            eq(conversationEntry.actor, "user"),
          ),
        ),
    ),
    exists(
      db
        .select({ id: reviewFeedback.id })
        .from(reviewFeedback)
        .innerJoin(change, eq(change.id, reviewFeedback.changeId))
        .where(
          and(
            eq(change.ticketId, ticket.id),
            sql`EXISTS (
              SELECT 1 FROM jsonb_array_elements(${reviewFeedback.messages}) AS message
              WHERE (message->>'authorId')::uuid = ${userID}::uuid
            )`,
          ),
        ),
    ),
  );
  return sql<boolean>`coalesce((${ticket.followerOverrides}->>${userID}::text)::boolean, ${participated}, false)`;
}

export async function ticketsIn(
  transaction: DatabaseTransaction,
  userID: string,
  projects: string[],
): Promise<InboxTicket[]> {
  const db = drizzleTransaction(transaction);
  return db
    .select({
      id: ticket.id,
      projectId: ticket.projectId,
      title: ticket.title,
      state: ticket.state,
      responsibleId: ticket.responsibleUserId,
      following: ticketFollowingExpression(db, userID),
    })
    .from(ticket)
    .where(
      and(
        inArray(ticket.projectId, projects),
        isNull(ticket.trashedAt),
        isNull(ticket.convertedToEpicId),
      ),
    );
}

export async function readTicketAttentionIn(
  transaction: DatabaseTransaction,
  userID: string,
  ticketID: string,
  write = false,
) {
  const db = drizzleTransaction(transaction);
  const [foundTicket] = await db
    .select({ projectId: ticket.projectId })
    .from(ticket)
    .where(
      and(eq(ticket.id, ticketID), isNull(ticket.trashedAt), isNull(ticket.convertedToEpicId)),
    );
  if (!foundTicket) throw new CommandError("not-found", "Ticket not found");
  await projectAuthorityIn(transaction, userID, foundTicket.projectId);
  // Match the existing account/membership -> Ticket lock order. Polling takes
  // only a shared lock; metadata writes serialize without fencing Agent work.
  const [locked] = await db
    .select({
      id: ticket.id,
      responsibleUserId: ticket.responsibleUserId,
      responsibilityVersion: ticket.responsibilityVersion,
    })
    .from(ticket)
    .where(
      and(
        eq(ticket.id, ticketID),
        eq(ticket.projectId, foundTicket.projectId),
        isNull(ticket.trashedAt),
        isNull(ticket.convertedToEpicId),
      ),
    )
    .for(write ? "update" : "share");
  if (!locked) throw new CommandError("not-found", "Ticket not found");
  const ticketView = (await ticketsIn(transaction, userID, [foundTicket.projectId])).find(
    (row) => row.id === ticketID,
  );
  return {
    projectID: foundTicket.projectId,
    view: ticketAttentionSchema.parse({
      responsibleId: locked.responsibleUserId,
      version: locked.responsibilityVersion,
      following: ticketView?.following ?? false,
      people: await peopleIn(transaction, foundTicket.projectId),
    }),
  };
}

async function setTicketFollowIn(
  db: InboxTransactionDB,
  ticketID: string,
  userID: string,
  following: boolean,
) {
  await db
    .update(ticket)
    .set({
      followerOverrides: sql`jsonb_set(${ticket.followerOverrides}, ARRAY[${userID}::text], to_jsonb(${following}::boolean), true)`,
    })
    .where(eq(ticket.id, ticketID));
}

export async function updateResponsibilityIn(
  transaction: DatabaseTransaction,
  userID: string,
  ticketID: string,
  input: z.output<typeof responsibilityInput>,
) {
  const db = drizzleTransaction(transaction);
  const current = await readTicketAttentionIn(transaction, userID, ticketID, true);
  const [receipt] = await db
    .select({
      kind: auditEvent.kind,
      scopeType: auditEvent.scopeType,
      ticketId: auditEvent.scopeId,
      actorId: auditEvent.actorId,
      payload: auditEvent.payload,
    })
    .from(auditEvent)
    .where(eq(auditEvent.id, input.commandId));
  if (receipt) {
    if (
      receipt.kind !== "tickets.responsibility_event" ||
      receipt.scopeType !== "ticket" ||
      receipt.ticketId !== ticketID ||
      receipt.actorId !== userID ||
      (receipt.payload["userId"] ?? null) !== input.responsibleId ||
      receipt.payload["expectedVersion"] !== input.expectedVersion
    )
      throw new CommandError("conflict", "Responsibility command identity changed");
    return current.view;
  }
  if (current.view.version !== input.expectedVersion)
    throw new CommandError("conflict", "Responsibility changed. Reload before assigning.");
  if (
    input.responsibleId &&
    !current.view.people.some((person) => person.id === input.responsibleId)
  )
    throw new CommandError("conflict", "Choose an active member of this Project.");

  await db
    .update(ticket)
    .set({
      responsibleUserId: input.responsibleId,
      responsibilityVersion: current.view.version + 1,
    })
    .where(eq(ticket.id, ticketID));
  await db.insert(auditEvent).values({
    id: input.commandId,
    kind: "tickets.responsibility_event",
    scopeType: "ticket",
    scopeId: ticketID,
    actorId: userID,
    payload: {
      userId: input.responsibleId,
      expectedVersion: input.expectedVersion,
    },
  });
  if (input.responsibleId && input.responsibleId !== current.view.responsibleId)
    await setTicketFollowIn(db, ticketID, input.responsibleId, true);
  await notifyInvalidation(
    transaction,
    ticketInvalidationEvents({
      projectId: current.projectID,
      ticketId: ticketID,
      planning: true,
      conversation: true,
    }),
  );
  return (await readTicketAttentionIn(transaction, userID, ticketID)).view;
}

export async function updateFollowIn(
  transaction: DatabaseTransaction,
  userID: string,
  ticketID: string,
  following: boolean,
) {
  const current = await readTicketAttentionIn(transaction, userID, ticketID, true);
  await setTicketFollowIn(drizzleTransaction(transaction), ticketID, userID, following);
  await notifyInvalidation(
    transaction,
    ticketInvalidationEvents({ projectId: current.projectID, ticketId: ticketID }),
  );
  return (await readTicketAttentionIn(transaction, userID, ticketID)).view;
}
