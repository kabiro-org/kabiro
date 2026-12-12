import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  agentTurn,
  auditEvent,
  change,
  conversationEntry,
  epic,
  requirementRevision,
  ticket,
  ticketConversation,
  ticketDependency,
  ticketRevision,
} from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { confirmEpicProposalInput, epicProposalInput } from "#domain/conversation";
import { canonicalRequirementContent } from "#domain/requirement";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

const baseInput = z
  .object({
    id: z.uuid(),
    version: z.number().int(),
    documentId: z.uuid().nullable(),
    revisionId: z.uuid().nullable(),
  })
  .loose();

type EpicDrizzle = ReturnType<typeof drizzleTransaction>;
type ConfirmInput = z.output<typeof confirmEpicProposalInput>;
type LockedTicket = {
  id: string;
  version: number;
  epicID: string | null;
  converted: string | null;
  state: string;
};

async function loadProposalEntry(
  sql: DatabaseTransaction,
  db: EpicDrizzle,
  projectID: string,
  entryID: string,
  userID: string,
) {
  const [entry] = await db
    .select({
      payload: conversationEntry.payload,
      ticketID: ticketConversation.ticketId,
      conversationID: ticketConversation.id,
      ordinal: conversationEntry.ordinal,
    })
    .from(conversationEntry)
    .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
    .where(
      and(
        eq(conversationEntry.id, entryID),
        eq(conversationEntry.kind, "requirement"),
        eq(ticketConversation.projectId, projectID),
        or(isNotNull(ticketConversation.ticketId), eq(ticketConversation.createdBy, userID)),
      ),
    );
  if (!entry) throw new CommandError("not-found", "Epic proposal not found");
  if (!epicProposalInput.safeParse(entry.payload["epicProposal"]).success)
    throw new CommandError("conflict", "This is not an Epic proposal");
  if (entry.payload["visibility"] === "developer")
    await projectDevelopmentAuthorityIn(sql, userID, projectID);
  const [[active], [newer]] = await Promise.all([
    db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.conversationId, entry.conversationID),
          inArray(agentTurn.state, ["pending", "dispatching", "running"]),
        ),
      )
      .limit(1),
    db
      .select({ id: conversationEntry.id })
      .from(conversationEntry)
      .where(
        and(
          eq(conversationEntry.conversationId, entry.conversationID),
          eq(conversationEntry.kind, "requirement"),
          gt(conversationEntry.ordinal, entry.ordinal),
        ),
      )
      .limit(1),
  ]);
  if (active)
    throw new CommandError("conflict", "Wait for the current clarification before confirming");
  if (newer) throw new CommandError("conflict", "Review the latest proposal before confirming");
  return entry;
}

async function validateOriginTicket(
  db: EpicDrizzle,
  originID: string,
  payload: Record<string, unknown>,
  origin: LockedTicket | undefined,
  reused: readonly string[],
) {
  const base = baseInput.safeParse(payload["base"]);
  const [[doc], [rev], [admitted], [rel]] = await Promise.all([
    db
      .select({ id: ticketRevision.id })
      .from(ticketRevision)
      .where(and(eq(ticketRevision.ticketId, originID), eq(ticketRevision.kind, "document")))
      .orderBy(desc(ticketRevision.ordinal))
      .limit(1),
    db
      .select({ id: requirementRevision.id })
      .from(requirementRevision)
      .where(eq(requirementRevision.ticketId, originID))
      .orderBy(desc(requirementRevision.ordinal))
      .limit(1),
    db.select({ id: change.id }).from(change).where(eq(change.ticketId, originID)).limit(1),
    db
      .select({ id: ticketDependency.ticketId })
      .from(ticketDependency)
      .where(
        or(eq(ticketDependency.ticketId, originID), eq(ticketDependency.prerequisiteId, originID)),
      )
      .limit(1),
  ]);
  if (
    !base.success ||
    base.data.id !== originID ||
    !origin ||
    origin.converted ||
    origin.state === "cancelled" ||
    origin.version !== base.data.version ||
    (doc?.id ?? null) !== base.data.documentId ||
    (rev?.id ?? null) !== base.data.revisionId
  )
    throw new CommandError(
      "conflict",
      "The originating Ticket changed. Clarify against its current text",
    );
  const convert = !admitted;
  if (convert && reused.includes(originID))
    throw new CommandError(
      "conflict",
      "The original intent becomes the Epic, not a duplicate aggregate Ticket",
    );
  if (!convert && !reused.includes(originID))
    throw new CommandError("conflict", "Keep the implemented original as an existing member");
  if (convert && (origin.epicID || rel))
    throw new CommandError(
      "conflict",
      "Remove the original intent's Epic and prerequisite links before converting it",
    );
  return convert;
}

