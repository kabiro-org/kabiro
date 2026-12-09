import { and, asc, desc, eq, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  change,
  changeCommitOperation,
  conversationContext,
  conversationEntry,
  ticket,
  ticketConversation,
} from "#db/schema";
import type {
  ConversationMode,
  NonTicketConversationSpace,
  sourceCitationInput,
} from "#domain/conversation";
import { projectAuthorityIn } from "../../platform/access/authority";
import { readJsonBlob, storeJsonBlob } from "../../platform/storage/objects";
import { CommandError } from "../../shared/command-error";

type Database = ReturnType<typeof createDatabase>;

export type ConversationRow = {
  id: string;
  projectId: string;
  ticketId: string | null;
  space: NonTicketConversationSpace;
  mode: ConversationMode;
  version: number;
  contextId?: string | undefined;
  activeCodingContextId?: string | null;
};

export type Citation = z.infer<typeof sourceCitationInput>;
export type ConversationEntry = {
  id: string;
  ordinal: number;
  kind: "user-message" | "agent-message" | "question" | "answer" | "requirement";
  actor: "user" | "project-agent" | "change-agent" | "system";
  mode: ConversationMode;
  body: string;
  payload: Record<string, unknown>;
  citations: Citation[];
  inReplyToEntryId: string | null;
  requirementRevisionId: string | null;
  createdAt: string;
};

const conversationFields = {
  id: ticketConversation.id,
  projectId: ticketConversation.projectId,
  ticketId: ticketConversation.ticketId,
  space: ticketConversation.space,
  mode: ticketConversation.mode,
  version: ticketConversation.version,
};

const entryFields = {
  id: conversationEntry.id,
  ordinal: conversationEntry.ordinal,
  kind: conversationEntry.kind,
  actor: conversationEntry.actor,
  mode: conversationEntry.mode,
  body: conversationEntry.body,
  payload: conversationEntry.payload,
  citations: conversationEntry.citations,
  inReplyToEntryId: conversationEntry.inReplyToEntryId,
  requirementRevisionId: conversationEntry.requirementRevisionId,
  createdAt: conversationEntry.createdAt,
};

function resolveConversationSpace(
  ticketID: string | undefined,
  space?: NonTicketConversationSpace,
): NonTicketConversationSpace {
  return ticketID ? "project" : (space ?? "project");
}

function conversationScopeWhere(
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  resolvedSpace: NonTicketConversationSpace,
) {
  return and(
    eq(ticketConversation.projectId, projectID),
    ticketID
      ? eq(ticketConversation.ticketId, ticketID)
      : and(
          isNull(ticketConversation.ticketId),
          eq(ticketConversation.createdBy, userID),
          eq(ticketConversation.space, resolvedSpace),
        ),
  );
}

export async function ensureConversationIn(
  transaction: DatabaseTransaction,
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  space?: NonTicketConversationSpace,
): Promise<ConversationRow> {
  const db = drizzleTransaction(transaction);
  const resolvedSpace = resolveConversationSpace(ticketID, space);
  // All Ticket work takes the Ticket before membership and Conversation locks.
  // Research can share this read lock; Coding's short exclusive transition waits.
  if (ticketID) {
    const [row] = await db
      .select({ id: ticket.id })
      .from(ticket)
      .where(
        and(
          eq(ticket.id, ticketID),
          eq(ticket.projectId, projectID),
          isNull(ticket.convertedToEpicId),
        ),
      )
      .for("share");
    if (!row) throw new CommandError("not-found", "Ticket not found");
  }
  await projectAuthorityIn(transaction, userID, projectID);
  await db.execute(
    sql<void>`SELECT pg_advisory_xact_lock(hashtextextended(${`conversation:${projectID}:${ticketID ?? `${resolvedSpace}:${userID}`}`}, 0))`,
  );
  const [existing] = await db
    .select({
      ...conversationFields,
      activeCodingContextId: ticketConversation.activeCodingContextId,
    })
    .from(ticketConversation)
    .where(conversationScopeWhere(projectID, ticketID, userID, resolvedSpace))
    .limit(1);
  if (existing) return existing;
  if (ticketID) {
    const [unversioned] = await db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(
        and(
          eq(agentTurn.ticketId, ticketID),
          isNotNull(agentTurn.changeId),
          isNull(agentTurn.conversationId),
          inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
        ),
      )
      .unionAll(
        db
          .select({ id: change.id })
          .from(change)
          .where(and(eq(change.ticketId, ticketID), eq(change.sessionStopPending, true))),
      )
      .unionAll(
        db
          .select({ id: changeCommitOperation.changeId })
          .from(changeCommitOperation)
          .innerJoin(change, eq(change.id, changeCommitOperation.changeId))
          .where(
            and(
              eq(change.ticketId, ticketID),
              notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
            ),
          ),
      )
      .limit(1);
    if (unversioned)
      throw new CommandError(
        "conflict",
        "This earlier Coding work must settle before shared conversations can be added. Its execution has not changed.",
      );
  }
  const [codingChange] = ticketID
    ? await db.select({ id: change.id }).from(change).where(eq(change.ticketId, ticketID)).limit(1)
    : [];
  const [created] = await db
    .insert(ticketConversation)
    .values({
      id: crypto.randomUUID(),
      projectId: projectID,
      ticketId: ticketID ?? null,
      space: resolvedSpace,
      createdBy: userID,
      mode: codingChange ? "build" : "plan",
    })
    .returning(conversationFields);
  if (!created) throw new Error("Conversation could not be created");
  return created;
}

