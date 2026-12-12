import { and, desc, eq, gt, inArray, isNull, notExists, sql as query } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  auditEvent,
  change,
  conversationEntry,
  requirementRevision,
  ticketConversation,
  ticketRevision,
  ticket as ticketTable,
} from "#db/schema";
import { appendTicketAuthoringIn, insertInitialTicketIn } from "#db/ticket-authoring";
import { requirementDigest } from "#domain/digests";
import {
  canonicalRequirementContent,
  requirementContentInput,
  requirementFormattingKey,
  type TicketDocumentInput,
  type TicketFollowUpInput,
} from "#domain/requirement";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

const proposedDocument = z.object({
  ticket: z.object({ title: z.string(), description: z.string() }),
  requirement: requirementContentInput,
  base: z.object({ id: z.uuid(), version: z.number() }),
});

type TransactionDB = ReturnType<typeof drizzleTransaction>;
type LockedTicket = {
  projectID: string;
  version: number;
  state: string;
  approvalID: string | null;
  approvedRevisionID: string | null;
};

function isUniqueViolation(cause: unknown, constraints: readonly string[]): boolean {
  let current = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const pg = current as Record<string, unknown>;
    if (
      pg["code"] === "23505" &&
      constraints.some((c) => pg["constraint_name"] === c || pg["constraint"] === c)
    )
      return true;
    current = pg["cause"];
  }
  return false;
}

