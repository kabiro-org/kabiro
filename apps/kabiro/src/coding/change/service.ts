import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { authUser, ticket, ticketRevision } from "#db/schema";
import type { implementationInput } from "#domain/change";
import { type SourceCitation, sourceCitationInput } from "#domain/conversation";
import type {
  saveTechnicalDesignInput,
  TechnicalDesignContent,
  TicketDocumentInput,
  TicketFollowUpInput,
} from "#domain/requirement";
import type { createAgentController } from "../../agents/agent/api";
import type { createProjectAgentController } from "../../agents/orchestrator/api";
import {
  saveTechnicalDesignIn,
  technicalPlanningOutstandingIn,
} from "../../planning/technical-design/api";
import { projectAccessIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { RequirementProposal, TechnicalDesignRevision, TicketDetail } from "./contracts";
import type { createChangeController } from "./controller";
import { isoOpt, latestTicketRevisionIn } from "./dependencies";
import type { createTicketDocumentController } from "./document";
import type { createTicketTrashController } from "./trash";

const revisionRow = <
  T extends {
    createdAt?: Date | null;
    approvedAt?: Date | null;
    author?: string | null;
    ordinal: number;
  },
>(
  r: T,
) => ({
  ...r,
  ordinal: Number(r.ordinal),
  createdAt: isoOpt(r.createdAt),
  approvedAt: isoOpt(r.approvedAt),
  author: r.author ?? undefined,
});

export function createTicketService(options: {
  database: ReturnType<typeof createDatabase>;
  documents: Pick<ReturnType<typeof createTicketDocumentController>, "save" | "followUp">;
  trash: Pick<ReturnType<typeof createTicketTrashController>, "trash" | "restore">;
  changes: Pick<ReturnType<typeof createChangeController>, "start">;
  agent: Pick<ReturnType<typeof createAgentController>, "admitStartIn">;
  planning?: Pick<ReturnType<typeof createProjectAgentController>, "recover">;
}) {
  const { database } = options;
  const requireTicketDevelopment = async (userID: string, ticketID: string) => {
    const [saved] = await database.db
      .select({ projectID: ticket.projectId })
      .from(ticket)
      .where(eq(ticket.id, ticketID));
    if (!saved) throw new CommandError("not-found", "Ticket not found");
    await projectDevelopmentAuthorityIn(database.db, userID, saved.projectID);
  };

  return {
    async detail(userID: string, ticketID: string): Promise<TicketDetail> {
      const db = database.db;
      const [savedTicket] = await db
        .select({
          id: ticket.id,
          projectId: ticket.projectId,
          epicId: ticket.epicId,
          sourceTicketId: ticket.sourceTicketId,
          convertedToEpicId: ticket.convertedToEpicId,
          title: ticket.title,
          description: ticket.description,
          state: ticket.state,
          version: ticket.version,
          trashedAt: ticket.trashedAt,
          approvedRequirementRevisionId: ticket.approvedRequirementRevisionId,
        })
        .from(ticket)
        .where(eq(ticket.id, ticketID));
      if (!savedTicket) throw new CommandError("not-found", "Ticket not found");

      const developer = (await projectAccessIn(db, userID, savedTicket.projectId)).develop;
      const reqRevIdExpr = sql<
        string | null
      >`CASE WHEN ${ticketRevision.kind} = 'requirement' THEN ${ticketRevision.id} ELSE ${ticketRevision.requirementRevisionId} END`;

      const [
        { documentRevisions, technicalPlanningPending },
        [origin],
        followUps,
        [proposal],
        technicalResult,
      ] = await Promise.all([
        db
          .select({
            id: ticketRevision.id,
            kind: ticketRevision.kind,
            ordinal: ticketRevision.ordinal,
            title: sql<string>`coalesce(${ticketRevision.meta}->>'title', '')`,
            description: sql<string>`coalesce(${ticketRevision.meta}->>'description', '')`,
            canonicalContent: ticketRevision.canonicalContent,
            contentDigest: ticketRevision.contentDigest,
            requirementRevisionId: reqRevIdExpr,
            createdAt: ticketRevision.createdAt,
            author: authUser.name,
            authorKind: ticketRevision.authorKind,
            proposalEntryId: ticketRevision.proposalEntryId,
            approvedAt: ticket.requirementApprovedAt,
          })
          .from(ticketRevision)
          .leftJoin(authUser, eq(authUser.id, ticketRevision.createdBy))
          .leftJoin(
            ticket,
            sql`${ticket.approvedRequirementRevisionId} = ${reqRevIdExpr}
              AND EXISTS (SELECT 1 FROM kabiro.ticket_revision rr WHERE rr.id = ${reqRevIdExpr}
                AND rr.kind = 'requirement' AND rr.canonical_content = ${ticketRevision.canonicalContent})`,
          )
          .where(
            and(
              eq(ticketRevision.ticketId, ticketID),
              inArray(ticketRevision.kind, ["requirement", "document"]),
              sql`(
                ${ticketRevision.id} IN (
                  SELECT id FROM kabiro.ticket_revision
                  WHERE ticket_id = ${ticketID} AND kind IN ('requirement', 'document')
                  ORDER BY ordinal DESC LIMIT 20
                )
                OR ${ticketRevision.id} = (
                  SELECT id FROM kabiro.ticket_revision
                  WHERE ticket_id = ${ticketID} AND kind = 'requirement'
                  ORDER BY ordinal DESC LIMIT 1
                )
                OR (${savedTicket.approvedRequirementRevisionId}::uuid IS NOT NULL AND ${ticketRevision.id} = ${savedTicket.approvedRequirementRevisionId}::uuid)
              )`,
            ),
          )
          .orderBy(desc(ticketRevision.ordinal))
          .then(async (rows) => ({
            documentRevisions: rows,
            technicalPlanningPending: await technicalPlanningOutstandingIn(
              db,
              ticketID,
              rows.find((r) => r.kind === "requirement")?.id ?? null,
            ),
          })),
        savedTicket.sourceTicketId
          ? db
              .select({ id: ticket.id, title: ticket.title })
              .from(ticket)
              .where(eq(ticket.id, savedTicket.sourceTicketId))
          : Promise.resolve([]),
        db
          .select({ id: ticket.id, title: ticket.title })
          .from(ticket)
          .where(eq(ticket.sourceTicketId, ticketID)),
        db.execute<{ id: string; payload: Record<string, unknown> }>(sql`
          SELECT e.id, e.payload FROM kabiro.conversation_entry e
          JOIN kabiro.ticket_conversation tc ON tc.id = e.conversation_id
          WHERE tc.ticket_id = ${ticketID} AND e.kind = 'requirement'
            AND NOT EXISTS (SELECT 1 FROM kabiro.ticket_revision tr WHERE tr.kind IN ('requirement','document') AND tr.proposal_entry_id = e.id)
            AND NOT EXISTS (SELECT 1 FROM kabiro.conversation_entry n WHERE n.conversation_id = e.conversation_id AND n.kind = 'requirement' AND n.ordinal > e.ordinal)
          ORDER BY e.ordinal DESC LIMIT 1`),
        developer
          ? db
              .select({
                id: ticketRevision.id,
                ordinal: ticketRevision.ordinal,
                requirementRevisionId: ticketRevision.requirementRevisionId,
                sourceCommit: sql<string>`${ticketRevision.meta}->>'sourceCommit'`,
                canonicalContent: ticketRevision.canonicalContent,
                citations: sql<unknown>`coalesce(${ticketRevision.meta}->'citations', '[]'::jsonb)`,
                authorKind: ticketRevision.authorKind,
                createdAt: ticketRevision.createdAt,
                approved: sql<boolean>`EXISTS (SELECT 1 FROM kabiro.ticket t WHERE t.id = ${ticketID} AND t.approved_technical_design_revision_id = ${ticketRevision.id})`,
              })
              .from(ticketRevision)
              .where(
                and(
                  eq(ticketRevision.ticketId, ticketID),
                  eq(ticketRevision.kind, "technical_design"),
                ),
              )
              .orderBy(desc(ticketRevision.ordinal))
              .limit(5)
              .then((rows) => ({
                present: rows.length > 0,
                designs: rows.map(
                  (d): TechnicalDesignRevision => ({
                    id: d.id,
                    ordinal: Number(d.ordinal),
                    requirementRevisionId: d.requirementRevisionId ?? "",
                    sourceCommit: d.sourceCommit,
                    content: JSON.parse(d.canonicalContent) as TechnicalDesignContent,
                    citations: Array.isArray(d.citations) ? (d.citations as SourceCitation[]) : [],
                    authorKind: d.authorKind,
                    createdAt: isoOpt(d.createdAt) ?? "",
                    approved: Boolean(d.approved),
                  }),
                ),
              }))
          : db
              .select({ id: ticketRevision.id })
              .from(ticketRevision)
              .where(
                and(
                  eq(ticketRevision.ticketId, ticketID),
                  eq(ticketRevision.kind, "technical_design"),
                ),
              )
              .limit(1)
              .then((rows) => ({ present: rows.length > 0, designs: [] })),
      ]);

      const visibleProposal = proposal?.payload["visibility"] !== "developer" || developer;
      const { sourceTicketId: _src, ...ticketFields } = savedTicket;
      return {
        ticket: {
          ...ticketFields,
          epicId: savedTicket.epicId ?? null,
          convertedToEpicId: savedTicket.convertedToEpicId ?? null,
          version: Number(savedTicket.version),
          trashedAt: isoOpt(savedTicket.trashedAt),
        },
        documentRevisions: documentRevisions.map((r) => ({
          ...revisionRow(r),
          kind: r.kind === "requirement" ? ("requirement" as const) : ("document" as const),
        })),
        proposal:
          visibleProposal && proposal?.payload["base"] && proposal.payload["requirement"]
            ? ({ ...proposal.payload, id: proposal.id } as unknown as RequirementProposal)
            : null,
        origin: origin ?? null,
        followUps,
        technicalDesignPresent: technicalResult.present,
        technicalPlanningPending,
        technicalDesigns: technicalResult.designs,
      };
    },
    async saveTechnicalDesign(
      userID: string,
      ticketID: string,
      input: z.output<typeof saveTechnicalDesignInput>,
    ) {
      await requireTicketDevelopment(userID, ticketID);
      const [[previous], latestRequirement, document] = await Promise.all([
        database.db
          .select({
            requirementRevisionId: ticketRevision.requirementRevisionId,
            sourceCommit: sql<string>`${ticketRevision.meta}->>'sourceCommit'`,
            citations: sql<unknown>`coalesce(${ticketRevision.meta}->'citations', '[]'::jsonb)`,
            planningTurnID: ticketRevision.planningTurnId,
          })
          .from(ticketRevision)
          .where(
            and(
              eq(ticketRevision.id, input.expectedRevisionId),
              eq(ticketRevision.ticketId, ticketID),
              eq(ticketRevision.kind, "technical_design"),
            ),
          ),
        latestTicketRevisionIn(database.db, ticketID, "requirement"),
        latestTicketRevisionIn(database.db, ticketID, "authoring"),
      ]);
      const requirementRevisionId = latestRequirement?.id ?? previous?.requirementRevisionId;
      if (!previous || !requirementRevisionId)
        throw new CommandError("conflict", "The technical design is unavailable.");
      await database.db.transaction((tx) =>
        saveTechnicalDesignIn(tx, {
          id: input.commandId,
          ticketID,
          userID,
          content: input.content,
          citations: z.array(sourceCitationInput).parse(previous.citations),
          base: {
            requirementRevisionId,
            sourceCommit: previous.sourceCommit,
            previousDesignId: input.expectedRevisionId,
            documentId: document?.id ?? null,
            ...(previous.planningTurnID ? { requestId: previous.planningTurnID } : {}),
          },
        }),
      );
      return { id: input.commandId };
    },
    async save(userID: string, ticketID: string, input: TicketDocumentInput) {
      const saved = await options.documents.save(ticketID, userID, input);
      if (input.proposalEntryId)
        void options.planning?.recover().catch(reportFailure("Planning recovery"));
      return saved;
    },
    followUp: (userID: string, ticketID: string, input: TicketFollowUpInput) =>
      options.documents.followUp(ticketID, userID, input),
    trash: (userID: string, ticketID: string) => options.trash.trash(ticketID, userID),
    restore: (userID: string, ticketID: string, expectedVersion: number) =>
      options.trash.restore(ticketID, userID, expectedVersion),
    async implement(userID: string, ticketID: string, input: z.output<typeof implementationInput>) {
      if (input.codingReasoning) await requireTicketDevelopment(userID, ticketID);
      const change = await options.changes.start(ticketID, userID, {
        commandID: input.commandId,
        revisionID: input.revisionId,
        ...(input.technicalDesignRevisionId
          ? { technicalDesignRevisionID: input.technicalDesignRevisionId }
          : {}),
        ...(input.codingReasoning ? { codingReasoning: input.codingReasoning } : {}),
        admitBuild: (tx, changeID) =>
          options.agent.admitStartIn(tx, changeID, userID, input.commandId, input.codingReasoning),
      });
      return { id: change?.id ?? input.commandId };
    },
  };
}