export async function appendConversationEntry(
  transaction: DatabaseTransaction,
  conversationID: string,
  entry: Omit<ConversationEntry, "id" | "ordinal" | "createdAt"> & {
    createdBy?: string;
    contextId?: string;
  },
): Promise<ConversationEntry> {
  // All conversation writers serialize on this row using the same transaction as their effect.
  const db = drizzleTransaction(transaction);
  const [conv] = await db
    .select({
      id: ticketConversation.id,
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      createdBy: ticketConversation.createdBy,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID))
    .for("update");
  const ordinal = db
    .select({ next: sql<number>`COALESCE(MAX(${conversationEntry.ordinal}), 0) + 1` })
    .from(conversationEntry)
    .where(eq(conversationEntry.conversationId, conversationID));
  const rows = await db
    .insert(conversationEntry)
    .values({
      id: crypto.randomUUID(),
      conversationId: conversationID,
      ordinal: sql<number>`(${ordinal})`,
      kind: entry.kind,
      actor: entry.actor,
      mode: entry.mode,
      body: entry.body,
      visibility: entry.payload?.["visibility"] === "developer" ? "developer" : "all",
      payload: { ...entry.payload, ...(entry.contextId ? { contextId: entry.contextId } : {}) },
      citations: entry.citations,
      inReplyToEntryId: entry.inReplyToEntryId,
      requirementRevisionId: entry.requirementRevisionId,
      createdBy: entry.createdBy ?? null,
    })
    .returning(entryFields);
  const created = rows[0];
  if (!created) throw new Error("Conversation Entry could not be created");
  if (conv)
    await bindAttachmentReferencesIn(db, {
      projectId: conv.projectId,
      actorId: entry.createdBy ?? conv.createdBy,
      kind: "conversation",
      referenceId: conversationID,
      content: entry.body,
      shared: conv.ticketId !== null,
    });
  return { ...created, createdAt: created.createdAt.toISOString() };
}

export async function lockConversation(
  transaction: DatabaseTransaction,
  conversationID: string,
  contextID?: string,
): Promise<ConversationRow | undefined> {
  const rows = await drizzleTransaction(transaction)
    .select(conversationFields)
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID))
    .for("update");
  if (rows[0] && contextID) {
    const context = await contextIn(transaction, conversationID, contextID);
    if (context.kind !== "research") return undefined;
    return { ...rows[0], mode: context.mode, version: 1, contextId: contextID };
  }
  return rows[0];
}

export async function findConversation(
  database: Database,
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  space?: NonTicketConversationSpace,
): Promise<ConversationRow | undefined> {
  const resolvedSpace = resolveConversationSpace(ticketID, space);
  const rows = await drizzleTransaction(database.client)
    .select(conversationFields)
    .from(ticketConversation)
    .where(conversationScopeWhere(projectID, ticketID, userID, resolvedSpace))
    .limit(1);
  return rows[0];
}

