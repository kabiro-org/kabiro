import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import { confirmEpicProposalInput, epicProposalInput } from "#domain/conversation/epic-proposal";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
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
  ticketDocumentRevision,
} from "#db/schema";
import { canonicalRequirementContent } from "#domain/requirement/requirement";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { projectAuthorityIn } from "../access/authority";
import { CommandError } from "../command-error";
import { lockConversation } from "../conversations/api";

export function proposalIdentity(entryID: string, key: string) {
  const hex = createHash("sha256").update(`epic-proposal:${entryID}:${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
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
type LockedTicketRow = {
  id: string;
  version: number;
  epicID: string | null;
  converted: string | null;
  state: string;
  title: string;
};

async function checkEpicConfirmationReplay(params: {
  db: EpicDrizzle;
  commandId: string;
  dedupeKey: string;
  projectID: string;
  entryID: string;
  digest: string;
  userID: string;
}): Promise<{ epicId: string; ticketIds: string[] } | null> {
  const { db, commandId, dedupeKey, projectID, entryID, digest, userID } = params;
  const [replay] = await db
    .select({
      id: auditEvent.id,
      kind: auditEvent.kind,
      scopeType: auditEvent.scopeType,
      scopeId: auditEvent.scopeId,
      userID: auditEvent.actorId,
      payload: auditEvent.payload,
    })
    .from(auditEvent)
    .where(or(eq(auditEvent.id, commandId), eq(auditEvent.dedupeKey, dedupeKey)));
  if (!replay) return null;
  const payload = replay.payload;
  if (
    replay.id !== commandId ||
    replay.kind !== "tickets.epic_confirmation" ||
    replay.scopeType !== "project" ||
    replay.scopeId !== projectID ||
    payload["proposalEntryId"] !== entryID ||
    payload["inputDigest"] !== digest ||
    replay.userID !== userID
  ) {
    throw new CommandError("conflict", "This proposal was already confirmed with another decision");
  }
  return {
    epicId: payload["epicId"] as string,
    ticketIds: payload["members"] as string[],
  };
}

async function loadAndValidateProposalEntry(params: {
  sql: DatabaseTransaction;
  db: EpicDrizzle;
  projectID: string;
  entryID: string;
  userID: string;
}) {
  const { sql, db, projectID, entryID, userID } = params;
  const [entry] = await db
    .select({
      payload: conversationEntry.payload,
      ticketID: ticketConversation.ticketId,
      conversationID: ticketConversation.id,
      createdBy: ticketConversation.createdBy,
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
  const boundary = entry.ticketID
    ? `agent-turn:${projectID}:ticket:${entry.ticketID}`
    : `agent-turn:${projectID}:draft:${entry.createdBy}`;
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${boundary}, 0))`;
  await lockConversation(sql, entry.conversationID);
  const [active] = await db
    .select({ id: agentTurn.id })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.conversationId, entry.conversationID),
        inArray(agentTurn.state, ["pending", "dispatching", "running"]),
      ),
    )
    .limit(1);
  if (active)
    throw new CommandError("conflict", "Wait for the current clarification before confirming");
  const original = epicProposalInput.safeParse(entry.payload["epicProposal"]);
  if (!original.success) throw new CommandError("conflict", "This is not an Epic proposal");
  if (entry.payload["visibility"] === "developer") {
    const { projectDevelopmentAuthorityIn } = await import("../access/authority");
    await projectDevelopmentAuthorityIn(sql, userID, projectID);
  }
  const [newer] = await db
    .select({ id: conversationEntry.id })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, entry.conversationID),
        eq(conversationEntry.kind, "requirement"),
        gt(conversationEntry.ordinal, entry.ordinal),
      ),
    )
    .limit(1);
  if (newer) throw new CommandError("conflict", "Review the latest proposal before confirming");
  return entry;
}

