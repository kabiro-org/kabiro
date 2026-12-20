import { and, desc, eq, gt, inArray, isNotNull, isNull, or, sql as query } from "drizzle-orm";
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
const conflict = (msg: string): never => {
  throw new CommandError("conflict", msg);
};
const activeTicketWhere = (projectID: string, ticketID: string, expectedVersion: number) =>
  and(
    eq(ticket.id, ticketID),
    eq(ticket.projectId, projectID),
    eq(ticket.version, expectedVersion),
    isNull(ticket.epicId),
    isNull(ticket.trashedAt),
    isNull(ticket.convertedToEpicId),
    query`${ticket.state} <> 'cancelled'`,
  );

async function validateOrigin(
  db: DbExecutor,
  projectID: string,
  originID: string,
  payload: Record<string, unknown>,
  reused: readonly string[],
) {
  const base = baseInput.safeParse(payload["base"]);
  const [[origin], revs, [admitted], [rel]] = await Promise.all([
    db
      .select({
        version: ticket.version,
        epicID: ticket.epicId,
        converted: ticket.convertedToEpicId,
        state: ticket.state,
      })
      .from(ticket)
      .where(
        and(eq(ticket.id, originID), eq(ticket.projectId, projectID), isNull(ticket.trashedAt)),
      )
      .limit(1),
    db
      .selectDistinctOn([ticketRevision.kind], {
        kind: ticketRevision.kind,
        id: ticketRevision.id,
        ordinal: ticketRevision.ordinal,
      })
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
  const rev = revs.find((r) => r.kind === "requirement");
  const doc = revs.reduce<(typeof revs)[number] | undefined>(
    (b, r) => (!b || r.ordinal > b.ordinal ? r : b),
    undefined,
  );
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
    conflict("The originating Ticket changed. Clarify against its current text");
  const convert = !admitted;
  if (convert && reused.includes(originID))
    conflict("The original intent becomes the Epic, not a duplicate aggregate Ticket");
  if (!convert && !reused.includes(originID))
    conflict("Keep the implemented original as an existing member");
  if (convert && (origin?.epicID || rel))
    conflict("Remove the original intent's Epic and prerequisite links before converting it");
  return { convert, version: origin?.version ?? 0 };
}

async function loadProposalEntry(
  tx: DbExecutor,
  projectID: string,
  entryID: string,
  userID: string,
) {
  const [entry] = await tx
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
    conflict("This is not an Epic proposal");
  if (entry.payload["visibility"] === "developer")
    await projectDevelopmentAuthorityIn(tx, userID, projectID);
  const [[active], [newer]] = await Promise.all([
    tx
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.conversationId, entry.conversationID),
          inArray(agentTurn.state, ["pending", "dispatching", "running"]),
        ),
      )
      .limit(1),
    tx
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
  if (active) conflict("Wait for the current clarification before confirming");
  if (newer) conflict("Review the latest proposal before confirming");
  return entry;
}

async function attachMembers(
  tx: DbExecutor,
  projectID: string,
  epicID: string,
  userID: string,
  members: z.output<typeof confirmEpicProposalInput>["proposal"]["members"],
  ids: ReadonlyMap<string, string>,
  reused: readonly string[],
) {
  for (const m of members) {
    const id = ids.get(m.key) as string;
    if (m.existingTicketId) {
      const [u] = await tx
        .update(ticket)
        .set({
          epicId: epicID,
          version: query<number>`${ticket.version}+1`,
          updatedAt: query<Date>`now()`,
        })
        .where(activeTicketWhere(projectID, id, m.expectedVersion ?? -1))
        .returning({ id: ticket.id });
      if (!u) conflict("A reused Ticket changed. Review its current version");
    } else {
      await insertInitialTicketIn(tx, {
        id,
        projectId: projectID,
        epicId: epicID,
        title: m.title,
        description: m.description,
        state: "ready",
        createdBy: userID,
        authoring: {
          id: crypto.randomUUID(),
          canonicalContent: canonicalRequirementContent(m.requirement),
          authorKind: "ai",
        },
      });
    }
  }
  const [admittedRows, edgeRows] = reused.length
    ? await Promise.all([
        tx
          .select({ ticketId: change.ticketId })
          .from(change)
          .where(inArray(change.ticketId, reused)),
        tx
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
  const working = [...edgeRows];
  const newEdges: Array<typeof ticketDependency.$inferInsert> = [];
  for (const m of members) {
    const id = ids.get(m.key) as string;
    for (const k of m.dependsOn) {
      const prereq = ids.get(k) as string;
      if (existingEdges.has(`${id}:${prereq}`)) continue;
      if (admitted.has(id)) conflict("Do not change dependencies of admitted implementation");
      if (dependencyWouldCycle(working, id, prereq))
        conflict("Epic proposal dependencies would introduce a Ticket dependency cycle");
      working.push({ ticketId: id, prerequisiteId: prereq });
      newEdges.push({
        projectId: projectID,
        ticketId: id,
        prerequisiteId: prereq,
        createdBy: userID,
      });
    }
  }
  if (newEdges.length) await tx.insert(ticketDependency).values(newEdges);
}

export function createEpicConfirmation(database: ReturnType<typeof createDatabase>) {
  return async (projectID: string, entryID: string, userID: string, value: unknown) => {
    const input = confirmEpicProposalInput.parse(value);
    const readReplay = async (tx: DbExecutor) => {
      const [r] = await tx
        .select({
          id: epic.id,
          projectId: epic.projectId,
          createdBy: epic.createdBy,
          cmd: epic.confirmationCommandId,
          entry: epic.confirmationProposalEntryId,
          conf: epic.confirmation,
        })
        .from(epic)
        .where(
          or(
            eq(epic.confirmationCommandId, input.commandId),
            eq(epic.confirmationProposalEntryId, entryID),
          ),
        );
      if (!r?.conf) return null;
      if (
        r.cmd !== input.commandId ||
        r.entry !== entryID ||
        r.projectId !== projectID ||
        r.createdBy !== userID
      )
        conflict("This proposal was already confirmed with another decision");
      return { epicId: r.id, ticketIds: r.conf.members };
    };

    try {
      return await database.db.transaction(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        const replayed = await readReplay(tx);
        if (replayed) return replayed;
        const entry = await loadProposalEntry(tx, projectID, entryID, userID);
        const reused = input.proposal.members.flatMap((m) =>
          m.existingTicketId ? [m.existingTicketId] : [],
        );
        const origin = entry.ticketID
          ? await validateOrigin(tx, projectID, entry.ticketID, entry.payload, reused)
          : undefined;
        const epicID = crypto.randomUUID();
        const ids = new Map(
          input.proposal.members.map((m) => [m.key, m.existingTicketId ?? crypto.randomUUID()]),
        );
        const members = [...ids.values()];
        await tx.insert(epic).values({
          id: epicID,
          projectId: projectID,
          title: input.proposal.epic.title,
          description: input.proposal.epic.description,
          createdBy: userID,
          confirmationCommandId: input.commandId,
          confirmationProposalEntryId: entryID,
          confirmation: { originTicketId: entry.ticketID, members },
        });
        await attachMembers(tx, projectID, epicID, userID, input.proposal.members, ids, reused);
        if (origin?.convert && entry.ticketID) {
          const [converted] = await tx
            .update(ticket)
            .set({
              convertedToEpicId: epicID,
              version: query<number>`${ticket.version}+1`,
              updatedAt: query<Date>`now()`,
            })
            .where(
              and(
                activeTicketWhere(projectID, entry.ticketID, origin.version),
                query`NOT EXISTS (SELECT 1 FROM kabiro.change WHERE ticket_id = ${entry.ticketID})`,
              ),
            )
            .returning({ id: ticket.id });
          if (!converted) conflict("The origin Ticket changed. Review and confirm again");
        }
        const invalidated =
          origin?.convert && entry.ticketID ? [...reused, entry.ticketID] : reused;
        await notifyInvalidation(tx, [
          { projectId: projectID, scope: "planning" },
          ...invalidated.flatMap((ticketId) =>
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
        const replayed = await readReplay(database.db);
        if (replayed) return replayed;
        conflict("This proposal was already confirmed with another decision");
      }
      throw cause;
    }
  };
}