export async function readConversation(
  database: Database,
  conversationID: string,
  contextID?: string,
): Promise<ConversationRow | undefined> {
  const rows = await drizzleTransaction(database.client)
    .select({
      ...conversationFields,
      activeCodingContextId: ticketConversation.activeCodingContextId,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID));
  const current = rows[0];
  if (!current || !contextID) return current;
  const context = await database.client.begin((sql) => contextIn(sql, conversationID, contextID));
  return {
    ...current,
    contextId: contextID,
    ...(context.kind === "research" ? { mode: context.mode, version: 1 } : {}),
  };
}

export async function readConversationEntries(
  database: Database,
  conversationID: string,
  contextID?: string,
): Promise<ConversationEntry[]> {
  const context = contextID
    ? await database.client.begin((sql) => contextIn(sql, conversationID, contextID))
    : undefined;
  const rows = await drizzleTransaction(database.client)
    .select(entryFields)
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, conversationID),
        sql<boolean>`${conversationEntry.payload}->>'contextId' IS NOT DISTINCT FROM ${context?.original ? null : (contextID ?? null)}`,
      ),
    )
    .orderBy(asc(conversationEntry.ordinal));
  return rows.map((row) => ({
    ...row,
    createdAt: row.createdAt.toISOString(),
  }));
}

function contextByIdWhere(conversationID: string, contextID: string) {
  return and(
    eq(conversationContext.id, contextID),
    eq(conversationContext.conversationId, conversationID),
  );
}

// JSON null is a retained archive value, distinct from SQL NULL and the default transcript.
function jsonbArchiveValue(value: unknown, fallback: unknown) {
  return value === null ? sql<unknown>`'null'::jsonb` : (value ?? fallback);
}

export async function prepareContextTranscript(value: unknown): Promise<unknown> {
  if (value === null || value === undefined) return value;
  return storeJsonBlob("conversation-transcripts", value);
}

export async function contextIn(
  transaction: DatabaseTransaction,
  conversationID: string,
  contextID: string,
) {
  const [context] = await drizzleTransaction(transaction)
    .select({
      id: conversationContext.id,
      kind: conversationContext.kind,
      original: conversationContext.original,
      nativeSessionID: conversationContext.nativeSessionId,
      mode: conversationContext.mode,
    })
    .from(conversationContext)
    .where(contextByIdWhere(conversationID, contextID));
  if (!context) throw new CommandError("not-found", "Conversation not found.");
  return { ...context, kind: context.kind as "research" | "coding" };
}

export async function contextsIn(transaction: DatabaseTransaction, conversationID: string) {
  const db = drizzleTransaction(transaction);
  const entryTitle = db
    .select({
      title: sql<string>`left(regexp_replace(${conversationEntry.body},'[[:space:]]+',' ','g'),80)`,
    })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, conversationContext.conversationId),
        eq(conversationEntry.actor, "user"),
        eq(conversationEntry.kind, "user-message"),
        sql<boolean>`${conversationEntry.payload}->>'contextId' IS NOT DISTINCT FROM
          CASE WHEN ${conversationContext.original} THEN NULL ELSE ${conversationContext.id}::text END`,
      ),
    )
    .orderBy(asc(conversationEntry.ordinal))
    .limit(1);
  const turnTitle = db
    .select({
      title: sql<string>`left(regexp_replace(${agentTurn.input}->>'text','[[:space:]]+',' ','g'),80)`,
    })
    .from(agentTurn)
    .where(
      and(
        sql<boolean>`${agentTurn.input}->>'contextId'=${conversationContext.id}::text`,
        isNotNull(agentTurn.createdBy),
        sql<boolean>`${agentTurn.input}->>'text' IS NOT NULL`,
      ),
    )
    .orderBy(asc(agentTurn.createdAt), asc(agentTurn.id))
    .limit(1);
  const rows = await db
    .select({
      id: conversationContext.id,
      kind: conversationContext.kind,
      title: sql<string>`COALESCE((${entryTitle}), (${turnTitle}), ${conversationContext.title})`,
      ordinal: conversationContext.ordinal,
      original: conversationContext.original,
      createdAt: conversationContext.createdAt,
    })
    .from(conversationContext)
    .where(eq(conversationContext.conversationId, conversationID))
    .orderBy(desc(conversationContext.ordinal));
  return rows.map((row) => ({
    ...row,
    kind: row.kind as "research" | "coding",
    createdAt: row.createdAt.toISOString(),
  }));
}

