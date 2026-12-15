import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { accountAccess, authUser, projectMembership, ticket } from "#db/schema";
import type { AttentionMember } from "#domain/ticket";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { type InboxTicket, type InboxTransactionDB, uuidList } from "./attention-sources";
import { type AttentionPerson, type responsibilityInput, ticketAttentionSchema } from "./contracts";

const memberCapabilities = {
  develop: sql<boolean>`${projectMembership.role}='developer' OR ${accountAccess.administratorSince} IS NOT NULL`,
  manage: sql<boolean>`${projectMembership.manageProject} OR ${accountAccess.administratorSince} IS NOT NULL`,
};

export const peopleIn = (
  transaction: DatabaseTransaction,
  projectID: string,
): Promise<AttentionPerson[]> =>
  drizzleTransaction(transaction)
    .select({ id: authUser.id, name: authUser.name, ...memberCapabilities })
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

export async function ticketsIn(
  db: InboxTransactionDB,
  userID: string,
  projects: string[],
  ticketID?: string,
  includeFollowing = true,
): Promise<InboxTicket[]> {
  if (!projects.length) return [];
  const pArr = uuidList(projects);
  if (!includeFollowing) {
    const tkFilter = ticketID ? sql`AND tk.id = ${ticketID}::uuid` : sql``;
    return db.execute<InboxTicket>(sql`
      SELECT tk.id, tk.project_id AS "projectId", tk.title, tk.state,
        tk.responsible_user_id AS "responsibleId", false AS following
      FROM kabiro.ticket tk
      WHERE tk.project_id = ANY(${pArr}) ${tkFilter}
        AND tk.trashed_at IS NULL AND tk.converted_to_epic_id IS NULL
    `);
  }
  const cols = sql`tk.id, tk.project_id, tk.title, tk.state, tk.responsible_user_id, tk.created_by, tk.follower_overrides`;
  const live = sql`tk.project_id = ANY(${pArr}) AND tk.trashed_at IS NULL AND tk.converted_to_epic_id IS NULL`;
  const candidatesSql = ticketID
    ? sql`SELECT ${cols} FROM kabiro.ticket tk WHERE ${live} AND tk.id = ${ticketID}::uuid`
    : sql`(SELECT ${cols} FROM kabiro.ticket tk WHERE ${live} AND tk.state NOT IN ('done', 'cancelled'))
      UNION ALL
      (SELECT ${cols} FROM kabiro.ticket tk WHERE ${live} AND tk.state IN ('done', 'cancelled')
        AND tk.updated_at >= now() - interval '30 days' ORDER BY tk.updated_at DESC, tk.id DESC LIMIT 200)`;
  const scope = (tCol: SQL, pCol: SQL) =>
    ticketID ? sql`${tCol} = ${ticketID}::uuid` : sql`${pCol} = ANY(${pArr})`;
  return db.execute<InboxTicket>(sql`
    WITH candidate_tickets AS (${candidatesSql}),
    needs_participation AS (
      SELECT id FROM candidate_tickets
      WHERE (follower_overrides->>${userID}) IS NULL
        AND created_by <> ${userID}::uuid AND responsible_user_id IS DISTINCT FROM ${userID}::uuid
    ),
    participated AS (
      SELECT at.ticket_id FROM kabiro.agent_turn at
      JOIN needs_participation np ON np.id = at.ticket_id
      WHERE ${scope(sql`at.ticket_id`, sql`at.project_id`)} AND at.created_by = ${userID}::uuid AND at.ticket_id IS NOT NULL
      UNION
      SELECT tc.ticket_id FROM kabiro.conversation_entry ce
      JOIN kabiro.ticket_conversation tc ON tc.id = ce.conversation_id
      JOIN needs_participation np ON np.id = tc.ticket_id
      WHERE ${scope(sql`tc.ticket_id`, sql`tc.project_id`)} AND ce.created_by = ${userID}::uuid AND ce.actor = 'user' AND tc.ticket_id IS NOT NULL
      UNION
      SELECT ch.ticket_id FROM kabiro.review_feedback rf
      JOIN kabiro.change ch ON ch.id = rf.change_id
      JOIN needs_participation np ON np.id = ch.ticket_id
      WHERE ${scope(sql`ch.ticket_id`, sql`ch.project_id`)}
        AND rf.messages @> jsonb_build_array(jsonb_build_object('authorId', (${userID}::uuid)::text))
    )
    SELECT tk.id, tk.project_id AS "projectId", tk.title, tk.state,
      tk.responsible_user_id AS "responsibleId",
      COALESCE(
        (tk.follower_overrides->>${userID})::boolean,
        tk.created_by = ${userID}::uuid OR tk.responsible_user_id = ${userID}::uuid OR p.ticket_id IS NOT NULL,
        false
      ) AS following
    FROM candidate_tickets tk LEFT JOIN participated p ON p.ticket_id = tk.id
  `);
}