async function verifyProposalEntryIn(
  sql: DatabaseTransaction,
  db: TransactionDB,
  ticketID: string,
  userID: string,
  ticket: LockedTicket,
  proposalEntryId: string,
  completeSuccess: boolean,
  hasContinuePlanning: boolean,
): Promise<{ fullPlanningSource?: string; planningContextID?: string }> {
  if (ticket.approvalID)
    throw new CommandError("conflict", "These requirements already have implementation scope");
  const newer = alias(conversationEntry, "newer");
  const [entry] = await db
    .select({ payload: conversationEntry.payload })
    .from(conversationEntry)
    .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
    .where(
      and(
        eq(conversationEntry.id, proposalEntryId),
        eq(ticketConversation.ticketId, ticketID),
        eq(conversationEntry.kind, "requirement"),
        eq(conversationEntry.actor, "project-agent"),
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
    );
  const payload = entry?.payload;
  if (payload?.["visibility"] === "developer") {
    const { projectDevelopmentAuthorityIn } = await import("../../platform/access/authority");
    await projectDevelopmentAuthorityIn(sql, userID, ticket.projectID);
  }
  const fullPlanning = payload?.["fullPlanning"] === true;
  const fullPlanningSource = fullPlanning
    ? z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .parse(payload["sourceCommit"])
    : undefined;
  const planningContextID = fullPlanning
    ? z.uuid().optional().parse(payload["contextId"])
    : undefined;
  if (fullPlanning && (!completeSuccess || !hasContinuePlanning))
    throw new CommandError(
      "conflict",
      "Complete the product specification before continuing Technical Planning.",
    );
  const proposal = proposedDocument.safeParse(payload);
  if (
    !proposal.success ||
    proposal.data.base.id !== ticketID ||
    proposal.data.base.version !== ticket.version
  )
    throw new CommandError(
      "conflict",
      "The Ticket changed. Elaborate the proposal against your current text.",
    );
  return {
    ...(fullPlanningSource ? { fullPlanningSource } : {}),
    ...(planningContextID ? { planningContextID } : {}),
  };
}

async function findFollowUpReplayIn(
  db: TransactionDB,
  ticketID: string,
  userID: string,
  input: TicketFollowUpInput,
) {
  const [existing] = await db
    .select({
      sourceID: ticketTable.sourceTicketId,
      documentID: query<string | null>`(${auditEvent.payload}->>'sourceDocumentId')::uuid`,
      revisionID: query<string>`(${auditEvent.payload}->>'sourceRevisionId')::uuid`,
      userID: ticketTable.createdBy,
    })
    .from(ticketTable)
    .innerJoin(
      auditEvent,
      and(
        eq(auditEvent.kind, "tickets.follow_up"),
        eq(auditEvent.scopeType, "ticket"),
        eq(auditEvent.scopeId, input.commandId),
        eq(auditEvent.dedupeKey, `tickets.follow_up:${input.commandId}`),
      ),
    )
    .where(eq(ticketTable.id, input.commandId));
  if (!existing) return null;
  if (
    existing.sourceID !== ticketID ||
    existing.documentID !== input.expectedDocumentId ||
    existing.revisionID !== input.requirementRevisionId ||
    existing.userID !== userID
  )
    throw new CommandError("conflict", "This follow-up command belongs to different work");
  return { ticketId: input.commandId };
}

async function findDocumentReplayIn(
  db: TransactionDB,
  ticketID: string,
  userID: string,
  input: TicketDocumentInput,
  inputDigest: string,
) {
  const [replay] = await db
    .select({
      id: ticketRevision.id,
      kind: ticketRevision.kind,
      inputDigest: query<string | null>`${ticketRevision.meta}->>'inputDigest'`,
      ticketID: ticketRevision.ticketId,
      userID: ticketRevision.createdBy,
      requirementRevisionId: ticketRevision.requirementRevisionId,
    })
    .from(ticketRevision)
    .where(eq(ticketRevision.id, input.commandId));
  if (!replay) return null;
  if (
    replay.kind !== "document" ||
    replay.inputDigest !== inputDigest ||
    replay.ticketID !== ticketID ||
    replay.userID !== userID
  )
    throw new CommandError("conflict", "This save command belongs to another document");
  return {
    id: replay.id,
    ticketVersion: input.expectedVersion + 1,
    requirementRevisionId: replay.requirementRevisionId ?? input.requirementRevisionId,
  };
}

async function writeDocumentSaveIn(
  db: TransactionDB,
  ticketID: string,
  userID: string,
  ticket: LockedTicket,
  input: TicketDocumentInput,
  canonical: string,
  inputDigest: string,
  completeSuccess: boolean,
) {
  const [[latest], [current]] = await Promise.all([
    db
      .select({
        id: requirementRevision.id,
        ordinal: requirementRevision.ordinal,
        canonical: requirementRevision.canonicalContent,
      })
      .from(requirementRevision)
      .where(eq(requirementRevision.ticketId, ticketID))
      .orderBy(desc(requirementRevision.ordinal))
      .limit(1),
    db
      .select({ id: ticketRevision.id, ordinal: ticketRevision.ordinal })
      .from(ticketRevision)
      .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "document")))
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1),
  ]);
  const expectedRevisionID = ticket.approvedRevisionID ?? latest?.id ?? null;
  if (
    (current?.id ?? null) !== input.expectedDocumentId ||
    expectedRevisionID !== input.requirementRevisionId
  )
    throw new CommandError("conflict", "The document changed elsewhere. Your draft is retained.");
  const changed =
    !latest || requirementFormattingKey(latest.canonical) !== requirementFormattingKey(canonical);
  const requirement =
    !ticket.approvalID && completeSuccess && changed
      ? { id: input.commandId, ordinal: (latest?.ordinal ?? 0) + 1 }
      : undefined;
  const revisionID = ticket.approvalID
    ? (ticket.approvedRevisionID ?? latest?.id ?? null)
    : completeSuccess
      ? (requirement?.id ?? latest?.id ?? null)
      : null;

  await appendTicketAuthoringIn(db, {
    ticketId: ticketID,
    createdBy: userID,
    title: input.title,
    description: input.description,
    canonicalContent: canonical,
    ...(requirement ? { requirement } : {}),
    document: {
      id: input.commandId,
      ordinal: Math.max(current?.ordinal ?? 0, latest?.ordinal ?? 0) + 1,
      requirementRevisionId: revisionID,
      inputDigest,
      authorKind: input.proposalEntryId ? "ai" : "human",
      ...(input.proposalEntryId ? { proposalEntryId: input.proposalEntryId } : {}),
    },
  });
  const [updatedTicket] = await db
    .update(ticketTable)
    .set({
      title: input.title,
      description: input.description,
      state: completeSuccess
        ? query`CASE WHEN ${inArray(ticketTable.state, ["inbox", "backlog"])}
            THEN 'ready'::text ELSE ${ticketTable.state} END`
        : ticketTable.state,
      version: query`${ticketTable.version} + 1`,
      updatedAt: query`now()`,
    })
    .where(eq(ticketTable.id, ticketID))
    .returning({ projectId: ticketTable.projectId });
  if (updatedTicket) {
    await notifyInvalidation(
      db,
      ticketInvalidationEvents({
        projectId: updatedTicket.projectId,
        ticketId: ticketID,
        planning: true,
        conversation: true,
      }),
    );
  }
  return revisionID;
}

