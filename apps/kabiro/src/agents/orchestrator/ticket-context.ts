import { and, desc, eq, exists, sql as expression, inArray, isNull, notInArray } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import {
  agentTurn,
  candidateReview,
  change,
  knowledgePage,
  project as projectModel,
  ticket,
  ticketRevision,
} from "#db/schema";
import { shortTicketRef } from "../conversations/api";
import { ticketRelationshipsIn } from "./research-service";

const ticketContext = z
  .object({
    id: z.uuid(),
    version: z.number().int().positive(),
    documentId: z.uuid().nullable(),
    title: z.string().max(200),
    description: z.string().max(10000),
    revisionId: z.uuid().nullable(),
    requirement: z.string().max(12000).nullable(),
    truncated: z.boolean(),
    implementationAdmitted: z.boolean(),
  })
  .strict();

export async function admittedTicketContext(
  db: DbExecutor,
  projectID: string,
  ticketID: string | null,
) {
  if (!ticketID) return undefined;
  const latestOf = (kinds: Array<"requirement" | "document">, name: string) =>
    db
      .select({ id: ticketRevision.id, content: ticketRevision.canonicalContent })
      .from(ticketRevision)
      .where(and(eq(ticketRevision.ticketId, ticket.id), inArray(ticketRevision.kind, kinds)))
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1)
      .as(name);
  const [document, revision] = [
    latestOf(["requirement", "document"], "document"),
    latestOf(["requirement"], "revision"),
  ];
  const content = expression`COALESCE(${document.content},${revision.content})`;
  const [row] = await db
    .select({
      id: ticket.id,
      version: expression<number>`${ticket.version}::integer`,
      documentId: document.id,
      title: expression<string>`left(${ticket.title},200)`,
      description: expression<string>`left(${ticket.description},10000)`,
      revisionId: revision.id,
      requirement: expression<string | null>`left(${content},12000)`,
      implementationAdmitted: exists(
        db.select({ id: change.id }).from(change).where(eq(change.ticketId, ticket.id)),
      ),
      truncated: expression<boolean>`length(${ticket.description})>10000 OR COALESCE(length(${content})>12000,false)`,
    })
    .from(ticket)
    .leftJoinLateral(document, expression`true`)
    .leftJoinLateral(revision, expression`true`)
    .where(and(eq(ticket.id, ticketID), eq(ticket.projectId, projectID)));
  if (!row) throw new Error("Selected Ticket context unavailable");
  return ticketContext.parse(row);
}

export async function admittedProjectContext(
  db: DbExecutor,
  projectID: string,
  ticketID: string | null,
) {
  const [project] = await db
    .select({
      id: projectModel.id,
      name: projectModel.name,
      defaultBranch: projectModel.defaultBranch,
      actorTemplatePath: projectModel.actorTemplatePath,
    })
    .from(projectModel)
    .where(eq(projectModel.id, projectID));
  if (ticketID) {
    const [relationships, wikiPages] = await Promise.all([
      ticketRelationshipsIn(db, projectID, ticketID, false),
      db
        .select({
          id: knowledgePage.id,
          title: expression<string>`left(${knowledgePage.title}, 100)`,
          version: expression<number>`${knowledgePage.version}::integer`,
          excerpt: expression<string>`left(regexp_replace(${knowledgePage.currentBody}, E'\\s+', ' ', 'g'), 180)`,
        })
        .from(knowledgePage)
        .where(and(eq(knowledgePage.projectId, projectID), eq(knowledgePage.state, "active")))
        .orderBy(knowledgePage.sortOrder, knowledgePage.id)
        .limit(8),
    ]);
    return { project, relationships, ...(wikiPages.length ? { wikiIndex: wikiPages } : {}) };
  }

  const latestTurn = db
    .select({ state: agentTurn.state, outcomeSummary: agentTurn.outcomeSummary })
    .from(agentTurn)
    .where(eq(agentTurn.changeId, change.id))
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(1)
    .as("latest_turn");
  const latestReview = db
    .select({ state: candidateReview.state })
    .from(candidateReview)
    .where(eq(candidateReview.changeId, change.id))
    .orderBy(desc(candidateReview.createdAt), desc(candidateReview.id))
    .limit(1)
    .as("latest_review");
  const [activeChanges, openTickets] = await Promise.all([
    db
      .select({
        changeId: change.id,
        ticketId: change.ticketId,
        title: ticket.title,
        changeState: change.state,
        failure: change.failure,
        turnState: latestTurn.state,
        turnSummary: latestTurn.outcomeSummary,
        reviewState: latestReview.state,
      })
      .from(change)
      .innerJoin(ticket, eq(ticket.id, change.ticketId))
      .leftJoinLateral(latestTurn, expression`true`)
      .leftJoinLateral(latestReview, expression`true`)
      .where(
        and(
          eq(change.projectId, projectID),
          isNull(ticket.trashedAt),
          inArray(change.state, ["starting", "active", "delivering", "failed"]),
        ),
      )
      .orderBy(desc(change.createdAt))
      .limit(12),
    db
      .select({ id: ticket.id, title: ticket.title, state: ticket.state })
      .from(ticket)
      .where(
        and(
          eq(ticket.projectId, projectID),
          isNull(ticket.trashedAt),
          isNull(ticket.convertedToEpicId),
          notInArray(ticket.state, ["done", "cancelled"]),
        ),
      )
      .orderBy(desc(ticket.updatedAt))
      .limit(14),
  ]);

  return {
    project,
    relationships: [],
    projectPulse: {
      runningWorkers: activeChanges
        .filter(
          (row) =>
            ["starting", "delivering"].includes(row.changeState) ||
            (row.changeState === "active" &&
              ["pending", "dispatching", "running"].includes(row.turnState ?? "")),
        )
        .slice(0, 8)
        .map((row) => ({
          ticketId: row.ticketId,
          ref: shortTicketRef(row.ticketId),
          title: row.title.slice(0, 120),
          changeId: row.changeId,
          changeState: row.changeState,
          turnState: row.turnState ?? null,
        })),
      needsYou: activeChanges
        .filter(
          (row) =>
            row.reviewState === "passed" ||
            row.changeState === "failed" ||
            row.turnState === "failed",
        )
        .slice(0, 8)
        .map((row) => ({
          ticketId: row.ticketId,
          ref: shortTicketRef(row.ticketId),
          title: row.title.slice(0, 120),
          gate: row.reviewState === "passed" ? ("ready-for-review" as const) : ("blocked" as const),
          summary: (row.failure ?? row.turnSummary)?.slice(0, 160) ?? null,
        })),
      openTickets: openTickets.slice(0, 12).map((row) => ({
        id: row.id,
        ref: shortTicketRef(row.id),
        title: row.title.slice(0, 120),
        state: row.state,
      })),
    },
  };
}
