import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  notExists,
  sql as query,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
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
import {
  canonicalRequirementContent,
  requirementContentInput,
  requirementFormattingKey,
  type TicketDocumentInput,
  type TicketFollowUpInput,
} from "#domain/requirement";
import { requirementDigest } from "#domain/digests";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";

const proposedDocument = z.object({
  ticket: z.object({ title: z.string(), description: z.string() }),
  requirement: requirementContentInput,
  base: z.object({
    id: z.uuid(),
    version: z.number(),
    documentId: z.uuid().nullable(),
    revisionId: z.uuid().nullable(),
  }),
});

type TransactionDB = ReturnType<typeof drizzleTransaction>;

async function findFollowUpReplayIn(
  db: TransactionDB,
  ticketID: string,
  userID: string,
  input: TicketFollowUpInput,
): Promise<{ ticketId: string } | null> {
  const [existing] = await db
    .select({
      sourceID: query<string>`(${auditEvent.payload}->>'sourceTicketId')::uuid`,
      documentID: query<string | null>`(${auditEvent.payload}->>'sourceDocumentId')::uuid`,
      revisionID: query<string>`(${auditEvent.payload}->>'sourceRevisionId')::uuid`,
      userID: ticketTable.createdBy,
    })
    .from(auditEvent)
    .innerJoin(ticketTable, query`${ticketTable.id}::text = ${auditEvent.scopeId}`)
    .where(
      and(
        eq(auditEvent.kind, "tickets.follow_up"),
        eq(auditEvent.scopeType, "ticket"),
        eq(auditEvent.scopeId, input.commandId),
        eq(auditEvent.dedupeKey, `tickets.follow_up:${input.commandId}`),
      ),
    );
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

async function resolveFollowUpSourceIn(
  db: TransactionDB,
  ticketID: string,
  input: TicketFollowUpInput,
) {
  const [delivered] = await db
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
    );
  if (!delivered) throw new CommandError("conflict", "Follow-up work requires a delivered Ticket");
  const [document] = await db
    .select({
      id: ticketRevision.id,
      canonical: ticketRevision.canonicalContent,
    })
    .from(ticketRevision)
    .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "document")))
    .orderBy(desc(ticketRevision.ordinal))
    .limit(1);
  if ((document?.id ?? null) !== input.expectedDocumentId)
    throw new CommandError(
      "conflict",
      "The document changed. Review it before creating follow-up work.",
    );
  const [revision] = await db
    .select({ canonical: requirementRevision.canonicalContent })
    .from(requirementRevision)
    .where(
      and(
        eq(requirementRevision.id, input.requirementRevisionId),
        eq(requirementRevision.ticketId, ticketID),
      ),
    );
  const canonical = document?.canonical ?? revision?.canonical;
  if (!canonical) throw new CommandError("conflict", "Requirements are unavailable");
  return { documentId: document?.id ?? null, canonical };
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

async function loadAndFenceDocumentStateIn(
  db: TransactionDB,
  ticketID: string,
  ticket: { version: number; state: string },
  input: TicketDocumentInput,
) {
  const approvals = await db
    .select({ revisionID: ticketTable.approvedRequirementRevisionId })
    .from(ticketTable)
    .where(and(eq(ticketTable.id, ticketID), isNotNull(ticketTable.requirementApprovalId)));
  const [latest] = await db
    .select({
      id: requirementRevision.id,
      ordinal: requirementRevision.ordinal,
      canonical: requirementRevision.canonicalContent,
    })
    .from(requirementRevision)
    .where(eq(requirementRevision.ticketId, ticketID))
    .orderBy(desc(requirementRevision.ordinal))
    .limit(1);
  if ((approvals[0]?.revisionID ?? latest?.id ?? null) !== input.requirementRevisionId)
    throw new CommandError(
      "conflict",
      "The implementation scope changed. Reload the Ticket before saving.",
    );
  const [current] = await db
    .select({ id: ticketRevision.id, ordinal: ticketRevision.ordinal })
    .from(ticketRevision)
    .where(and(eq(ticketRevision.ticketId, ticketID), eq(ticketRevision.kind, "document")))
    .orderBy(desc(ticketRevision.ordinal))
    .limit(1);
  if (
    ticket.version !== input.expectedVersion ||
    (current?.id ?? null) !== input.expectedDocumentId
  )
    throw new CommandError("conflict", "The document changed elsewhere. Your draft is retained.");
  if (ticket.state === "cancelled")
    throw new CommandError("conflict", "Restore the Ticket before editing");
  return { approvals, latest, current };
}