export function createTicketDocumentController(
  database: ReturnType<typeof createDatabase>,
  continuePlanning?: (
    sql: DatabaseTransaction,
    input: {
      commandID: string;
      projectID: string;
      ticketID: string;
      userID: string;
      sourceCommit: string;
      contextID?: string;
    },
  ) => Promise<unknown>,
) {
  return {
    async followUp(ticketID: string, userID: string, input: TicketFollowUpInput) {
      return database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [ticket] = await db
          .select({
            projectID: ticketTable.projectId,
            title: ticketTable.title,
            description: ticketTable.description,
            epicID: ticketTable.epicId,
          })
          .from(ticketTable)
          .where(and(eq(ticketTable.id, ticketID), isNull(ticketTable.trashedAt)))
          .for("update");
        if (!ticket) throw new CommandError("not-found", "Ticket not found");
        await projectAuthorityIn(sql, userID, ticket.projectID);
        const replay = await findFollowUpReplayIn(db, ticketID, userID, input);
        if (replay) return replay;
        if (input.commandId === ticketID)
          throw new CommandError("conflict", "This follow-up command belongs to different work");

        const [[delivered], [document], [revision]] = await Promise.all([
          db
            .select({ id: change.id })
            .from(change)
            .innerJoin(
              ticketTable,
              and(
                eq(ticketTable.id, change.ticketId),
                eq(ticketTable.requirementApprovalId, change.requirementApprovalId),
              ),
            )
            .where(
              and(
                eq(change.ticketId, ticketID),
                eq(change.state, "delivered"),
                eq(ticketTable.approvedRequirementRevisionId, input.requirementRevisionId),
              ),
            ),
          db
            .select({ id: ticketRevision.id, canonical: ticketRevision.canonicalContent })
            .from(ticketRevision)
            .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "document")))
            .orderBy(desc(ticketRevision.ordinal))
            .limit(1),
          db
            .select({ canonical: requirementRevision.canonicalContent })
            .from(requirementRevision)
            .where(
              and(
                eq(requirementRevision.id, input.requirementRevisionId),
                eq(requirementRevision.ticketId, ticketID),
              ),
            ),
        ]);
        if (!delivered)
          throw new CommandError("conflict", "Follow-up work requires a delivered Ticket");
        if ((document?.id ?? null) !== input.expectedDocumentId)
          throw new CommandError(
            "conflict",
            "The document changed. Review it before creating follow-up work.",
          );
        const canonical = document?.canonical ?? revision?.canonical;
        if (!canonical) throw new CommandError("conflict", "Requirements are unavailable");

        await insertInitialTicketIn(db, {
          id: input.commandId,
          projectId: ticket.projectID,
          epicId: ticket.epicID,
          sourceTicketId: ticketID,
          title: `Follow-up: ${ticket.title}`.slice(0, 200),
          description: ticket.description,
          state: "ready",
          createdBy: userID,
          authoring: { requirement: { id: crypto.randomUUID(), canonicalContent: canonical } },
        });
        await db.insert(auditEvent).values({
          id: input.commandId,
          kind: "tickets.follow_up",
          scopeType: "ticket",
          scopeId: input.commandId,
          dedupeKey: `tickets.follow_up:${input.commandId}`,
          actorId: userID,
          payload: {
            ticketId: input.commandId,
            sourceTicketId: ticketID,
            sourceDocumentId: document?.id ?? null,
            sourceRevisionId: input.requirementRevisionId,
          },
        });
        return { ticketId: input.commandId };
      });
    },

    async save(ticketID: string, userID: string, input: TicketDocumentInput) {
      const complete = requirementContentInput.safeParse(input.requirement);
      const canonical = complete.success
        ? canonicalRequirementContent(complete.data)
        : JSON.stringify(input.requirement);
      const inputDigest = requirementDigest(JSON.stringify(input));
      try {
        return await database.client.begin(async (sql) => {
          const db = drizzleTransaction(sql);
          const [ticket] = await db
            .select({
              projectID: ticketTable.projectId,
              version: ticketTable.version,
              state: ticketTable.state,
              approvalID: ticketTable.requirementApprovalId,
              approvedRevisionID: ticketTable.approvedRequirementRevisionId,
            })
            .from(ticketTable)
            .where(
              and(
                eq(ticketTable.id, ticketID),
                isNull(ticketTable.trashedAt),
                isNull(ticketTable.convertedToEpicId),
              ),
            )
            .for("update");
          if (!ticket) throw new CommandError("not-found", "Ticket not found");
          await projectAuthorityIn(sql, userID, ticket.projectID);
          const replay = await findDocumentReplayIn(db, ticketID, userID, input, inputDigest);
          if (replay) return replay;
          if (ticket.version !== input.expectedVersion)
            throw new CommandError(
              "conflict",
              "The document changed elsewhere. Your draft is retained.",
            );
          if (ticket.state === "cancelled")
            throw new CommandError("conflict", "Restore the Ticket before editing");

          const planning = input.proposalEntryId
            ? await verifyProposalEntryIn(
                sql,
                db,
                ticketID,
                userID,
                ticket,
                input.proposalEntryId,
                complete.success,
                Boolean(continuePlanning),
              )
            : {};
          const revisionID = await writeDocumentSaveIn(
            db,
            ticketID,
            userID,
            ticket,
            input,
            canonical,
            inputDigest,
            complete.success,
          );
          if (planning.fullPlanningSource && revisionID) {
            await continuePlanning?.(sql, {
              commandID: input.commandId,
              projectID: ticket.projectID,
              ticketID,
              userID,
              sourceCommit: planning.fullPlanningSource,
              ...(planning.planningContextID ? { contextID: planning.planningContextID } : {}),
            });
          }
          return {
            id: input.commandId,
            ticketVersion: ticket.version + 1,
            requirementRevisionId: revisionID ?? input.requirementRevisionId,
          };
        });
      } catch (cause) {
        if (isUniqueViolation(cause, ["ticket_revision_pkey", "requirement_revision_pkey"])) {
          throw new CommandError("conflict", "This save command belongs to another document");
        }
        throw cause;
      }
    },
  };
}
