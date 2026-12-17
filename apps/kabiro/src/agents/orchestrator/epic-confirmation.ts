import { createHash } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import {
  agentTurn,
  change,
  conversationEntry,
  epic,
  ticket,
  ticketConversation,
  ticketDependency,
  ticketRevision,
} from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { confirmEpicProposalInput, epicProposalInput } from "#domain/conversation";
import { canonicalRequirementContent } from "#domain/requirement";
import { dependencyWouldCycle } from "#domain/ticket";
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

type ConfirmInput = z.output<typeof confirmEpicProposalInput>;
type LockedTicket = {
  id: string;
  version: number;
  epicID: string | null;
  converted: string | null;
  state: string;
};

async function loadProposalEntry(
  db: DbExecutor,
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
  if (!epicProposalInput.safeParse(entry.payload["epicProposal"]).success) {
    throw new CommandError("conflict", "This is not an Epic proposal");
  }
  if (entry.payload["visibility"] === "developer") {
    await projectDevelopmentAuthorityIn(db, userID, projectID);
  }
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
  db: DbExecutor,
  originID: string,
  payload: Record<string, unknown>,
  origin: LockedTicket | undefined,
  reused: readonly string[],
) {
  const base = baseInput.safeParse(payload["base"]);
  const [latestRevs, [admitted], [rel]] = await Promise.all([
    db
      .selectDistinctOn([ticketRevision.kind], { kind: ticketRevision.kind, id: ticketRevision.id })
      .from(ticketRevision)
      .where(
        and(
          eq(ticketRevision.ticketId, originID),
          inArray(ticketRevision.kind, ["document", "requirement"]),
        ),
      )
      .orderBy(ticketRevision.kind, desc(ticketRevision.ordinal)),
    db.select({ id: change.id }).from(change).where(eq(change.ticketId, originID)).limit(1),
    db
      .select({ id: ticketDependency.ticketId })
      .from(ticketDependency)
      .where(
        or(eq(ticketDependency.ticketId, originID), eq(ticketDependency.prerequisiteId, originID)),
      )
      .limit(1),
  ]);
  const doc = latestRevs.find((r) => r.kind === "document");
  const rev = latestRevs.find((r) => r.kind === "requirement");
  if (
    !base.success ||
    base.data.id !== originID ||
    !origin ||
    origin.converted ||
    origin.state === "cancelled" ||
    origin.version !== base.data.version ||
    (doc?.id ?? null) !== base.data.documentId ||
    (rev?.id ?? null) !== base.data.revisionId
  ) {
    throw new CommandError(
      "conflict",
      "The originating Ticket changed. Clarify against its current text",
    );
  }
  const convert = !admitted;
  if (convert && reused.includes(originID)) {
    throw new CommandError(
      "conflict",
      "The original intent becomes the Epic, not a duplicate aggregate Ticket",
    );
  }
  if (!convert && !reused.includes(originID)) {
    throw new CommandError("conflict", "Keep the implemented original as an existing member");
  }
  if (convert && (origin.epicID || rel)) {
    throw new CommandError(
      "conflict",
      "Remove the original intent's Epic and prerequisite links before converting it",
    );
  }
  return convert;
}

async function persistMembersAndDependencies(
  db: DbExecutor,
  projectID: string,
  userID: string,
  epicID: string,
  input: ConfirmInput,
  reused: readonly string[],
  identities: ReadonlyMap<string, string>,
) {
  for (const member of input.proposal.members) {
    const id = identities.get(member.key) as string;
    if (member.existingTicketId) {
      const [updated] = await db
        .update(ticket)
        .set({
          epicId: epicID,
          version: query<number>`${ticket.version}+1`,
          updatedAt: query<Date>`now()`,
        })
        .where(
          and(
            eq(ticket.id, id),
            eq(ticket.projectId, projectID),
            eq(ticket.version, member.expectedVersion ?? -1),
            isNull(ticket.epicId),
            isNull(ticket.trashedAt),
            isNull(ticket.convertedToEpicId),
            query`${ticket.state} <> 'cancelled'`,
          ),
        )
        .returning({ id: ticket.id });
      if (!updated) {
        throw new CommandError("conflict", "A reused Ticket changed. Review its current version");
      }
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
          document: { id: crypto.randomUUID(), authorKind: "ai" },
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
          .where(eq(ticketDependency.projectId, projectID)),
      ])
    : [[], []];
  const admitted = new Set(admittedRows.map((r) => r.ticketId));
  const existingEdges = new Set(edgeRows.map((r) => `${r.ticketId}:${r.prerequisiteId}`));
  const workingEdges = edgeRows.map((r) => ({
    ticketId: r.ticketId,
    prerequisiteId: r.prerequisiteId,
  }));
  const newEdges: Array<typeof ticketDependency.$inferInsert> = [];
  for (const member of input.proposal.members) {
    const id = identities.get(member.key) as string;
    for (const key of member.dependsOn) {
      const prerequisiteId = identities.get(key) as string;
      if (existingEdges.has(`${id}:${prerequisiteId}`)) continue;
      if (admitted.has(id)) {
        throw new CommandError("conflict", "Do not change dependencies of admitted implementation");
      }
      if (dependencyWouldCycle(workingEdges, id, prerequisiteId)) {
        throw new CommandError(
          "conflict",
          "Epic proposal dependencies would introduce a Ticket dependency cycle",
        );
      }
      workingEdges.push({ ticketId: id, prerequisiteId });
      newEdges.push({ projectId: projectID, ticketId: id, prerequisiteId, createdBy: userID });
    }
  }
  if (newEdges.length) await db.insert(ticketDependency).values(newEdges);
}

