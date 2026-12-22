import { and, eq, isNull, sql } from "drizzle-orm";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { DbExecutor } from "#db/client";
import {
  conversationInvalidationEvents,
  notifyInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import {
  authUser,
  project,
  projectMembership,
  ticket,
  ticketConversation,
  ticketRevision,
} from "#db/schema";
import { attachmentIDs } from "#domain/conversation";
import { requirementDigest } from "#domain/digests";
import { parseInitialRequirementMarkdown } from "#domain/requirement";
import { createTicketInput } from "#domain/ticket";

// Server-side product authoring. The caller owns the transaction and authorization.
export type TicketAuthoringRevision = {
  id: string;
  kind: "requirement";
  ordinal: number;
  authorKind?: "human" | "ai";
  proposalEntryId?: string;
  meta?: Record<string, unknown>;
};

/** Write one immutable authoring snapshot after the caller checks authority, scope and revision bases. */
export async function appendTicketAuthoringIn(
  db: DbExecutor,
  input: {
    projectId?: string;
    ticketId: string;
    createdBy: string;
    title: string;
    description: string;
    canonicalContent: string;
    revision: TicketAuthoringRevision;
    notify?: boolean;
  },
) {
  let resolvedProjectId = input.projectId;
  const resolveProjectId = async () => {
    if (resolvedProjectId) return resolvedProjectId;
    const [row] = await db
      .select({ projectId: ticket.projectId })
      .from(ticket)
      .where(eq(ticket.id, input.ticketId));
    if (!row) throw new Error("Ticket not found");
    resolvedProjectId = row.projectId;
    return resolvedProjectId;
  };
  const { revision } = input;
  const contentDigest = requirementDigest(input.canonicalContent);
  await db
    .insert(ticketRevision)
    .values({
      id: revision.id,
      ticketId: input.ticketId,
      kind: revision.kind,
      ordinal: revision.ordinal,
      canonicalContent: input.canonicalContent,
      contentDigest,
      requirementRevisionId: null,
      createdBy: input.createdBy,
      authorKind: revision.authorKind ?? "human",
      proposalEntryId: revision.proposalEntryId ?? null,
      meta: {
        ...revision.meta,
        title: input.title,
        description: input.description,
      },
    })
    .returning({ id: ticketRevision.id });

  const referencedContent = `${input.description}\n${input.canonicalContent}`;
  if (attachmentIDs(referencedContent).length)
    await bindAttachmentReferencesIn(db, {
      projectId: await resolveProjectId(),
      actorId: input.createdBy,
      content: referencedContent,
      shared: true,
    });
  if (input.notify !== false) {
    await notifyInvalidation(
      db,
      ticketInvalidationEvents({
        projectId: await resolveProjectId(),
        ticketId: input.ticketId,
        conversation: true,
      }),
    );
  }
}

/** Initial Ticket authoring only. Callers retain command replay, provenance and approval decisions. */
export async function insertInitialTicketIn(
  db: DbExecutor,
  input: {
    id: string;
    projectId: string;
    epicId?: string | null;
    sourceTicketId?: string | null;
    title: string;
    description: string;
    state: "inbox" | "ready";
    createdBy: string;
    // The planning create command checks the saved content itself on replay.
    ignoreExisting?: true;
    authoring?: {
      id: string;
      canonicalContent: string;
      authorKind?: "human" | "ai";
      proposalEntryId?: string;
      meta?: Record<string, unknown>;
    };
  },
) {
  const insert = db.insert(ticket).values({
    id: input.id,
    projectId: input.projectId,
    epicId: input.epicId ?? null,
    sourceTicketId: input.sourceTicketId ?? null,
    title: input.title,
    description: input.description,
    currentContent: input.authoring?.canonicalContent ?? null,
    state: input.state,
    createdBy: input.createdBy,
  });
  const created = await (input.ignoreExisting
    ? insert.onConflictDoNothing({ target: ticket.id })
    : insert
  ).returning({ id: ticket.id });
  if (created.length) {
    if (input.authoring) {
      await appendTicketAuthoringIn(db, {
        projectId: input.projectId,
        ticketId: input.id,
        createdBy: input.createdBy,
        title: input.title,
        description: input.description,
        canonicalContent: input.authoring.canonicalContent,
        revision: {
          id: input.authoring.id,
          kind: "requirement",
          ordinal: 1,
          ...(input.authoring.authorKind ? { authorKind: input.authoring.authorKind } : {}),
          ...(input.authoring.proposalEntryId
            ? { proposalEntryId: input.authoring.proposalEntryId }
            : {}),
          ...(input.authoring.meta ? { meta: input.authoring.meta } : {}),
        },
        notify: false,
      });
    } else if (attachmentIDs(input.description).length) {
      await bindAttachmentReferencesIn(db, {
        projectId: input.projectId,
        actorId: input.createdBy,
        content: input.description,
        shared: true,
      });
    }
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
  const authoring = initialRequirement
    ? {
        id: crypto.randomUUID(),
        canonicalContent: initialRequirement.canonicalContent,
        authorKind: "human" as const,
      }
    : undefined;
  const created = await insertInitialTicketIn(db, {
    ...input,
    state,
    createdBy: userID,
    ignoreExisting: true,
    ...(authoring ? { authoring } : {}),
  });
  if (created.length && input.conversationId) {
    const [adopted] = await db
      .update(ticketConversation)
      .set({
        ticketId: input.id,
        settledAt: null,
        version: sql`${ticketConversation.version} + 1`,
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
