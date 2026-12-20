import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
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
  inboxStateInput,
  responsibilityInput,
} from "./contracts";

const liveTicketWhere = (ticketID: string) =>
  and(eq(ticket.id, ticketID), isNull(ticket.trashedAt), isNull(ticket.convertedToEpicId));

const peopleIn = (db: DbExecutor, projectID: string): Promise<AttentionPerson[]> =>
  db
    .select({
      id: authUser.id,
      name: authUser.name,
      develop: sql<boolean>`${projectMembership.role}='developer' OR ${authUser.administratorSince} IS NOT NULL`,
      manage: sql<boolean>`${projectMembership.manageProject} OR ${authUser.administratorSince} IS NOT NULL`,
    })
    .from(projectMembership)
    .innerJoin(authUser, eq(authUser.id, projectMembership.userId))
    .where(and(eq(projectMembership.projectId, projectID), isNull(authUser.disabledAt)))
    .orderBy(sql`lower(${authUser.name})`, authUser.id);

async function readTicketAttentionIn(db: DbExecutor, userID: string, ticketID: string) {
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
    .where(liveTicketWhere(ticketID));
  if (!found) throw new CommandError("not-found", "Ticket not found");
  await projectAuthorityIn(db, userID, found.projectId);
  const people = await peopleIn(db, found.projectId);
  const override = found.followerOverrides[userID];
  return {
    projectID: found.projectId,
    title: found.title,
    view: {
      responsibleId: found.responsibleUserId,
      version: found.version,
      following: override ?? (found.createdBy === userID || found.responsibleUserId === userID),
      people,
    },
  };
}

const setTicketFollowIn = (db: DbExecutor, ticketID: string, userID: string, following: boolean) =>
  db
    .update(ticket)
    .set({
      followerOverrides: sql`jsonb_set(${ticket.followerOverrides}, ARRAY[${userID}::text], to_jsonb(${following}::boolean), true)`,
    })
    .where(liveTicketWhere(ticketID))
    .returning({ id: ticket.id });

export function createInboxService(database: ReturnType<typeof createDatabase>) {
  return {
    async list(userID: string): Promise<InboxView> {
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
        .where(
          and(
            eq(inboxItem.userId, userID),
            inArray(inboxItem.projectId, projectIDs),
            or(
              isNull(inboxItem.ticketId),
              and(isNull(ticket.trashedAt), isNull(ticket.convertedToEpicId)),
            ),
            or(
              eq(inboxItem.needsAction, false),
              isNull(ticket.state),
              notInArray(ticket.state, ["done", "cancelled"]),
            ),
            or(eq(inboxItem.needsAction, true), eq(inboxItem.archived, false)),
          ),
        )
        .orderBy(desc(inboxItem.updatedAt), asc(inboxItem.itemKey))
        .limit(200);

      const items: InboxItem[] = rows.map(({ itemKey, updatedAt, ...row }) => ({
        ...row,
        id: itemKey,
        kind: row.kind as InboxItemKind,
        ticketTitle:
          row.ticketTitle ?? (row.target === "inputs" ? "Project inputs" : "Project chat"),
        createdAt: updatedAt.toISOString(),
        archived: !row.needsAction && row.archived,
      }));
      return {
        items,
        count: items.filter((item) => item.needsAction || (!item.archived && item.unread)).length,
      };
    },
    people: (userID: string, projectID: string) =>
      database.db.transaction(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        return peopleIn(tx, projectID);
      }),
    ticket: (userID: string, ticketID: string) =>
      database.db.transaction(
        async (tx) => (await readTicketAttentionIn(tx, userID, ticketID)).view,
      ),
    responsibility: (
      userID: string,
      ticketID: string,
      input: z.output<typeof responsibilityInput>,
    ) =>
      database.db.transaction(async (db) => {
        const current = await readTicketAttentionIn(db, userID, ticketID);
        if (input.responsibleId && !current.view.people.some((p) => p.id === input.responsibleId))
          throw new CommandError("conflict", "Choose an active member of this Project.");
        const [updated] = await db
          .update(ticket)
          .set({
            responsibleUserId: input.responsibleId,
            version: sql<number>`${ticket.version} + 1`,
            updatedAt: sql`now()`,
          })
          .where(liveTicketWhere(ticketID))
          .returning({ id: ticket.id, version: ticket.version });
        if (!updated) throw new CommandError("not-found", "Ticket not found");
        const assignedChanged =
          Boolean(input.responsibleId) && input.responsibleId !== current.view.responsibleId;
        if (assignedChanged && input.responsibleId) {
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
            await notifyUserInboxInvalidation(db, input.responsibleId);
          }
        }
        await notifyInvalidation(
          db,
          ticketInvalidationEvents({
            projectId: current.projectID,
            ticketId: ticketID,
            planning: true,
            conversation: true,
          }),
        );
        return {
          ...current.view,
          responsibleId: input.responsibleId,
          version: updated.version,
          following:
            assignedChanged && input.responsibleId === userID ? true : current.view.following,
        };
      }),
    follow: (userID: string, ticketID: string, following: boolean) =>
      database.db.transaction(async (tx) => {
        const current = await readTicketAttentionIn(tx, userID, ticketID);
        const [updated] = await setTicketFollowIn(tx, ticketID, userID, following);
        if (!updated) throw new CommandError("not-found", "Ticket not found");
        await notifyInvalidation(
          tx,
          ticketInvalidationEvents({ projectId: current.projectID, ticketId: ticketID }),
        );
        return { ...current.view, following };
      }),
    setState: (userID: string, input: z.output<typeof inboxStateInput>) =>
      database.db.transaction(async (db) => {
        await requireActiveAccountIn(db, userID);
        const [row] = await db
          .select({ id: inboxItem.id, needsAction: inboxItem.needsAction })
          .from(inboxItem)
          .where(and(eq(inboxItem.userId, userID), eq(inboxItem.itemKey, input.itemId)));
        if (!row) return;
        if (row.needsAction && input.action === "archive")
          throw new CommandError(
            "conflict",
            "Resolve this request in its source. Reading does not complete it.",
          );
        await db
          .update(inboxItem)
          .set({
            unread: input.action === "unread",
            archived: input.action === "archive",
            updatedAt: sql`now()`,
          })
          .where(eq(inboxItem.id, row.id));
        await notifyUserInboxInvalidation(db, userID);
      }),
  };
}
