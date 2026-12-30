import { and, eq, isNull } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { DbExecutor } from "#db/client";
import {
  conversationInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { authUser, project, projectMembership, ticket, ticketConversation } from "#db/schema";
import { attachmentIDs } from "#domain/conversation";
import { countAcceptanceCriteria, parseInitialRequirementMarkdown } from "#domain/requirement";
import { createTicketInput } from "#domain/ticket";

/** Initial Ticket creation. Callers own transaction & authorization. */
export async function insertInitialTicketIn(
  db: DbExecutor,
  input: {
    id: string;
    projectId: string;
    epicId?: string | null;
    sourceTicketId?: string | null;
    title: string;
    description: string;
    currentContent?: string | null;
    state: "inbox" | "ready";
    createdBy: string;
    ignoreExisting?: true;
  },
) {
  const insert = db.insert(ticket).values({
    id: input.id,
    projectId: input.projectId,
    epicId: input.epicId ?? null,
    sourceTicketId: input.sourceTicketId ?? null,
    title: input.title,
    description: input.description,
    currentContent: input.currentContent ?? null,
    criteriaCount: countAcceptanceCriteria(input.currentContent),
    state: input.state,
    createdBy: input.createdBy,
  });
  const created = await (input.ignoreExisting
    ? insert.onConflictDoNothing({ target: ticket.id })
    : insert
  ).returning({ id: ticket.id });
  if (created.length) {
    const referenced = `${input.description}\n${input.currentContent ?? ""}`;
    if (attachmentIDs(referenced).length)
      await bindAttachmentReferencesIn(db, {
        projectId: input.projectId,
        actorId: input.createdBy,
        content: referenced,
        shared: true,
      });
    await notifyInvalidation(
      db,
      ticketInvalidationEvents({
        projectId: input.projectId,
        ticketId: input.id,
        planning: true,
        conversation: true,
      }),
    );
  }
  return created;
}

/** The authoritative create command shared by planning sync and Kabiro MCP. */
export async function createPlanningTicketIn(db: DbExecutor, userID: string, value: unknown) {
  const input = createTicketInput.parse(value);
  const [access] = await db
    .select({
      disabledAt: authUser.disabledAt,
      administratorSince: authUser.administratorSince,
      projectId: project.id,
      memberUserId: projectMembership.userId,
    })
    .from(authUser)
    .leftJoin(project, eq(project.id, input.projectId))
    .leftJoin(
      projectMembership,
      and(eq(projectMembership.projectId, input.projectId), eq(projectMembership.userId, userID)),
    )
    .where(eq(authUser.id, userID));
  const allowed = Boolean(
    access &&
      !access.disabledAt &&
      access.projectId &&
      (access.administratorSince || access.memberUserId),
  );
  if (!allowed) throw new Error("Project not found");
  const requestedState = input.state ?? "inbox";
  const initialRequirement =
    requestedState === "ready" && input.description.trim()
      ? parseInitialRequirementMarkdown(input.description)
      : undefined;
  const state =
    requestedState === "ready" && !initialRequirement && !input.conversationId
      ? "inbox"
      : requestedState;
  const created = await insertInitialTicketIn(db, {
    ...input,
    state,
    createdBy: userID,
    ignoreExisting: true,
    currentContent: initialRequirement?.canonicalContent ?? null,
  });
  if (created.length && input.conversationId) {
    const [adopted] = await db
      .update(ticketConversation)
      .set({
        ticketId: input.id,
        settledAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(ticketConversation.id, input.conversationId),
          eq(ticketConversation.projectId, input.projectId),
          eq(ticketConversation.createdBy, userID),
          isNull(ticketConversation.ticketId),
        ),
      )
      .returning({ id: ticketConversation.id });
    if (adopted) {
      await notifyInvalidation(db, [
        ...conversationInvalidationEvents({
          projectId: input.projectId,
          ticketId: null,
          audience: userID,
        }),
        ...conversationInvalidationEvents({
          projectId: input.projectId,
          ticketId: input.id,
          audience: "shared",
        }),
      ]);
    }
  }
  if (!created.length) {
    const previous = await db
      .select({ id: ticket.id })
      .from(ticket)
      .where(
        and(
          eq(ticket.id, input.id),
          eq(ticket.projectId, input.projectId),
          eq(ticket.createdBy, userID),
          eq(ticket.title, input.title),
          eq(ticket.description, input.description),
          eq(ticket.state, state),
        ),
      );
    if (!previous.length)
      throw new Error(
        "This draft was already created with different content. Open the saved Ticket.",
      );
  }
  return { id: input.id, projectId: input.projectId, title: input.title, state };
}