export async function contextTranscriptIn(
  connection: ReturnType<typeof createDatabase>["client"] | DatabaseTransaction,
  conversationID: string,
  contextID?: string,
) {
  const [archive] = await drizzleTransaction(connection)
    .select({ transcript: conversationContext.transcript })
    .from(conversationContext)
    .where(
      and(
        eq(conversationContext.conversationId, conversationID),
        contextID ? eq(conversationContext.id, contextID) : eq(conversationContext.original, true),
      ),
    )
    .limit(1);
  if (!archive) return undefined;
  return {
    transcript: (await readJsonBlob(archive.transcript)) as Record<string, unknown>,
  };
}

type ContextCommand = {
  conversationID: string;
  commandID: string;
  createdBy: string;
} & ({ kind: "research" } | { kind: "coding"; changeID: string; previousContextID: string | null });

/** Observe a command receipt before an engine admits a new context. Never replay its effects. */
export async function contextCommandIn(transaction: DatabaseTransaction, command: ContextCommand) {
  const [previous] = await drizzleTransaction(transaction)
    .select({
      id: conversationContext.id,
      conversationID: conversationContext.conversationId,
      userID: conversationContext.createdBy,
      kind: conversationContext.kind,
      changeID: conversationContext.changeId,
      previousID: conversationContext.previousContextId,
    })
    .from(conversationContext)
    .where(eq(conversationContext.commandId, command.commandID));
  if (!previous) return undefined;
  if (
    previous.conversationID !== command.conversationID ||
    previous.userID !== command.createdBy ||
    previous.kind !== command.kind ||
    (command.kind === "coding" &&
      (previous.changeID !== command.changeID || previous.previousID !== command.previousContextID))
  )
    throw new CommandError("conflict", "This conversation command has different input.");
  return previous.id;
}

type ContextInsert = {
  id: string;
  conversationID: string;
  commandID: string;
  createdBy: string;
  title: string;
} & (
  | { kind: "research"; mode: Exclude<ConversationMode, "build"> }
  | {
      kind: "coding";
      mode: "build";
      changeID: string;
      nativeSessionID: string | null;
      previousContextID?: string | null;
      original?: boolean;
      archive?: { session: unknown; transcript: unknown };
    }
);

/** All context kinds allocate history ordinals under the same Conversation row lock. */
export async function insertContextIn(transaction: DatabaseTransaction, context: ContextInsert) {
  const coding = context.kind === "coding" ? context : undefined;
  const transcript = jsonbArchiveValue(coding?.archive?.transcript, []);
  const db = drizzleTransaction(transaction);
  await db
    .select({ id: ticketConversation.id })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, context.conversationID))
    .for("update");
  const ordinal = db
    .select({ next: sql<number>`COALESCE(MAX(${conversationContext.ordinal}),0)+1` })
    .from(conversationContext)
    .where(eq(conversationContext.conversationId, context.conversationID));
  await db.insert(conversationContext).values({
    id: context.id,
    conversationId: context.conversationID,
    commandId: context.commandID,
    kind: context.kind,
    mode: context.mode,
    ordinal: sql<number>`(${ordinal})`,
    title: context.title,
    createdBy: context.createdBy,
    changeId: coding?.changeID ?? null,
    nativeSessionId: coding?.nativeSessionID ?? null,
    previousContextId: coding?.previousContextID ?? null,
    original: coding?.original ?? false,
    archivedSession: jsonbArchiveValue(coding?.archive?.session, null),
    transcript,
  });
}

export async function archiveContextIn(
  transaction: DatabaseTransaction,
  conversationID: string,
  contextID: string,
  archive: { session: unknown; transcript: unknown },
) {
  const transcript = jsonbArchiveValue(archive.transcript, undefined);
  const [saved] = await drizzleTransaction(transaction)
    .update(conversationContext)
    .set({
      archivedSession: jsonbArchiveValue(archive.session, undefined),
      transcript,
    })
    .where(contextByIdWhere(conversationID, contextID))
    .returning({ id: conversationContext.id });
  if (!saved) throw new CommandError("conflict", "Conversation context changed.");
}

export async function activateCodingContextIn(
  transaction: DatabaseTransaction,
  conversationID: string,
  contextID: string,
) {
  // Context rotation does not change the Conversation version or its writer epoch.
  await drizzleTransaction(transaction)
    .update(ticketConversation)
    .set({ activeCodingContextId: contextID, updatedAt: sql<Date>`now()` })
    .where(eq(ticketConversation.id, conversationID));
}
