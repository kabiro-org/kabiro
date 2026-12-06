import { and, desc, eq, isNull, ne } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  change,
  developmentWorkspace,
  requirementApproval,
  requirementRevision,
  technicalDesignRevision,
  ticket,
} from "#db/schema";
import { projectAuthorityIn } from "../access/authority";
import { CommandError } from "../command-error";
import type { ExternalToolContext } from "./external-schemas";

export function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

const listTicketsInput = z.strictObject({
  projectID: z.uuid(),
  state: z.enum(["inbox", "backlog", "ready", "in-progress", "cancelled", "done"]).optional(),
  includeTrashed: z.boolean().default(false),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(100).default(50),
});

async function readTicketList(ctx: ExternalToolContext, input: z.infer<typeof listTicketsInput>) {
  const { database } = ctx.services;
  await database.client.begin((sql) => projectAuthorityIn(sql, ctx.actor.userID, input.projectID));
  const db = drizzleTransaction(database.client);
  const rows = await db
    .select({
      ticketID: ticket.id,
      projectID: ticket.projectId,
      epicID: ticket.epicId,
      title: ticket.title,
      state: ticket.state,
      version: ticket.version,
      updatedAt: ticket.updatedAt,
      trashedAt: ticket.trashedAt,
      activeChangeID: change.id,
      activeChangeState: change.state,
      workspaceID: developmentWorkspace.id,
    })
    .from(ticket)
    .leftJoin(
      change,
      and(
        eq(change.ticketId, ticket.id),
        isNull(change.cancelledAt),
        ne(change.state, "cancelled"),
      ),
    )
    .leftJoin(developmentWorkspace, eq(developmentWorkspace.changeId, change.id))
    .where(
      and(
        eq(ticket.projectId, input.projectID),
        input.state ? eq(ticket.state, input.state) : undefined,
        input.includeTrashed ? undefined : isNull(ticket.trashedAt),
      ),
    )
    .orderBy(desc(ticket.updatedAt), desc(ticket.id))
    .offset(input.offset)
    .limit(input.limit + 1);
  return {
    tickets: rows.slice(0, input.limit).map((row) => ({
      ...row,
      updatedAt: iso(row.updatedAt),
      trashedAt: iso(row.trashedAt),
    })),
    nextOffset: rows.length > input.limit ? input.offset + input.limit : null,
  };
}

async function readTicketRevisions(db: ReturnType<typeof drizzleTransaction>, ticketID: string) {
  const [[latestReq], [approvedReq], [latestDesign], [activeChange]] = await Promise.all([
    db
      .select({
        id: requirementRevision.id,
        ordinal: requirementRevision.ordinal,
        canonicalContent: requirementRevision.canonicalContent,
        contentDigest: requirementRevision.contentDigest,
        createdAt: requirementRevision.createdAt,
        approvalID: requirementApproval.id,
        approvedAt: requirementApproval.approvedAt,
      })
      .from(requirementRevision)
      .leftJoin(
        requirementApproval,
        eq(requirementApproval.requirementRevisionId, requirementRevision.id),
      )
      .where(eq(requirementRevision.ticketId, ticketID))
      .orderBy(desc(requirementRevision.ordinal))
      .limit(1),
    db
      .select({
        id: requirementRevision.id,
        ordinal: requirementRevision.ordinal,
        canonicalContent: requirementRevision.canonicalContent,
        contentDigest: requirementRevision.contentDigest,
        approvalID: requirementApproval.id,
        approvedAt: requirementApproval.approvedAt,
        technicalDesignRevisionID: requirementApproval.technicalDesignRevisionId,
      })
      .from(requirementApproval)
      .innerJoin(
        requirementRevision,
        eq(requirementRevision.id, requirementApproval.requirementRevisionId),
      )
      .where(eq(requirementApproval.ticketId, ticketID))
      .limit(1),
    db
      .select({
        id: technicalDesignRevision.id,
        ordinal: technicalDesignRevision.ordinal,
        requirementRevisionID: technicalDesignRevision.requirementRevisionId,
        sourceCommit: technicalDesignRevision.sourceCommit,
        canonicalContent: technicalDesignRevision.canonicalContent,
        contentDigest: technicalDesignRevision.contentDigest,
        citations: technicalDesignRevision.citations,
        authorKind: technicalDesignRevision.authorKind,
        createdAt: technicalDesignRevision.createdAt,
      })
      .from(technicalDesignRevision)
      .where(eq(technicalDesignRevision.ticketId, ticketID))
      .orderBy(desc(technicalDesignRevision.ordinal))
      .limit(1),
    db
      .select({
        changeID: change.id,
        branchName: change.branchName,
        baseSha: change.baseSha,
        state: change.state,
        failure: change.failure,
        runtimeAttemptID: change.runtimeAttemptId,
        workspaceID: developmentWorkspace.id,
      })
      .from(change)
      .leftJoin(developmentWorkspace, eq(developmentWorkspace.changeId, change.id))
      .where(and(eq(change.ticketId, ticketID), isNull(change.cancelledAt)))
      .orderBy(desc(change.createdAt), desc(change.id))
      .limit(1),
  ]);
  return { latestReq, approvedReq, latestDesign, activeChange };
}