async function lockAndVerifyTickets(
  db: DbExecutor,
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
    : [];
  const existing = new Map(rows.map((r) => [r.id, r]));
  for (const m of input.proposal.members) {
    if (!m.existingTicketId) continue;
    const row = existing.get(m.existingTicketId);
    if (!row || row.state === "cancelled" || row.converted || row.version !== m.expectedVersion) {
      throw new CommandError("conflict", "A reused Ticket changed. Review its current version");
    }
    if (row.epicID) {
      throw new CommandError("conflict", "A reused Ticket already belongs to an Epic");
    }
  }
  return { existing, reused };
}

async function convertOriginTicketIn(
  db: DbExecutor,
  projectID: string,
  originTicketID: string,
  epicID: string,
  originVersion: number,
) {
  const [converted] = await db
    .update(ticket)
    .set({
      convertedToEpicId: epicID,
      version: query<number>`${ticket.version}+1`,
      updatedAt: query<Date>`now()`,
    })
    .where(
      and(
        eq(ticket.id, originTicketID),
        eq(ticket.projectId, projectID),
        eq(ticket.version, originVersion),
        isNull(ticket.epicId),
        isNull(ticket.trashedAt),
        isNull(ticket.convertedToEpicId),
        query`${ticket.state} <> 'cancelled'`,
        query`NOT EXISTS (SELECT 1 FROM kabiro.change WHERE ticket_id = ${originTicketID})`,
      ),
    )
    .returning({ id: ticket.id });
  if (!converted) {
    throw new CommandError("conflict", "The origin Ticket changed. Review and confirm again");
  }
}

export function createEpicConfirmation(database: ReturnType<typeof createDatabase>) {
  return async (projectID: string, entryID: string, userID: string, value: unknown) => {
    const input = confirmEpicProposalInput.parse(value);
    const digest = createHash("sha256").update(JSON.stringify(input.proposal)).digest("hex");
    const checkReplay = async (tx: DbExecutor) => {
      const [replay] = await tx
        .select({
          id: epic.id,
          projectId: epic.projectId,
          createdBy: epic.createdBy,
          confirmationCommandId: epic.confirmationCommandId,
          confirmationProposalEntryId: epic.confirmationProposalEntryId,
          confirmation: epic.confirmation,
        })
        .from(epic)
        .where(
          or(
            eq(epic.confirmationCommandId, input.commandId),
            eq(epic.confirmationProposalEntryId, entryID),
          ),
        );
      if (!replay?.confirmation) return null;
      if (
        replay.confirmationCommandId !== input.commandId ||
        replay.confirmationProposalEntryId !== entryID ||
        replay.projectId !== projectID ||
        replay.createdBy !== userID ||
        replay.confirmation.inputDigest !== digest
      ) {
        throw new CommandError(
          "conflict",
          "This proposal was already confirmed with another decision",
        );
      }
      return { epicId: replay.id, ticketIds: replay.confirmation.members };
    };
    try {
      return await database.db.transaction(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        const replayed = await checkReplay(tx);
        if (replayed) return replayed;
        const entry = await loadProposalEntry(tx, projectID, entryID, userID);
        const { existing, reused } = await lockAndVerifyTickets(
          tx,
          projectID,
          input,
          entry.ticketID,
        );
        const convertOrigin = entry.ticketID
          ? await validateOriginTicket(
              tx,
              entry.ticketID,
              entry.payload,
              existing.get(entry.ticketID),
              reused,
            )
          : false;
        const epicID = crypto.randomUUID();
        const identities = new Map(
          input.proposal.members.map((m) => [m.key, m.existingTicketId ?? crypto.randomUUID()]),
        );
        const members = [...identities.values()];
        await tx.insert(epic).values({
          id: epicID,
          projectId: projectID,
          title: input.proposal.epic.title,
          description: input.proposal.epic.description,
          createdBy: userID,
          confirmationCommandId: input.commandId,
          confirmationProposalEntryId: entryID,
          confirmation: {
            originTicketId: entry.ticketID,
            inputDigest: digest,
            members,
          },
        });
        await persistMembersAndDependencies(
          tx,
          projectID,
          userID,
          epicID,
          input,
          reused,
          identities,
        );
        if (convertOrigin && entry.ticketID) {
          const origin = existing.get(entry.ticketID);
          if (!origin) {
            throw new CommandError(
              "conflict",
              "The origin Ticket changed. Review and confirm again",
            );
          }
          await convertOriginTicketIn(tx, projectID, entry.ticketID, epicID, origin.version);
        }
        const invalidatedTickets =
          convertOrigin && entry.ticketID ? [...reused, entry.ticketID] : reused;
        await notifyInvalidation(tx, [
          { projectId: projectID, scope: "planning" },
          ...invalidatedTickets.flatMap((ticketId) =>
            ticketInvalidationEvents({
              projectId: projectID,
              ticketId,
              planning: true,
              conversation: true,
            }),
          ),
        ]);
        return { epicId: epicID, ticketIds: members };
      });
    } catch (cause) {
      if (isUniqueViolation(cause)) {
        const replayed = await checkReplay(database.db);
        if (replayed) return replayed;
        throw new CommandError(
          "conflict",
          "This proposal was already confirmed with another decision",
        );
      }
      throw cause;
    }
  };
}
