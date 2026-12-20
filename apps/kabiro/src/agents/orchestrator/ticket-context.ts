import { and, desc, eq, sql as expression, inArray, isNull, notInArray } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import {
  knowledgePage,
  project as projectModel,
  ticket,
  ticketRevision,
  verification,
} from "#db/schema";
import { activeRuns } from "../active-runs";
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
      implementationAdmitted: expression<boolean>`${ticket.branchName} IS NOT NULL OR ${ticket.deliveryState} IS NOT NULL`,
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

  const latestReview = db
    .select({ state: verification.reviewState })
    .from(verification)
    .where(eq(verification.ticketId, ticket.id))
    .orderBy(desc(verification.createdAt), desc(verification.id))
    .limit(1)
    .as("latest_review");
  const [activeTickets, openTickets] = await Promise.all([
    db
      .select({
        ticketId: ticket.id,
        title: ticket.title,
        deliveryState: ticket.deliveryState,
        deliveryError: ticket.deliveryError,
        reviewState: latestReview.state,
      })
      .from(ticket)
      .leftJoinLateral(latestReview, expression`true`)
      .where(
        and(
          eq(ticket.projectId, projectID),
          isNull(ticket.trashedAt),
          inArray(ticket.deliveryState, [
            "building",
            "verifying",
            "reviewing",
            "ready",
            "delivering",
            "failed",
          ]),
        ),
      )
      .orderBy(desc(ticket.updatedAt))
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

  const enriched = activeTickets.map((row) => {
    const run = activeRuns.byTicket(row.ticketId);
    const outcome = activeRuns.lastOutcome(row.ticketId);
    return {
      ...row,
      turnState: run ? ("running" as const) : (outcome?.state ?? null),
      turnSummary: outcome?.summary ?? null,
    };
  });

  return {
    project,
    relationships: [],
    projectPulse: {
      runningWorkers: enriched
        .filter(
          (row) =>
            row.deliveryState === "building" ||
            row.deliveryState === "verifying" ||
            row.deliveryState === "reviewing" ||
            row.deliveryState === "delivering" ||
            row.turnState === "running",
        )
        .slice(0, 8)
        .map((row) => ({
          ticketId: row.ticketId,
          ref: shortTicketRef(row.ticketId),
          title: row.title.slice(0, 120),
          changeId: row.ticketId,
          changeState: row.deliveryState,
          turnState: row.turnState,
        })),
      needsYou: enriched
        .filter(
          (row) =>
            row.reviewState === "passed" ||
            row.deliveryState === "ready" ||
            row.deliveryState === "failed" ||
            row.turnState === "failed",
        )
        .slice(0, 8)
        .map((row) => ({
          ticketId: row.ticketId,
          ref: shortTicketRef(row.ticketId),
          title: row.title.slice(0, 120),
          gate:
            row.reviewState === "passed" || row.deliveryState === "ready"
              ? ("ready-for-review" as const)
              : ("blocked" as const),
          summary: (row.deliveryError ?? row.turnSummary)?.slice(0, 160) ?? null,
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
