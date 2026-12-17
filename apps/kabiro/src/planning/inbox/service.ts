import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { upsertInboxItemsIn } from "#db/inbox";
import {
  notifyInvalidation,
  notifyUserInboxInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { authUser, inboxItem, project, projectMembership, ticket } from "#db/schema";
import { projectAuthorityIn, requireActiveAccountIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type {
  AttentionPerson,
  InboxItem,
  InboxItemKind,
  InboxView,
  inboxReceiptInput,
  responsibilityInput,
} from "./contracts";

type InboxDatabase = ReturnType<typeof createDatabase>;

const memberCapabilities = {
  develop: sql<boolean>`${projectMembership.role}='developer' OR ${authUser.administratorSince} IS NOT NULL`,
  manage: sql<boolean>`${projectMembership.manageProject} OR ${authUser.administratorSince} IS NOT NULL`,
};

const peopleIn = (tx: DatabaseTransaction, projectID: string): Promise<AttentionPerson[]> =>
  drizzleTransaction(tx)
    .select({ id: authUser.id, name: authUser.name, ...memberCapabilities })
    .from(projectMembership)
    .innerJoin(authUser, eq(authUser.id, projectMembership.userId))
    .where(and(eq(projectMembership.projectId, projectID), isNull(authUser.disabledAt)))
    .orderBy(sql`lower(${authUser.name})`, authUser.id);

async function readTicketAttentionIn(tx: DatabaseTransaction, userID: string, ticketID: string) {
  const db = drizzleTransaction(tx);
  const [found] = await db
    .select({
      id: ticket.id,
      projectId: ticket.projectId,
      title: ticket.title,
      createdBy: ticket.createdBy,
      responsibleUserId: ticket.responsibleUserId,
      followerOverrides: ticket.followerOverrides,
      version: ticket.version,
    })
    .from(ticket)
    .where(
      and(eq(ticket.id, ticketID), isNull(ticket.trashedAt), isNull(ticket.convertedToEpicId)),
    );
  if (!found) throw new CommandError("not-found", "Ticket not found");
  await projectAuthorityIn(tx, userID, found.projectId);
  const people = await peopleIn(tx, found.projectId);
  const override = found.followerOverrides[userID];
  const following =
    override !== undefined
      ? override
      : found.createdBy === userID || found.responsibleUserId === userID;
  return {
    projectID: found.projectId,
    title: found.title,
    view: {
      responsibleId: found.responsibleUserId,
      version: found.version,
      following,
      people,
    },
  };
}

const setTicketFollowIn = (
  db: ReturnType<typeof drizzleTransaction>,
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

async function listInbox(database: InboxDatabase, userID: string): Promise<InboxView> {
  const db = database.db;
  const { systemManager } = await requireActiveAccountIn(db, userID);
  const allowedProjects = systemManager
    ? await db.select({ id: project.id }).from(project)
    : await db
        .select({ id: projectMembership.projectId })
        .from(projectMembership)
        .where(eq(projectMembership.userId, userID));
  const projectIDs = allowedProjects.map((p) => p.id);
  if (!projectIDs.length) return { items: [], count: 0 };

  const rows = await db
    .select({
      itemKey: inboxItem.itemKey,
      kind: inboxItem.kind,
      eventId: inboxItem.eventId,
      projectId: inboxItem.projectId,
      projectName: project.name,
      ticketId: inboxItem.ticketId,
      ticketTitle: ticket.title,
      ticketState: ticket.state,
      ticketTrashedAt: ticket.trashedAt,
      ticketConvertedToEpicId: ticket.convertedToEpicId,
      title: inboxItem.title,
      preview: inboxItem.preview,
      target: inboxItem.target,
      targetId: inboxItem.targetId,
      contextId: inboxItem.contextId,
      needsAction: inboxItem.needsAction,
      unread: inboxItem.unread,
      archived: inboxItem.archived,
      updates: inboxItem.updates,
      updatedAt: inboxItem.updatedAt,
    })
    .from(inboxItem)
    .innerJoin(project, eq(project.id, inboxItem.projectId))
    .leftJoin(ticket, eq(ticket.id, inboxItem.ticketId))
    .where(and(eq(inboxItem.userId, userID), inArray(inboxItem.projectId, projectIDs)))
    .orderBy(desc(inboxItem.updatedAt), asc(inboxItem.itemKey))
    .limit(200);

  const items: InboxItem[] = [];
  for (const row of rows) {
    if (row.ticketId && (row.ticketTrashedAt || row.ticketConvertedToEpicId)) continue;
    if (row.needsAction && (row.ticketState === "done" || row.ticketState === "cancelled")) {
      continue;
    }
    items.push({
      id: row.itemKey,
      kind: row.kind as InboxItemKind,
      eventId: row.eventId,
      projectId: row.projectId,
      projectName: row.projectName,
      ticketId: row.ticketId,
      ticketTitle: row.ticketTitle ?? (row.target === "inputs" ? "Project inputs" : "Project chat"),
      title: row.title,
      preview: row.preview,
      createdAt: row.updatedAt.toISOString(),
      needsAction: row.needsAction,
      unread: row.unread,
      archived: !row.needsAction && row.archived,
      updates: row.updates,
      target: row.target,
      targetId: row.targetId,
      contextId: row.contextId,
    });
  }
  return {
    items,
    count: items.filter((item) => item.needsAction || (!item.archived && item.unread)).length,
  };
}

export function createInboxService(database: InboxDatabase) {
  return {
    list: (userID: string) => listInbox(database, userID),
    people: (userID: string, projectID: string) =>
      database.client.begin(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        return peopleIn(tx, projectID);
      }),
    ticket: (userID: string, ticketID: string) =>
      database.client.begin(async (tx) => (await readTicketAttentionIn(tx, userID, ticketID)).view),
    responsibility: (
      userID: string,
      ticketID: string,
      input: z.output<typeof responsibilityInput>,
    ) =>
      database.client.begin(async (tx) => {
        const db = drizzleTransaction(tx);
        const current = await readTicketAttentionIn(tx, userID, ticketID);
        if (input.responsibleId && !current.view.people.some((p) => p.id === input.responsibleId))
          throw new CommandError("conflict", "Choose an active member of this Project.");
        const [updated] = await db
          .update(ticket)
          .set({
            responsibleUserId: input.responsibleId,
            version: sql<number>`${ticket.version} + 1`,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(ticket.id, ticketID),
              isNull(ticket.trashedAt),
              isNull(ticket.convertedToEpicId),
            ),
          )
          .returning({ id: ticket.id });
        if (!updated) throw new CommandError("not-found", "Ticket not found");
        if (input.responsibleId && input.responsibleId !== current.view.responsibleId) {
          await setTicketFollowIn(db, ticketID, input.responsibleId, true);
          if (input.responsibleId !== userID) {
            await upsertInboxItemsIn(db, {
              userIds: [input.responsibleId],
              itemKey: `responsibility:${ticketID}`,
              kind: "responsibility",
              eventId: input.commandId,
              projectId: current.projectID,
              ticketId: ticketID,
              title: "You are responsible for this Ticket",
              preview: current.title,
              target: "ticket",
              targetId: ticketID,
              needsAction: false,
            });
            await notifyUserInboxInvalidation(tx, input.responsibleId);
          }
        }
        await notifyInvalidation(
          tx,
          ticketInvalidationEvents({
            projectId: current.projectID,
            ticketId: ticketID,
            planning: true,
            conversation: true,
          }),
        );
        return (await readTicketAttentionIn(tx, userID, ticketID)).view;
      }),
    follow: (userID: string, ticketID: string, following: boolean) =>
      database.client.begin(async (tx) => {
        const current = await readTicketAttentionIn(tx, userID, ticketID);
        const [updated] = await setTicketFollowIn(
          drizzleTransaction(tx),
          ticketID,
          userID,
          following,
        );
        if (!updated) throw new CommandError("not-found", "Ticket not found");
        await notifyInvalidation(
          tx,
          ticketInvalidationEvents({ projectId: current.projectID, ticketId: ticketID }),
        );
        return { ...current.view, following };
      }),
    receipt: (userID: string, input: z.output<typeof inboxReceiptInput>) =>
      database.client.begin(async (tx) => {
        await requireActiveAccountIn(tx, userID);
        const db = drizzleTransaction(tx);
        const [row] = await db
          .select({ id: inboxItem.id, needsAction: inboxItem.needsAction })
          .from(inboxItem)
          .where(and(eq(inboxItem.userId, userID), eq(inboxItem.itemKey, input.itemId)));
        if (!row) return;
        if (row.needsAction && input.action === "archive") {
          throw new CommandError(
            "conflict",
            "Resolve this request in its source. Reading does not complete it.",
          );
        }
        await db
          .update(inboxItem)
          .set({
            unread: input.action === "unread",
            archived: input.action === "archive",
            updatedAt: sql`now()`,
          })
          .where(eq(inboxItem.id, row.id));
        await notifyUserInboxInvalidation(tx, userID);
      }),
  };
}