async function verifyProposalEntryIn(
  sql: DatabaseTransaction,
  db: TransactionDB,
  params: {
    proposalEntryId: string;
    ticketID: string;
    projectID: string;
    userID: string;
    ticketVersion: number;
    currentDocumentId: string | null;
    latestRevisionId: string | null;
    hasApprovals: boolean;
    completeSuccess: boolean;
    hasContinuePlanning: boolean;
  },
): Promise<{ fullPlanningSource?: string; planningContextID?: string }> {
  if (params.hasApprovals)
    throw new CommandError("conflict", "These requirements already have implementation scope");
  const newer = alias(conversationEntry, "newer");
  const [entry] = await db
    .select({ payload: conversationEntry.payload })
    .from(conversationEntry)
    .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
    .where(
      and(
        eq(conversationEntry.id, params.proposalEntryId),
        eq(ticketConversation.ticketId, params.ticketID),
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
    await projectDevelopmentAuthorityIn(sql, params.userID, params.projectID);
  }
  let fullPlanningSource: string | undefined;
  let planningContextID: string | undefined;
  if (payload?.["fullPlanning"] === true) {
    fullPlanningSource = z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .parse(payload["sourceCommit"]);
    planningContextID = z.uuid().optional().parse(payload["contextId"]);
    if (!params.completeSuccess || !params.hasContinuePlanning)
      throw new CommandError(
        "conflict",
        "Complete the product specification before continuing Technical Planning.",
      );
  }
  const proposal = proposedDocument.safeParse(payload);
  const matchesBase =
    proposal.success &&
    proposal.data.base.id === params.ticketID &&
    proposal.data.base.version === params.ticketVersion &&
    proposal.data.base.documentId === params.currentDocumentId &&
    proposal.data.base.revisionId === params.latestRevisionId;
  if (!matchesBase)
    throw new CommandError(
      "conflict",
      "The Ticket changed. Elaborate the proposal against your current text.",
    );
  // Human confirmation accepts the visible, possibly edited proposal. The
  // admitted base above still fences concurrent edits and superseded proposals.
  return {
    ...(fullPlanningSource ? { fullPlanningSource } : {}),
    ...(planningContextID ? { planningContextID } : {}),
  };
}

async function persistSavedDocumentIn(
  db: TransactionDB,
  params: {
    ticketID: string;
    userID: string;
    input: TicketDocumentInput;
    canonical: string;
    inputDigest: string;
    completeSuccess: boolean;
    ordinal: number;
    revisionID: string | null;
    requirement?: { id: string; ordinal: number };
  },
) {
  await appendTicketAuthoringIn(db, {
    ticketId: params.ticketID,
    createdBy: params.userID,
    title: params.input.title,
    description: params.input.description,
    canonicalContent: params.canonical,
    ...(params.requirement ? { requirement: params.requirement } : {}),
    document: {
      id: params.input.commandId,
      ordinal: params.ordinal,
      requirementRevisionId: params.revisionID,
      inputDigest: params.inputDigest,
      authorKind: params.input.proposalEntryId ? "ai" : "human",
      ...(params.input.proposalEntryId ? { proposalEntryId: params.input.proposalEntryId } : {}),
    },
  });
  await db
    .update(ticketTable)
    .set({
      title: params.input.title,
      description: params.input.description,
      state: params.completeSuccess
        ? query`CASE WHEN ${inArray(ticketTable.state, ["inbox", "backlog"])}
            THEN 'ready'::kabiro.ticket_state ELSE ${ticketTable.state} END`
        : ticketTable.state,
      version: query`${ticketTable.version} + 1`,
      updatedAt: query`now()`,
    })
    .where(eq(ticketTable.id, params.ticketID));
}

function nextRevisionForSave(
  input: TicketDocumentInput,
  hasApprovals: boolean,
  completeSuccess: boolean,
  latest: { ordinal: number; canonical: string } | undefined,
  canonical: string,
) {
  let revisionID = input.requirementRevisionId;
  let requirement: { id: string; ordinal: number } | undefined;
  const semanticallyChanged =
    !latest || requirementFormattingKey(latest.canonical) !== requirementFormattingKey(canonical);
  if (!hasApprovals && completeSuccess && semanticallyChanged) {
    revisionID = input.commandId;
    requirement = { id: revisionID, ordinal: (latest?.ordinal ?? 0) + 1 };
  }
  if (!hasApprovals && !completeSuccess) revisionID = null;
  return { revisionID, requirement };
}

function isUniqueViolation(cause: unknown, constraints: readonly string[]): boolean {
  let current: unknown = cause;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth++) {
    const pg = current as {
      code?: unknown;
      constraint_name?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (
      pg.code === "23505" &&
      constraints.some((name) => pg.constraint_name === name || pg.constraint === name)
    )
      return true;
    current = pg.cause;
  }
  return false;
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
        const source = await resolveFollowUpSourceIn(db, ticketID, input);
        await insertInitialTicketIn(db, {
          id: input.commandId,
          projectId: ticket.projectID,
          epicId: ticket.epicID,
          title: `Follow-up: ${ticket.title}`.slice(0, 200),
          description: ticket.description,
          state: "ready",
          createdBy: userID,
          authoring: {
            requirement: { id: crypto.randomUUID(), canonicalContent: source.canonical },
          },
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
            sourceDocumentId: source.documentId,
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
          const { approvals, latest, current } = await loadAndFenceDocumentStateIn(
            db,
            ticketID,
            ticket,
            input,
          );
          const planning = input.proposalEntryId
            ? await verifyProposalEntryIn(sql, db, {
                proposalEntryId: input.proposalEntryId,
                ticketID,
                projectID: ticket.projectID,
                userID,
                ticketVersion: ticket.version,
                currentDocumentId: current?.id ?? null,
                latestRevisionId: latest?.id ?? null,
                hasApprovals: approvals.length > 0,
                completeSuccess: complete.success,
                hasContinuePlanning: Boolean(continuePlanning),
              })
            : {};
          const { revisionID, requirement } = nextRevisionForSave(
            input,
            approvals.length > 0,
            complete.success,
            latest,
            canonical,
          );
          const ordinal = Math.max(current?.ordinal ?? 0, latest?.ordinal ?? 0) + 1;
          await persistSavedDocumentIn(db, {
            ticketID,
            userID,
            input,
            canonical,
            inputDigest,
            completeSuccess: complete.success,
            ordinal,
            revisionID,
            ...(requirement ? { requirement } : {}),
          });
          if (planning.fullPlanningSource && revisionID) {
            const contextPatch = planning.planningContextID
              ? { contextID: planning.planningContextID }
              : {};
            await continuePlanning?.(sql, {
              commandID: input.commandId,
              projectID: ticket.projectID,
              ticketID,
              userID,
              sourceCommit: planning.fullPlanningSource,
              ...contextPatch,
            });
          }
          return {
            id: input.commandId,
            ticketVersion: ticket.version + 1,
            // Partial documents do not produce a complete Requirement Revision,
            // but the next save still fences the previous scope.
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