export async function readTicketAttentionIn(
  transaction: DatabaseTransaction,
  userID: string,
  ticketID: string,
) {
  const db = drizzleTransaction(transaction);
  const [found] = await db
    .select({
      id: ticket.id,
      projectId: ticket.projectId,
      responsibleUserId: ticket.responsibleUserId,
      version: ticket.version,
      responsibilityEvent: ticket.responsibilityEvent,
    })
    .from(ticket)
    .where(
      and(eq(ticket.id, ticketID), isNull(ticket.trashedAt), isNull(ticket.convertedToEpicId)),
    );
  if (!found) throw new CommandError("not-found", "Ticket not found");
  await projectAuthorityIn(transaction, userID, found.projectId);
  const [[followRow], people] = await Promise.all([
    ticketsIn(db, userID, [found.projectId], ticketID),
    peopleIn(transaction, found.projectId),
  ]);
  return {
    projectID: found.projectId,
    responsibilityEvent: found.responsibilityEvent ?? null,
    view: ticketAttentionSchema.parse({
      responsibleId: found.responsibleUserId,
      version: found.version,
      following: followRow?.following ?? false,
      people,
    }),
  };
}

const setTicketFollowIn = (
  db: InboxTransactionDB,
  ticketID: string,
  userID: string,
  following: boolean,
) =>
  db
    .update(ticket)
    .set({
      followerOverrides: sql`jsonb_set(${ticket.followerOverrides}, ARRAY[${userID}::text], to_jsonb(${following}::boolean), true)`,
    })
    .where(and(eq(ticket.id, ticketID), isNull(ticket.trashedAt), isNull(ticket.convertedToEpicId)))
    .returning({ id: ticket.id });

function validateResponsibilityReplay(
  current: Awaited<ReturnType<typeof readTicketAttentionIn>>,
  userID: string,
  input: z.output<typeof responsibilityInput>,
) {
  const receipt =
    current.responsibilityEvent?.id === input.commandId ? current.responsibilityEvent : null;
  if (!receipt) return null;
  if (
    receipt.actorId !== userID ||
    (receipt.userId ?? null) !== input.responsibleId ||
    receipt.expectedVersion !== input.expectedVersion
  )
    throw new CommandError("conflict", "Responsibility command identity changed");
  return current.view;
}

export async function updateResponsibilityIn(
  transaction: DatabaseTransaction,
  userID: string,
  ticketID: string,
  input: z.output<typeof responsibilityInput>,
) {
  const db = drizzleTransaction(transaction);
  const current = await readTicketAttentionIn(transaction, userID, ticketID);
  const replayed = validateResponsibilityReplay(current, userID, input);
  if (replayed) return replayed;
  if (current.view.version !== input.expectedVersion)
    throw new CommandError("conflict", "Responsibility changed. Reload before assigning.");
  if (input.responsibleId && !current.view.people.some((p) => p.id === input.responsibleId))
    throw new CommandError("conflict", "Choose an active member of this Project.");

  const [updated] = await db
    .update(ticket)
    .set({
      responsibleUserId: input.responsibleId,
      version: current.view.version + 1,
      updatedAt: sql`now()`,
      responsibilityEvent: {
        id: input.commandId,
        actorId: userID,
        userId: input.responsibleId,
        expectedVersion: input.expectedVersion,
        createdAt: new Date().toISOString(),
      },
    })
    .where(
      and(
        eq(ticket.id, ticketID),
        eq(ticket.version, input.expectedVersion),
        isNull(ticket.trashedAt),
        isNull(ticket.convertedToEpicId),
      ),
    )
    .returning({ id: ticket.id });
  if (!updated) {
    const latest = await readTicketAttentionIn(transaction, userID, ticketID);
    const concurrentReplay = validateResponsibilityReplay(latest, userID, input);
    if (concurrentReplay) return concurrentReplay;
    throw new CommandError("conflict", "Responsibility changed. Reload before assigning.");
  }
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
  const current = await readTicketAttentionIn(transaction, userID, ticketID);
  const [updated] = await setTicketFollowIn(
    drizzleTransaction(transaction),
    ticketID,
    userID,
    following,
  );
  if (!updated) throw new CommandError("not-found", "Ticket not found");
  await notifyInvalidation(
    transaction,
    ticketInvalidationEvents({ projectId: current.projectID, ticketId: ticketID }),
  );
  return { ...current.view, following };
}
