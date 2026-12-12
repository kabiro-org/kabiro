import { and, desc, eq, exists, gt, notExists, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import {
  auditEvent,
  authUser,
  conversationEntry,
  requirementRevision,
  ticket,
  ticketConversation,
  ticketRevision,
} from "#db/schema";
import type { implementationInput } from "#domain/change";
import { sourceCitationInput } from "#domain/conversation";
import type {
  saveTechnicalDesignInput,
  TicketDocumentInput,
  TicketFollowUpInput,
} from "#domain/requirement";
import type { createAgentController } from "../../agents/agent/api";
import type { createProjectAgentController } from "../../agents/orchestrator/api";
import {
  prepareTechnicalDesignRenders,
  saveTechnicalDesignIn,
  technicalPlanningOutstandingIn,
} from "../../planning/technical-design/api";
import { renderArchitectureDiagrams } from "../../planning/technical-design/diagrams";
import type { createAccessController } from "../../platform/access/api";
import { projectAccessIn } from "../../platform/access/authority";
import { reportFailure } from "../../platform/server/failure-log";
import { isBlobRef, readJsonBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";
import { ticketDetailSchema } from "./contracts";
import type { createChangeController } from "./controller";
import type { createTicketDocumentController } from "./document";
import type { createTicketTrashController } from "./trash";

async function readDiagramRenders(raw: unknown): Promise<(string | null)[]> {
  if (isBlobRef(raw)) return readJsonBlob<(string | null)[]>(raw);
  if (Array.isArray(raw) && raw.length === 1 && isBlobRef(raw[0])) {
    return readJsonBlob<(string | null)[]>(raw[0]);
  }
  return Array.isArray(raw) ? (raw as (string | null)[]) : [];
}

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
  // JSON used to serialize SQL Dates at the HTTP boundary. Keep the same
  // application DTO when the native transport can otherwise retain a Date.
  const revisionDTO = (row: Record<string, unknown>) => ({
    ...row,
    createdAt: row["createdAt"] instanceof Date ? row["createdAt"].toISOString() : row["createdAt"],
    approvedAt:
      row["approvedAt"] instanceof Date ? row["approvedAt"].toISOString() : row["approvedAt"],
  });
  return {
    async detail(userID: string, ticketID: string) {
      const db = database.db;
      const [savedTicket] = await db
        .select({
          id: ticket.id,
          projectId: ticket.projectId,
          epicId: ticket.epicId,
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

      const projectAccess = await database.client.begin((tx) =>
        projectAccessIn(tx, userID, savedTicket.projectId),
      );
      const developer = projectAccess.develop;
      const newer = alias(conversationEntry, "newer");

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
            id: requirementRevision.id,
            ticketId: requirementRevision.ticketId,
            ordinal: requirementRevision.ordinal,
            canonicalContent: requirementRevision.canonicalContent,
            contentDigest: requirementRevision.contentDigest,
            createdAt: requirementRevision.createdAt,
            approvalId: ticket.requirementApprovalId,
            approvedAt: ticket.requirementApprovedAt,
            monitoringIncidentId: ticket.approvedMonitoringIncidentId,
            author: authUser.name,
          })
          .from(requirementRevision)
          .leftJoin(authUser, eq(authUser.id, requirementRevision.createdBy))
          .leftJoin(ticket, eq(ticket.approvedRequirementRevisionId, requirementRevision.id))
          .where(eq(requirementRevision.ticketId, ticketID))
          .orderBy(desc(requirementRevision.ordinal))
          .then(async (rows) => ({
            revisions: rows,
            technicalPlanningPending: await database.client.begin((tx) =>
              technicalPlanningOutstandingIn(tx, ticketID, rows[0]?.id ?? null),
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
            approvalId: ticket.requirementApprovalId,
            monitoringIncidentId: ticket.approvedMonitoringIncidentId,
          })
          .from(ticketRevision)
          .leftJoin(authUser, eq(authUser.id, ticketRevision.createdBy))
          .leftJoin(
            ticket,
            and(
              eq(ticket.approvedRequirementRevisionId, ticketRevision.requirementRevisionId),
              exists(
                db
                  .select({ id: requirementRevision.id })
                  .from(requirementRevision)
                  .where(
                    and(
                      eq(requirementRevision.id, ticketRevision.requirementRevisionId),
                      eq(requirementRevision.canonicalContent, ticketRevision.canonicalContent),
                    ),
                  ),
              ),
            ),
          )
          .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "document")))
          .orderBy(desc(ticketRevision.ordinal)),
        db
          .select({ id: ticket.id, title: ticket.title })
          .from(auditEvent)
          .innerJoin(ticket, sql`${ticket.id} = (${auditEvent.payload}->>'sourceTicketId')::uuid`)
          .where(
            and(
              eq(auditEvent.kind, "tickets.follow_up"),
              eq(auditEvent.scopeType, "ticket"),
              eq(auditEvent.scopeId, ticketID),
            ),
          ),
        db
          .select({ id: ticket.id, title: ticket.title })
          .from(auditEvent)
          .innerJoin(ticket, sql`${ticket.id}::text = ${auditEvent.scopeId}`)
          .where(
            and(
              eq(auditEvent.kind, "tickets.follow_up"),
              eq(auditEvent.scopeType, "ticket"),
              sql`(${auditEvent.payload}->>'sourceTicketId') = ${ticketID}`,
            ),
          ),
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
              .then(async (rows) => ({
                present: rows.length > 0,
                designs: await Promise.all(
                  rows.map(async (design) => ({
                    ...revisionDTO(design),
                    diagramRenders: await readDiagramRenders(design.diagramRenders),
                    content: JSON.parse(String(design["canonicalContent"])),
                  })),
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
      return ticketDetailSchema.parse({
        ticket: {
          ...savedTicket,
          trashedAt:
            savedTicket.trashedAt instanceof Date
              ? savedTicket.trashedAt.toISOString()
              : savedTicket.trashedAt,
        },
        revisions: revisions.map(revisionDTO),
        documentRevisions: documentRevisions.map(revisionDTO),
        proposal:
          visibleProposal && proposal?.payload["base"] && proposal.payload["requirement"]
            ? { ...proposal.payload, id: proposal.id }
            : null,
        origin: origin ?? null,
        followUps,
        technicalDesignPresent: technicalResult.present,
        technicalPlanningPending,
        technicalDesigns: technicalResult.designs,
      });
    },
    async saveTechnicalDesign(
      userID: string,
      ticketID: string,
      input: z.output<typeof saveTechnicalDesignInput>,
    ) {
      await access.requireTicket(userID, ticketID);
      const [savedTicket] = await database.db
        .select({ projectID: ticket.projectId })
        .from(ticket)
        .where(eq(ticket.id, ticketID));
      if (!savedTicket) throw new CommandError("not-found", "Ticket not found.");
      await access.requireDevelopment(userID, savedTicket.projectID);
      const [previous] = await database.db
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
        );
      const [latestRequirement] = await database.db
        .select({ id: requirementRevision.id })
        .from(requirementRevision)
        .where(eq(requirementRevision.ticketId, ticketID))
        .orderBy(desc(requirementRevision.ordinal))
        .limit(1);
      const requirementRevisionId = latestRequirement?.id ?? previous?.requirementRevisionId;
      if (!previous || !requirementRevisionId)
        throw new CommandError("conflict", "The technical design is unavailable.");
      const [document] = await database.db
        .select({ id: ticketRevision.id })
        .from(ticketRevision)
        .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "document")))
        .orderBy(desc(ticketRevision.ordinal))
        .limit(1);
      const renders = await renderArchitectureDiagrams(input.content);
      const preparedRenders = await prepareTechnicalDesignRenders(renders);
      await database.client.begin((sql) =>
        saveTechnicalDesignIn(sql, {
          id: input.commandId,
          ticketID,
          userID,
          content: input.content,
          renders,
          preparedRenders,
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
      await access.requireTicket(userID, ticketID);
      const saved = await options.documents.save(ticketID, userID, input);
      if (input.proposalEntryId)
        void options.planning?.recover().catch(reportFailure("Planning recovery"));
      return saved;
    },
    async followUp(userID: string, ticketID: string, input: TicketFollowUpInput) {
      await access.requireTicket(userID, ticketID);
      return options.documents.followUp(ticketID, userID, input);
    },
    async trash(userID: string, ticketID: string) {
      await access.requireTicket(userID, ticketID);
      await options.trash.trash(ticketID, userID);
    },
    async restore(userID: string, ticketID: string, expectedVersion: number) {
      await access.requireTicket(userID, ticketID);
      await options.trash.restore(ticketID, userID, expectedVersion);
    },
    async implement(userID: string, ticketID: string, input: z.output<typeof implementationInput>) {
      await access.requireTicket(userID, ticketID);
      if (input.codingReasoning) {
        const [savedTicket] = await database.db
          .select({ projectID: ticket.projectId })
          .from(ticket)
          .where(eq(ticket.id, ticketID));
        if (!savedTicket) throw new CommandError("not-found", "Ticket not found");
        await access.requireDevelopment(userID, savedTicket.projectID);
      }
      const change = await options.changes.start(ticketID, userID, {
        commandID: input.commandId,
        revisionID: input.revisionId,
        ...(input.technicalDesignRevisionId
          ? { technicalDesignRevisionID: input.technicalDesignRevisionId }
          : {}),
        ...(input.codingReasoning ? { codingReasoning: input.codingReasoning } : {}),
        admitBuild: (sql, changeID) =>
          options.agent.admitStartIn(sql, changeID, userID, input.commandId, input.codingReasoning),
      });
      return { id: z.uuid().parse(change?.id ?? input.commandId) };
    },
  };
}
