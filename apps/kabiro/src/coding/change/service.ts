import { and, desc, eq, exists, gt, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { createDatabase, DatabaseTransaction } from "#db/client";
import {
  authUser,
  conversationEntry,
  ticket,
  ticketConversation,
  ticketRevision,
} from "#db/schema";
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
import { renderArchitectureDiagrams } from "../../planning/technical-design/diagrams";
import type { createAccessController } from "../../platform/access/api";
import { projectAccessIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { CommandError } from "../../shared/command-error";
import type { RequirementProposal, TechnicalDesignRevision, TicketDetail } from "./contracts";
import type { createChangeController } from "./controller";
import { latestTicketRevisionIn } from "./dependencies";
import type { createTicketDocumentController } from "./document";
import type { createTicketTrashController } from "./trash";

const isoOpt = (v: Date | string | null | undefined): string | undefined =>
  v == null ? undefined : v instanceof Date ? v.toISOString() : v;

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
  access: Pick<
    ReturnType<typeof createAccessController>,
    "requireTicket" | "requireDevelopment" | "canDevelop"
  >;
  documents: Pick<ReturnType<typeof createTicketDocumentController>, "save" | "followUp">;
  trash: Pick<ReturnType<typeof createTicketTrashController>, "trash" | "restore">;
  changes: Pick<ReturnType<typeof createChangeController>, "start">;
  agent: Pick<ReturnType<typeof createAgentController>, "admitStartIn">;
  planning?: Pick<ReturnType<typeof createProjectAgentController>, "recover">;
}) {
  const { database, access } = options;
  const requireTicketDevelopment = async (userID: string, ticketID: string) => {
    const [savedTicket] = await database.db
      .select({ projectID: ticket.projectId })
      .from(ticket)
      .where(eq(ticket.id, ticketID));
    if (!savedTicket) throw new CommandError("not-found", "Ticket not found");
    await access.requireDevelopment(userID, savedTicket.projectID);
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
          trashStopPending: ticket.trashStopPending,
          trashError: ticket.trashError,
        })
        .from(ticket)
        .where(eq(ticket.id, ticketID));
      if (!savedTicket) throw new CommandError("not-found", "Ticket not found");

      const developer = (await projectAccessIn(db, userID, savedTicket.projectId)).develop;
      const newer = alias(conversationEntry, "newer");
      const reqRev = alias(ticketRevision, "req_rev");

      const [
        { revisions, technicalPlanningPending },
        documentRevisions,
        [origin],
        followUps,
        [proposal],
        technicalResult,
      ] = await Promise.all([
        db
          .select({
            id: ticketRevision.id,
            ordinal: ticketRevision.ordinal,
            canonicalContent: ticketRevision.canonicalContent,
            contentDigest: ticketRevision.contentDigest,
            createdAt: ticketRevision.createdAt,
            approvedAt: ticket.requirementApprovedAt,
            author: authUser.name,
          })
          .from(ticketRevision)
          .leftJoin(authUser, eq(authUser.id, ticketRevision.createdBy))
          .leftJoin(ticket, eq(ticket.approvedRequirementRevisionId, ticketRevision.id))
          .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "requirement")))
          .orderBy(desc(ticketRevision.ordinal))
          .then(async (rows) => ({
            revisions: rows,
            technicalPlanningPending: await technicalPlanningOutstandingIn(
              database.client as unknown as DatabaseTransaction,
              ticketID,
              rows[0]?.id ?? null,
            ),
          })),
        db
          .select({
            id: ticketRevision.id,
            ordinal: ticketRevision.ordinal,
            title: sql<string>`coalesce(${ticketRevision.meta}->>'title', '')`,
            description: sql<string>`coalesce(${ticketRevision.meta}->>'description', '')`,
            canonicalContent: ticketRevision.canonicalContent,
            contentDigest: ticketRevision.contentDigest,
            requirementRevisionId: ticketRevision.requirementRevisionId,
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
            and(
              eq(ticket.approvedRequirementRevisionId, ticketRevision.requirementRevisionId),
              exists(
                db
                  .select({ id: reqRev.id })
                  .from(reqRev)
                  .where(
                    and(
                      eq(reqRev.id, ticketRevision.requirementRevisionId),
                      eq(reqRev.kind, "requirement"),
                      eq(reqRev.canonicalContent, ticketRevision.canonicalContent),
                    ),
                  ),
              ),
            ),
          )
          .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "document")))
          .orderBy(desc(ticketRevision.ordinal)),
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
        db
          .select({ id: conversationEntry.id, payload: conversationEntry.payload })
          .from(conversationEntry)
          .innerJoin(
            ticketConversation,
            eq(ticketConversation.id, conversationEntry.conversationId),
          )
          .where(
            and(
              eq(ticketConversation.ticketId, ticketID),
              eq(conversationEntry.kind, "requirement"),
              notExists(
                db
                  .select({ id: ticketRevision.id })
                  .from(ticketRevision)
                  .where(
                    and(
                      eq(ticketRevision.kind, "document"),
                      eq(ticketRevision.proposalEntryId, conversationEntry.id),
                    ),
                  ),
              ),
              notExists(
                db
                  .select({ id: newer.id })
                  .from(newer)
                  .where(
                    and(
                      eq(newer.conversationId, conversationEntry.conversationId),
                      eq(newer.kind, "requirement"),
                      gt(newer.ordinal, conversationEntry.ordinal),
                    ),
                  ),
              ),
            ),
          )
          .orderBy(desc(conversationEntry.ordinal))
          .limit(1),
        developer
          ? db
              .select({
                id: ticketRevision.id,
                ordinal: ticketRevision.ordinal,
                requirementRevisionId: ticketRevision.requirementRevisionId,
                sourceCommit: sql<string>`${ticketRevision.meta}->>'sourceCommit'`,
                canonicalContent: ticketRevision.canonicalContent,
                citations: sql<unknown>`coalesce(${ticketRevision.meta}->'citations', '[]'::jsonb)`,
                diagramRenders: sql<unknown>`coalesce(${ticketRevision.meta}->'diagramRenders', '[]'::jsonb)`,
                rendererVersion: sql<string>`coalesce(${ticketRevision.meta}->>'rendererVersion', '')`,
                authorKind: ticketRevision.authorKind,
                createdAt: ticketRevision.createdAt,
                approved: exists(
                  db
                    .select({ id: ticket.id })
                    .from(ticket)
                    .where(
                      and(
                        eq(ticket.id, ticketID),
                        eq(ticket.approvedTechnicalDesignRevisionId, ticketRevision.id),
                      ),
                    ),
                ),
              })
              .from(ticketRevision)
              .where(
                and(
                  eq(ticketRevision.ticketId, ticketID),
                  eq(ticketRevision.kind, "technical_design"),
                ),
              )
              .orderBy(desc(ticketRevision.ordinal))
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
                    diagramRenders: Array.isArray(d.diagramRenders)
                      ? (d.diagramRenders as Array<string | null>)
                      : [],
                    rendererVersion: d.rendererVersion,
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
      const mappedProposal =
        visibleProposal && proposal?.payload["base"] && proposal.payload["requirement"]
          ? ({ ...proposal.payload, id: proposal.id } as unknown as RequirementProposal)
          : null;
      return {
        ticket: {
          id: savedTicket.id,
          projectId: savedTicket.projectId,
          epicId: savedTicket.epicId ?? null,
          convertedToEpicId: savedTicket.convertedToEpicId ?? null,
          title: savedTicket.title,
          description: savedTicket.description,
          state: savedTicket.state,
          version: Number(savedTicket.version),
          trashedAt: isoOpt(savedTicket.trashedAt),
          trashStopPending: savedTicket.trashStopPending,
          trashError: savedTicket.trashError ?? undefined,
        },
        revisions: revisions.map(revisionRow),
        documentRevisions: documentRevisions.map(revisionRow),
        proposal: mappedProposal,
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
        latestTicketRevisionIn(database.db, ticketID, "document"),
      ]);
      const requirementRevisionId = latestRequirement?.id ?? previous?.requirementRevisionId;
      if (!previous || !requirementRevisionId)
        throw new CommandError("conflict", "The technical design is unavailable.");
      const renders = await renderArchitectureDiagrams(input.content);
      await database.client.begin((tx) =>
        saveTechnicalDesignIn(tx, {
          id: input.commandId,
          ticketID,
          userID,
          content: input.content,
          renders,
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
