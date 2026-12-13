import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { createDatabase } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { type TicketFollowUpSource, ticket, ticketRevision } from "#db/schema";
import { attachmentIDs } from "#domain/conversation";
import { requirementDigest } from "#domain/digests";
import { parseInitialRequirementMarkdown } from "#domain/requirement";
import { createTicketInput } from "#domain/ticket";

export { parseInitialRequirementMarkdown };

// Server-side product authoring. The caller owns the transaction and authorization.
type Database = ReturnType<typeof createDatabase>["db"];
type DocumentAuthor = {
  inputDigest: string;
  authorKind: "human" | "ai";
  proposalEntryId?: string;
};

/** Write immutable authoring snapshots after the caller checks authority, scope and revision bases. */
export async function appendTicketAuthoringIn(
  db: Pick<Database, "insert" | "select" | "execute">,
  input: {
    projectId?: string;
    ticketId: string;
    createdBy: string;
    title: string;
    description: string;
    canonicalContent: string;
    requirement?: { id: string; ordinal: number };
    document?: DocumentAuthor & {
      id: string;
      ordinal: number;
      requirementRevisionId: string | null;
    };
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
  const contentDigest = requirementDigest(input.canonicalContent);
  if (input.requirement) {
    await db
      .insert(ticketRevision)
      .values({
        id: input.requirement.id,
        ticketId: input.ticketId,
        kind: "requirement",
        ordinal: input.requirement.ordinal,
        canonicalContent: input.canonicalContent,
        contentDigest,
        createdBy: input.createdBy,
      })
      .returning({ id: ticketRevision.id });
    if (attachmentIDs(input.canonicalContent).length)
      await bindAttachmentReferencesIn(db, {
        projectId: await resolveProjectId(),
        actorId: input.createdBy,
        kind: "requirement",
        referenceId: input.requirement.id,
        content: input.canonicalContent,
        shared: true,
      });
  }
  if (input.document) {
    await db
      .insert(ticketRevision)
      .values({
        id: input.document.id,
        ticketId: input.ticketId,
        kind: "document",
        ordinal: input.document.ordinal,
        canonicalContent: input.canonicalContent,
        contentDigest,
        requirementRevisionId: input.document.requirementRevisionId,
        createdBy: input.createdBy,
        authorKind: input.document.authorKind,
        proposalEntryId: input.document.proposalEntryId ?? null,
        meta: {
          title: input.title,
          description: input.description,
          inputDigest: input.document.inputDigest,
        },
      })
      .returning({ id: ticketRevision.id });
    const documentContent = `${input.description}\n${input.canonicalContent}`;
    if (attachmentIDs(documentContent).length)
      await bindAttachmentReferencesIn(db, {
        projectId: await resolveProjectId(),
        actorId: input.createdBy,
        kind: "ticket",
        referenceId: input.document.id,
        content: documentContent,
        shared: true,
      });
  }
  if (input.requirement || input.document) {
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
  db: Pick<Database, "insert" | "select" | "execute">,
  input: {
    id: string;
    projectId: string;
    epicId?: string | null;
    sourceTicketId?: string | null;
    followUpSource?: TicketFollowUpSource | null;
    title: string;
    description: string;
    state: "inbox" | "ready";
    createdBy: string;
    // The planning create command checks the saved content itself on replay.
    ignoreExisting?: true;
    authoring?: {
      requirement: { id: string; canonicalContent: string };
      document?: DocumentAuthor & { id: string };
    };
  },
) {
  const insert = db.insert(ticket).values({
    id: input.id,
    projectId: input.projectId,
    epicId: input.epicId ?? null,
    sourceTicketId: input.sourceTicketId ?? null,
    followUpSource: input.followUpSource ?? null,
    title: input.title,
    description: input.description,
    state: input.state,
    createdBy: input.createdBy,
  });
  const created = await (input.ignoreExisting
    ? insert.onConflictDoNothing({ target: ticket.id })
    : insert
  ).returning({ id: ticket.id });
  if (created.length) {
    await bindAttachmentReferencesIn(db, {
      projectId: input.projectId,
      actorId: input.createdBy,
      kind: "ticket",
      referenceId: input.id,
      content: input.description,
      shared: true,
    });
    if (input.authoring)
      await appendTicketAuthoringIn(db, {
        projectId: input.projectId,
        ticketId: input.id,
        createdBy: input.createdBy,
        title: input.title,
        description: input.description,
        canonicalContent: input.authoring.requirement.canonicalContent,
        requirement: { id: input.authoring.requirement.id, ordinal: 1 },
        ...(input.authoring.document
          ? {
              document: {
                ...input.authoring.document,
                ordinal: 1,
                requirementRevisionId: input.authoring.requirement.id,
              },
            }
          : {}),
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
export async function createPlanningTicketIn(
  db: Pick<Database, "insert" | "select" | "execute">,
  userID: string,
  value: unknown,
) {
  const input = createTicketInput.parse(value);
  const access = z.array(z.object({ allowed: z.boolean() })).parse(
    await db.execute(sql`
    WITH account AS (SELECT user_id, administrator_since FROM kabiro.account_access WHERE user_id=${userID}::uuid
      AND disabled_at IS NULL AND directory_disabled_at IS NULL FOR SHARE),
    membership AS (SELECT user_id FROM kabiro.project_membership
      WHERE project_id=${input.projectId}::uuid AND user_id=${userID}::uuid FOR SHARE),
    project AS (SELECT id FROM kabiro.project WHERE id=${input.projectId}::uuid FOR SHARE)
    SELECT EXISTS(SELECT 1 FROM project) AND EXISTS(SELECT 1 FROM account) AND
      (EXISTS(SELECT 1 FROM account WHERE administrator_since IS NOT NULL)
       OR EXISTS(SELECT 1 FROM membership)) AS allowed
  `),
  );
  if (!access[0]?.allowed) throw new Error("Project not found");
  const state = input.state ?? "inbox";
  const initialRequirement =
    state === "ready" && input.description.trim()
      ? parseInitialRequirementMarkdown(input.description)
      : undefined;
  const authoring = initialRequirement
    ? {
        requirement: {
          id: crypto.randomUUID(),
          canonicalContent: initialRequirement.canonicalContent,
        },
        document: {
          id: crypto.randomUUID(),
          inputDigest: requirementDigest(
            JSON.stringify({
              title: input.title,
              description: input.description,
              canonicalContent: initialRequirement.canonicalContent,
            }),
          ),
          authorKind: "human" as const,
        },
      }
    : undefined;
  const created = await insertInitialTicketIn(db, {
    ...input,
    state,
    createdBy: userID,
    ignoreExisting: true,
    ...(authoring ? { authoring } : {}),
  });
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
