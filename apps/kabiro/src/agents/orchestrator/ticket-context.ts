import { and, desc, eq, sql as expression, isNotNull, isNull, notInArray } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "#db/client";
import { knowledgePage, project as projectModel, ticket, verification } from "#db/schema";
import { activeRuns } from "../active-runs";
import { changeOutcomeScope } from "../agent/turn-observation";
import { shortTicketRef } from "../conversations/api";
import { ticketRelationshipsIn } from "./research-service";

const ticketContext = z
  .object({
    id: z.uuid(),
    version: z.number().int().positive(),
    title: z.string().max(200),
    description: z.string().max(10000),
    requirement: z.string().max(12000).nullable(),
    requirementApprovedAt: z.string().nullable(),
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
  const [row] = await db
    .select({
      id: ticket.id,
      version: expression<number>`${ticket.version}::integer`,
      title: expression<string>`left(${ticket.title},200)`,
      description: expression<string>`left(${ticket.description},10000)`,
      requirement: expression<string | null>`left(${ticket.currentContent},12000)`,
      requirementApprovedAt: ticket.requirementApprovedAt,
      implementationAdmitted: expression<boolean>`${ticket.branchName} IS NOT NULL`,
      truncated: expression<boolean>`length(${ticket.description})>10000 OR COALESCE(length(${ticket.currentContent})>12000,false)`,
    })
    .from(ticket)
    .where(and(eq(ticket.id, ticketID), eq(ticket.projectId, projectID)));
  if (!row) throw new Error("Selected Ticket context unavailable");
  return ticketContext.parse({
    ...row,
    requirementApprovedAt: row.requirementApprovedAt?.toISOString() ?? null,
  });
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
        .where(eq(knowledgePage.projectId, projectID))
        .orderBy(knowledgePage.sortOrder, knowledgePage.id)
        .limit(8),
    ]);
    return { project, relationships, ...(wikiPages.length && { wikiIndex: wikiPages }) };
  }

  const latestReview = db
    .select({ state: verification.reviewState })
    .from(verification)
    .where(and(eq(verification.ticketId, ticket.id), eq(verification.commitSha, ticket.headSha)))
    .orderBy(desc(verification.createdAt), desc(verification.id))
    .limit(1)
    .as("latest_review");
  const [activeTickets, openTickets] = await Promise.all([
    db
      .select({
        ticketId: ticket.id,
        title: ticket.title,
        codingAdmission: ticket.codingAdmission,
        deliveryApproval: ticket.deliveryApproval,
        codingStoppedAt: ticket.codingStoppedAt,
        deliveryError: ticket.deliveryError,
        reviewState: latestReview.state,
      })
      .from(ticket)
      .leftJoinLateral(latestReview, expression`true`)
      .where(
        and(
          eq(ticket.projectId, projectID),
          isNull(ticket.trashedAt),
          isNotNull(ticket.branchName),
          isNull(ticket.mergeSha),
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
          notInArray(ticket.state, ["done", "cancelled"]),
        ),
      )
      .orderBy(desc(ticket.updatedAt))
      .limit(14),
  ]);

  const enriched = activeTickets.map((row) => {
    const run = activeRuns.byTicket(row.ticketId);
    const outcome = activeRuns.lastOutcome(changeOutcomeScope(row.ticketId));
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
        .filter((r) => r.codingAdmission || r.deliveryApproval || r.turnState === "running")
        .slice(0, 8)
        .map((r) => ({
          ticketId: r.ticketId,
          ref: shortTicketRef(r.ticketId),
          title: r.title.slice(0, 120),
          changeId: r.ticketId,
          changeState: r.deliveryApproval
            ? "delivering"
            : r.codingAdmission?.kind === "review"
              ? "reviewing"
              : "building",
          turnState: r.turnState,
        })),
      needsYou: enriched
        .filter(
          (r) => r.reviewState === "passed" || Boolean(r.deliveryError) || r.turnState === "failed",
        )
        .slice(0, 8)
        .map((r) => ({
          ticketId: r.ticketId,
          ref: shortTicketRef(r.ticketId),
          title: r.title.slice(0, 120),
          gate: r.reviewState === "passed" ? ("ready-for-review" as const) : ("blocked" as const),
          summary: (r.deliveryError ?? r.turnSummary)?.slice(0, 160) ?? null,
        })),
      openTickets: openTickets.slice(0, 12).map((r) => ({
        id: r.id,
        ref: shortTicketRef(r.id),
        title: r.title.slice(0, 120),
        state: r.state,
      })),
    },
  };
}
