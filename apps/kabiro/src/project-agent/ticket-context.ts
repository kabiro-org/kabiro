import {
  and,
  desc,
  eq,
  exists,
  sql as expression,
  inArray,
  isNull,
  notInArray,
  or,
} from "drizzle-orm";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  candidateReview,
  change,
  epic,
  project as projectModel,
  requirementRevision,
  ticket,
  ticketDependency,
  ticketDocumentRevision,
} from "#db/schema";

function shortTicketRef(ticketID: string): string {
  const clean = ticketID
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 6)
    .toUpperCase();
  return clean ? `TCK-${clean}` : "TCK";
}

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
  sql: DatabaseTransaction,
  projectID: string,
  ticketID: string | null,
) {
  if (!ticketID) return undefined;
  const db = drizzleTransaction(sql);
  const document = db
    .select({
      id: ticketDocumentRevision.id,
      content: ticketDocumentRevision.canonicalContent,
    })
    .from(ticketDocumentRevision)
    .where(eq(ticketDocumentRevision.ticketId, ticket.id))
    .orderBy(desc(ticketDocumentRevision.ordinal))
    .limit(1)
    .as("document");
  const revision = db
    .select({
      id: requirementRevision.id,
      content: requirementRevision.canonicalContent,
    })
    .from(requirementRevision)
    .where(eq(requirementRevision.ticketId, ticket.id))
    .orderBy(desc(requirementRevision.ordinal))
    .limit(1)
    .as("revision");
  const content = expression`COALESCE(${document.content},${revision.content})`;
  const rows = await db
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
  if (!rows[0]) throw new Error("Selected Ticket context unavailable");
  return ticketContext.parse(rows[0]);
}

export async function admittedProjectContext(
  sql: DatabaseTransaction,
  projectID: string,
  ticketID: string | null,
) {
  const db = drizzleTransaction(sql);
  const [project] = await db
    .select({
      id: projectModel.id,
      name: projectModel.name,
      defaultBranch: projectModel.defaultBranch,
      actorTemplatePath: projectModel.actorTemplatePath,
    })
    .from(projectModel)
    .where(eq(projectModel.id, projectID));
  const relationships = ticketID
    ? await db
        .select({
          source: expression<string>`'epic'::text`,
          id: epic.id,
          title: epic.title,
          version: expression<number>`${epic.version}::integer`,
          relationship: expression<string>`'parent-epic'::text`,
        })
        .from(epic)
        .innerJoin(ticket, eq(ticket.epicId, epic.id))
        .where(and(eq(ticket.id, ticketID), eq(ticket.projectId, projectID)))
        .unionAll(
          db
            .select({
              source: expression<string>`'ticket'::text`,
              id: ticket.id,
              title: ticket.title,
              version: expression<number>`${ticket.version}::integer`,
              relationship: expression<string>`CASE WHEN ${ticketDependency.ticketId}=${ticketID} THEN 'prerequisite' ELSE 'dependent' END`,
            })
            .from(ticketDependency)
            .innerJoin(
              ticket,
              eq(
                ticket.id,
                expression<string>`CASE WHEN ${ticketDependency.ticketId}=${ticketID} THEN ${ticketDependency.prerequisiteId} ELSE ${ticketDependency.ticketId} END`,
              ),
            )
            .where(
              and(
                eq(ticketDependency.projectId, projectID),
                or(
                  eq(ticketDependency.ticketId, ticketID),
                  eq(ticketDependency.prerequisiteId, ticketID),
                ),
                isNull(ticket.trashedAt),
              ),
            ),
        )
        .limit(40)
    : [];
  if (ticketID) return { project, relationships };

  // Inline & Spill project pulse for the main Orchestrator (ticketId === null).
  // Carries compact IDs and current states as Chain-of-Recall anchors; exact
  // code, logs and full specs are loaded on demand via readProject/readWorkerStatus.
  const latestTurn = db
    .select({
      state: agentTurn.state,
      outcomeSummary: agentTurn.outcomeSummary,
    })
    .from(agentTurn)
    .where(eq(agentTurn.changeId, change.id))
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(1)
    .as("latest_turn");

  const latestReview = db
    .select({
      state: candidateReview.state,
    })
    .from(candidateReview)
    .where(eq(candidateReview.changeId, change.id))
    .orderBy(desc(candidateReview.createdAt), desc(candidateReview.id))
    .limit(1)
    .as("latest_review");

  const activeChanges = await db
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
        inArray(change.state, ["branch-pending", "starting", "active", "delivering", "failed"]),
      ),
    )
    .orderBy(desc(change.createdAt))
    .limit(12);

  const openTickets = await db
    .select({
      id: ticket.id,
      title: ticket.title,
      state: ticket.state,
    })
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
    .limit(14);

  const runningWorkers = activeChanges
    .filter(
      (row) =>
        row.changeState === "branch-pending" ||
        row.changeState === "starting" ||
        row.changeState === "delivering" ||
        (row.changeState === "active" &&
          (row.turnState === "pending" ||
            row.turnState === "dispatching" ||
            row.turnState === "running")),
    )
    .slice(0, 8)
    .map((row) => ({
      ticketId: row.ticketId,
      ref: shortTicketRef(row.ticketId),
      title: row.title.slice(0, 120),
      changeId: row.changeId,
      changeState: row.changeState,
      turnState: row.turnState ?? null,
    }));

  const needsYou = activeChanges
    .filter(
      (row) =>
        row.reviewState === "passed" ||
        row.changeState === "failed" ||
        row.turnState === "failed" ||
        row.turnState === "uncertain",
    )
    .slice(0, 8)
    .map((row) => ({
      ticketId: row.ticketId,
      ref: shortTicketRef(row.ticketId),
      title: row.title.slice(0, 120),
      gate: row.reviewState === "passed" ? ("ready-for-review" as const) : ("blocked" as const),
      summary: (row.failure ?? row.turnSummary)?.slice(0, 160) ?? null,
    }));

  const pulseTickets = openTickets.slice(0, 12).map((row) => ({
    id: row.id,
    ref: shortTicketRef(row.id),
    title: row.title.slice(0, 120),
    state: row.state,
  }));

  return {
    project,
    relationships,
    projectPulse: {
      runningWorkers,
      needsYou,
      openTickets: pulseTickets,
    },
  };
}