async function lockAndValidateReusedTickets(params: {
  sql: DatabaseTransaction;
  db: EpicDrizzle;
  projectID: string;
  input: ConfirmInput;
  originTicketID: string | null;
}): Promise<{ existing: Map<string, LockedTicketRow>; reused: string[] }> {
  const { sql, db, projectID, input, originTicketID } = params;
  const reused = input.proposal.members.flatMap((member) =>
    member.existingTicketId ? [member.existingTicketId] : [],
  );
  const ticketIDs = [...new Set([...reused, ...(originTicketID ? [originTicketID] : [])])].sort();
  for (const id of ticketIDs)
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`ticket:${id}`}, 0))`;
  const tickets = await db
    .select({
      id: ticket.id,
      version: ticket.version,
      epicID: ticket.epicId,
      converted: ticket.convertedToEpicId,
      state: ticket.state,
      title: ticket.title,
    })
    .from(ticket)
    .where(
      and(inArray(ticket.id, ticketIDs), eq(ticket.projectId, projectID), isNull(ticket.trashedAt)),
    )
    .orderBy(asc(ticket.id))
    .for("update");
  const existing = new Map(tickets.map((row) => [row.id, row]));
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

async function resolveOriginTicketConversion(params: {
  db: EpicDrizzle;
  originTicketID: string | null;
  entryPayload: Record<string, unknown>;
  existing: ReadonlyMap<string, LockedTicketRow>;
  reused: readonly string[];
}): Promise<boolean> {
  const { db, originTicketID, entryPayload, existing, reused } = params;
  if (!originTicketID) return false;
  const base = baseInput.safeParse(entryPayload["base"]);
  const origin = existing.get(originTicketID);
  const [document] = await db
    .select({ id: ticketDocumentRevision.id })
    .from(ticketDocumentRevision)
    .where(eq(ticketDocumentRevision.ticketId, originTicketID))
    .orderBy(desc(ticketDocumentRevision.ordinal))
    .limit(1);
  const [revision] = await db
    .select({ id: requirementRevision.id })
    .from(requirementRevision)
    .where(eq(requirementRevision.ticketId, originTicketID))
    .orderBy(desc(requirementRevision.ordinal))
    .limit(1);
  if (
    !base.success ||
    base.data.id !== originTicketID ||
    !origin ||
    origin.converted ||
    origin.state === "cancelled" ||
    origin.version !== base.data.version ||
    (document?.id ?? null) !== base.data.documentId ||
    (revision?.id ?? null) !== base.data.revisionId
  )
    throw new CommandError(
      "conflict",
      "The originating Ticket changed. Clarify against its current text",
    );
  const [admitted] = await db
    .select({ id: change.id })
    .from(change)
    .where(eq(change.ticketId, originTicketID));
  const convertOrigin = !admitted;
  if (convertOrigin && reused.includes(originTicketID))
    throw new CommandError(
      "conflict",
      "The original intent becomes the Epic, not a duplicate aggregate Ticket",
    );
  if (!convertOrigin && !reused.includes(originTicketID))
    throw new CommandError("conflict", "Keep the implemented original as an existing member");
  const [relationships] = await db
    .select({ ticketID: ticketDependency.ticketId })
    .from(ticketDependency)
    .where(
      or(
        eq(ticketDependency.ticketId, originTicketID),
        eq(ticketDependency.prerequisiteId, originTicketID),
      ),
    )
    .limit(1);
  if (convertOrigin && (origin.epicID || relationships))
    throw new CommandError(
      "conflict",
      "Remove the original intent's Epic and prerequisite links before converting it",
    );
  return convertOrigin;
}

async function persistEpicMembersAndDependencies(params: {
  db: EpicDrizzle;
  projectID: string;
  entryID: string;
  epicID: string;
  userID: string;
  digest: string;
  input: ConfirmInput;
}): Promise<string[]> {
  const { db, projectID, entryID, epicID, userID, digest, input } = params;
  const identities = new Map(
    input.proposal.members.map((member) => [
      member.key,
      member.existingTicketId ?? proposalIdentity(entryID, member.key),
    ]),
  );
  const memberIdentity = (key: string) => {
    const id = identities.get(key);
    if (!id) throw new Error("Proposal member identity is unavailable");
    return id;
  };
  for (const member of input.proposal.members) {
    const id = memberIdentity(member.key);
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
            id: proposalIdentity(entryID, `${member.key}:revision`),
            canonicalContent: canonicalRequirementContent(member.requirement),
          },
          document: {
            id: proposalIdentity(entryID, `${member.key}:document`),
            inputDigest: digest,
            authorKind: "ai",
          },
        },
      });
    }
  }
  for (const member of input.proposal.members) {
    const id = memberIdentity(member.key);
    const [admitted] = await db
      .select({ id: change.id })
      .from(change)
      .where(eq(change.ticketId, id));
    for (const key of member.dependsOn) {
      const prerequisite = memberIdentity(key);
      const [edge] = await db
        .select({ ticketID: ticketDependency.ticketId })
        .from(ticketDependency)
        .where(
          and(
            eq(ticketDependency.projectId, projectID),
            eq(ticketDependency.ticketId, id),
            eq(ticketDependency.prerequisiteId, prerequisite),
          ),
        );
      if (edge) continue;
      if (admitted)
        throw new CommandError("conflict", "Do not change dependencies of admitted implementation");
      await db.insert(ticketDependency).values({
        projectId: projectID,
        ticketId: id,
        prerequisiteId: prerequisite,
        createdBy: userID,
      });
    }
  }
  return [...identities.values()];
}

export function createEpicConfirmation(database: ReturnType<typeof createDatabase>) {
  return async (projectID: string, entryID: string, userID: string, value: unknown) => {
    const input = confirmEpicProposalInput.parse(value);
    const digest = createHash("sha256").update(JSON.stringify(input.proposal)).digest("hex");
    return database.client.begin(async (sql) => {
      await projectAuthorityIn(sql, userID, projectID);
      // Same order as dependency admission and Ticket decisions. Serialize before row locks.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended('ticket-dependencies:' || ${projectID},0))`;
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`epic-confirmation:${entryID}`}, 0))`;
      const db = drizzleTransaction(sql);
      const dedupeKey = `tickets.epic_confirmation:${entryID}`;
      const replayed = await checkEpicConfirmationReplay({
        db,
        commandId: input.commandId,
        dedupeKey,
        projectID,
        entryID,
        digest,
        userID,
      });
      if (replayed) return replayed;
      const entry = await loadAndValidateProposalEntry({ sql, db, projectID, entryID, userID });
      const { existing, reused } = await lockAndValidateReusedTickets({
        sql,
        db,
        projectID,
        input,
        originTicketID: entry.ticketID,
      });
      const convertOrigin = await resolveOriginTicketConversion({
        db,
        originTicketID: entry.ticketID,
        entryPayload: entry.payload,
        existing,
        reused,
      });
      const epicID = proposalIdentity(entryID, "epic");
      await db.insert(epic).values({
        id: epicID,
        projectId: projectID,
        title: input.proposal.epic.title,
        description: input.proposal.epic.description,
        createdBy: userID,
      });
      const members = await persistEpicMembersAndDependencies({
        db,
        projectID,
        entryID,
        epicID,
        userID,
        digest,
        input,
      });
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
          decision: input.proposal,
          members,
        },
      });
      return { epicId: epicID, ticketIds: members };
    });
  };
}