async function readTicketDetails(ctx: ExternalToolContext, ticketID: string) {
  const { database } = ctx.services;
  const db = drizzleTransaction(database.client);
  const [saved] = await db
    .select({
      id: ticket.id,
      projectId: ticket.projectId,
      epicId: ticket.epicId,
      title: ticket.title,
      description: ticket.description,
      state: ticket.state,
      version: ticket.version,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      trashedAt: ticket.trashedAt,
    })
    .from(ticket)
    .where(eq(ticket.id, ticketID));
  if (!saved) throw new CommandError("not-found", "Ticket not found");
  await database.client.begin((sql) => projectAuthorityIn(sql, ctx.actor.userID, saved.projectId));

  const { latestReq, approvedReq, latestDesign, activeChange } = await readTicketRevisions(
    db,
    ticketID,
  );

  return {
    ticket: {
      ticketID: saved.id,
      projectID: saved.projectId,
      epicID: saved.epicId,
      title: saved.title,
      description: saved.description,
      state: saved.state,
      version: saved.version,
      createdAt: iso(saved.createdAt),
      updatedAt: iso(saved.updatedAt),
      trashedAt: iso(saved.trashedAt),
    },
    latestRequirement: latestReq
      ? {
          revisionID: latestReq.id,
          ordinal: latestReq.ordinal,
          canonicalContent: latestReq.canonicalContent,
          contentDigest: latestReq.contentDigest,
          approved: Boolean(latestReq.approvalID),
          approvalID: latestReq.approvalID,
          approvedAt: iso(latestReq.approvedAt),
          createdAt: iso(latestReq.createdAt),
        }
      : null,
    approvedRequirement: approvedReq
      ? {
          revisionID: approvedReq.id,
          ordinal: approvedReq.ordinal,
          canonicalContent: approvedReq.canonicalContent,
          contentDigest: approvedReq.contentDigest,
          approvalID: approvedReq.approvalID,
          approvedAt: iso(approvedReq.approvedAt),
          technicalDesignRevisionID: approvedReq.technicalDesignRevisionID,
        }
      : null,
    latestTechnicalDesign: latestDesign
      ? {
          revisionID: latestDesign.id,
          ordinal: latestDesign.ordinal,
          requirementRevisionID: latestDesign.requirementRevisionID,
          sourceCommit: latestDesign.sourceCommit,
          canonicalContent: latestDesign.canonicalContent,
          contentDigest: latestDesign.contentDigest,
          citations: latestDesign.citations,
          authorKind: latestDesign.authorKind,
          createdAt: iso(latestDesign.createdAt),
        }
      : null,
    activeChange: activeChange ?? null,
  };
}

export function registerFactoryTicketTools(ctx: ExternalToolContext) {
  ctx.tool(
    "listTickets",
    "List Tickets in a Project with their state and any active Change/Workspace identity. Reads saved decisions; starts neither compute nor inference.",
    listTicketsInput,
    false,
    (input) => readTicketList(ctx, input),
  );

  ctx.tool(
    "getTicket",
    "Read a Ticket's saved details, latest and approved requirement revisions, latest technical design, and active Change/Workspace link. Starts neither compute nor inference.",
    z.strictObject({ ticketID: z.uuid() }),
    false,
    ({ ticketID }) => readTicketDetails(ctx, ticketID),
  );
}