async function persistMembersAndDependencies(
  db: EpicDrizzle,
  projectID: string,
  userID: string,
  epicID: string,
  digest: string,
  input: ConfirmInput,
  reused: readonly string[],
) {
  const identities = new Map(
    input.proposal.members.map((m) => [m.key, m.existingTicketId ?? crypto.randomUUID()]),
  );
  for (const member of input.proposal.members) {
    const id = identities.get(member.key) as string;
    if (member.existingTicketId) {
      await db
        .update(ticket)
        .set({
          epicId: epicID,
          version: query<number>`${ticket.version}+1`,
          updatedAt: query<Date>`now()`,
        })
        .where(eq(ticket.id, id));
    } else {
      await insertInitialTicketIn(db, {
        id,
        projectId: projectID,
        epicId: epicID,
        title: member.title,
        description: member.description,
        state: "ready",
        createdBy: userID,
        authoring: {
          requirement: {
            id: crypto.randomUUID(),
            canonicalContent: canonicalRequirementContent(member.requirement),
          },
          document: { id: crypto.randomUUID(), inputDigest: digest, authorKind: "ai" },
        },
      });
    }
  }
  const [admittedRows, edgeRows] = reused.length
    ? await Promise.all([
        db
          .select({ ticketId: change.ticketId })
          .from(change)
          .where(inArray(change.ticketId, reused)),
        db
          .select({
            ticketId: ticketDependency.ticketId,
            prerequisiteId: ticketDependency.prerequisiteId,
          })
          .from(ticketDependency)
          .where(
            and(
              eq(ticketDependency.projectId, projectID),
              inArray(ticketDependency.ticketId, reused),
            ),
          ),
      ])
    : [[], []];
  const admitted = new Set(admittedRows.map((r) => r.ticketId));
  const existingEdges = new Set(edgeRows.map((r) => `${r.ticketId}:${r.prerequisiteId}`));
  const newEdges: Array<typeof ticketDependency.$inferInsert> = [];
  for (const member of input.proposal.members) {
    const id = identities.get(member.key) as string;
    for (const key of member.dependsOn) {
      const prerequisiteId = identities.get(key) as string;
      if (existingEdges.has(`${id}:${prerequisiteId}`)) continue;
      if (admitted.has(id))
        throw new CommandError("conflict", "Do not change dependencies of admitted implementation");
      newEdges.push({ projectId: projectID, ticketId: id, prerequisiteId, createdBy: userID });
    }
  }
  if (newEdges.length) await db.insert(ticketDependency).values(newEdges);
  return [...identities.values()];
}

async function lockTickets(
  db: EpicDrizzle,
  projectID: string,
  input: ConfirmInput,
  originTicketID: string | null,
) {
  const reused = input.proposal.members.flatMap((m) =>
    m.existingTicketId ? [m.existingTicketId] : [],
  );
  const lockedIDs = [...new Set([...reused, ...(originTicketID ? [originTicketID] : [])])].sort();
  const rows = lockedIDs.length
    ? await db
        .select({
          id: ticket.id,
          version: ticket.version,
          epicID: ticket.epicId,
          converted: ticket.convertedToEpicId,
          state: ticket.state,
        })
        .from(ticket)
        .where(
          and(
            inArray(ticket.id, lockedIDs),
            eq(ticket.projectId, projectID),
            isNull(ticket.trashedAt),
          ),
        )
        .orderBy(asc(ticket.id))
        .for("update")
    : [];
  const existing = new Map(rows.map((row) => [row.id, row]));
  for (const member of input.proposal.members) {
    if (!member.existingTicketId) continue;
    const row = existing.get(member.existingTicketId);
    if (
      !row ||
      row.state === "cancelled" ||
      row.converted ||
      row.version !== member.expectedVersion
    )
      throw new CommandError("conflict", "A reused Ticket changed. Review its current version");
    if (row.epicID)
      throw new CommandError("conflict", "A reused Ticket already belongs to an Epic");
  }
  return { existing, reused };
}

