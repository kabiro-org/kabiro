import { and, eq, inArray, isNotNull, isNull, or, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DbExecutor, isUniqueViolation } from "#db/client";
import { notifyInvalidation, ticketInvalidationEvents } from "#db/invalidation";
import { conversationEntry, epic, ticket, ticketConversation, ticketDependency } from "#db/schema";
import { insertInitialTicketIn } from "#db/ticket-authoring";
import { confirmEpicProposalInput, epicProposalInput } from "#domain/conversation";
import { deterministicUuid } from "#domain/digests";
import { canonicalRequirementContent } from "#domain/requirement";
import { dependencyWouldCycle } from "#domain/ticket";
import { projectAuthorityIn, projectDevelopmentAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { activeRuns } from "../active-runs";

type Members = z.output<typeof confirmEpicProposalInput>["proposal"]["members"];
const baseInput = z.object({ id: z.uuid(), version: z.number().int() }).loose();
function conflict(msg: string): never {
  throw new CommandError("conflict", msg);
}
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

async function resolveOrigin(
  tx: DbExecutor,
  projectID: string,
  ticketID: string,
  payload: Record<string, unknown>,
  reused: readonly string[],
) {
  const base = baseInput.safeParse(payload["base"]);
  const [origin] = await tx
    .select({
      version: ticket.version,
      converted: ticket.convertedToEpicId,
      state: ticket.state,
      branchName: ticket.branchName,
      deliveryState: ticket.deliveryState,
    })
    .from(ticket)
    .where(and(eq(ticket.id, ticketID), eq(ticket.projectId, projectID), isNull(ticket.trashedAt)))
    .limit(1);
  if (
    !base.success ||
    base.data.id !== ticketID ||
    !origin ||
    origin.converted ||
    origin.state === "cancelled" ||
    origin.version !== base.data.version
  )
    conflict("The originating Ticket changed. Clarify against its current text");
  const convert = !(origin.branchName || origin.deliveryState);
  if (convert && reused.includes(ticketID))
    conflict("The original intent becomes the Epic, not a duplicate aggregate Ticket");
  if (!convert && !reused.includes(ticketID))
    conflict("Keep the implemented original as an existing member");
  return convert ? { id: ticketID, version: origin.version } : undefined;
}

async function persistMembersAndDeps(
  tx: DbExecutor,
  projectID: string,
  epicID: string,
  userID: string,
  members: Members,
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
          .select({ ticketId: ticket.id })
          .from(ticket)
          .where(
            and(
              inArray(ticket.id, reused),
              or(isNotNull(ticket.branchName), isNotNull(ticket.deliveryState)),
            ),
          ),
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
  if (activeRuns.byConversation(entry.conversationID))
    conflict("Wait for the current clarification before confirming");
  return entry;
}

export function createEpicConfirmation(database: ReturnType<typeof createDatabase>) {
  return async (projectID: string, entryID: string, userID: string, value: unknown) => {
    const input = confirmEpicProposalInput.parse(value);
    const epicID = deterministicUuid(`epic-confirm:${input.commandId}`);
    const readReplay = async (tx: DbExecutor) => {
      const [r] = await tx
        .select({ id: epic.id, projectId: epic.projectId, createdBy: epic.createdBy })
        .from(epic)
        .where(eq(epic.id, epicID));
      if (!r) return null;
      if (r.projectId !== projectID || r.createdBy !== userID)
        conflict("This proposal was already confirmed with another decision");
      const memberRows = await tx
        .select({ id: ticket.id })
        .from(ticket)
        .where(eq(ticket.epicId, r.id));
      return { epicId: r.id, ticketIds: memberRows.map((m) => m.id) };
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
        const convertOrigin = entry.ticketID
          ? await resolveOrigin(tx, projectID, entry.ticketID, entry.payload, reused)
          : undefined;
        const ids = new Map(
          input.proposal.members.map((m) => [m.key, m.existingTicketId ?? crypto.randomUUID()]),
        );
        await tx.insert(epic).values({
          id: epicID,
          projectId: projectID,
          title: input.proposal.epic.title,
          description: input.proposal.epic.description,
          createdBy: userID,
        });
        await persistMembersAndDeps(
          tx,
          projectID,
          epicID,
          userID,
          input.proposal.members,
          ids,
          reused,
        );
        if (convertOrigin) {
          const [converted] = await tx
            .update(ticket)
            .set({
              convertedToEpicId: epicID,
              version: query<number>`${ticket.version}+1`,
              updatedAt: query<Date>`now()`,
            })
            .where(
              and(
                activeTicketWhere(projectID, convertOrigin.id, convertOrigin.version),
                isNull(ticket.branchName),
                isNull(ticket.deliveryState),
              ),
            )
            .returning({ id: ticket.id });
          if (!converted) conflict("The origin Ticket changed. Review and confirm again");
        }
        const invalidated = convertOrigin ? [...reused, convertOrigin.id] : reused;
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
        return { epicId: epicID, ticketIds: [...ids.values()] };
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