export function createEpicConfirmation(database: ReturnType<typeof createDatabase>) {
  return async (projectID: string, entryID: string, userID: string, value: unknown) => {
    const input = confirmEpicProposalInput.parse(value);
    const digest = createHash("sha256").update(JSON.stringify(input.proposal)).digest("hex");
    return database.client.begin(async (sql) => {
      await projectAuthorityIn(sql, userID, projectID);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('ticket-dependencies:' || ${projectID}, 0))`;
      const db = drizzleTransaction(sql);
      const dedupeKey = `tickets.epic_confirmation:${entryID}`;
      const [replay] = await db
        .select({
          id: auditEvent.id,
          kind: auditEvent.kind,
          scopeId: auditEvent.scopeId,
          actorId: auditEvent.actorId,
          payload: auditEvent.payload,
        })
        .from(auditEvent)
        .where(or(eq(auditEvent.id, input.commandId), eq(auditEvent.dedupeKey, dedupeKey)));
      if (replay) {
        if (
          replay.id !== input.commandId ||
          replay.kind !== "tickets.epic_confirmation" ||
          replay.scopeId !== projectID ||
          replay.actorId !== userID ||
          replay.payload["inputDigest"] !== digest
        )
          throw new CommandError(
            "conflict",
            "This proposal was already confirmed with another decision",
          );
        return {
          epicId: replay.payload["epicId"] as string,
          ticketIds: replay.payload["members"] as string[],
        };
      }
      const entry = await loadProposalEntry(sql, db, projectID, entryID, userID);
      const { existing, reused } = await lockTickets(db, projectID, input, entry.ticketID);
      const convertOrigin = entry.ticketID
        ? await validateOriginTicket(
            db,
            entry.ticketID,
            entry.payload,
            existing.get(entry.ticketID),
            reused,
          )
        : false;
      const epicID = crypto.randomUUID();
      await db.insert(epic).values({
        id: epicID,
        projectId: projectID,
        title: input.proposal.epic.title,
        description: input.proposal.epic.description,
        createdBy: userID,
      });
      const members = await persistMembersAndDependencies(
        db,
        projectID,
        userID,
        epicID,
        digest,
        input,
        reused,
      );
      if (convertOrigin && entry.ticketID) {
        await db
          .update(ticket)
          .set({
            convertedToEpicId: epicID,
            version: query<number>`${ticket.version}+1`,
            updatedAt: query<Date>`now()`,
          })
          .where(eq(ticket.id, entry.ticketID));
      }
      await db.insert(auditEvent).values({
        id: input.commandId,
        kind: "tickets.epic_confirmation",
        scopeType: "project",
        scopeId: projectID,
        dedupeKey,
        actorId: userID,
        payload: {
          proposalEntryId: entryID,
          epicId: epicID,
          originTicketId: entry.ticketID,
          inputDigest: digest,
          members,
        },
      });
      await notifyInvalidation(db, [
        { projectId: projectID, scope: "planning" },
        ...reused.flatMap((ticketId) =>
          ticketInvalidationEvents({
            projectId: projectID,
            ticketId,
            planning: true,
            conversation: true,
          }),
        ),
        ...(convertOrigin && entry.ticketID
          ? ticketInvalidationEvents({
              projectId: projectID,
              ticketId: entry.ticketID,
              planning: true,
              conversation: true,
            })
          : []),
      ]);
      return { epicId: epicID, ticketIds: members };
    });
  };
}
