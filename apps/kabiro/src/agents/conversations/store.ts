import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import {
  agentTurn,
  type ConversationContextRecord,
  change,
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
  const selectConversation = () =>
    db
      .select({
        ...conversationFields,
        activeCodingContextId: ticketConversation.activeCodingContextId,
      })
      .from(ticketConversation)
      .where(conversationScopeWhere(projectID, ticketID, userID, resolvedSpace))
      .limit(1);
  const [existing] = await selectConversation();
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
    .onConflictDoNothing()
    .returning({
      ...conversationFields,
      activeCodingContextId: ticketConversation.activeCodingContextId,
    });
  if (created) {
    await notifyInvalidation(
      transaction,
      conversationInvalidationEvents({
        projectId: created.projectId,
        ticketId: created.ticketId,
        audience: created.ticketId ? "shared" : userID,
      }),
    );
    return created;
  }
  const [raced] = await selectConversation();
  if (!raced) throw new Error("Conversation could not be created");
  return raced;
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
  if (conv) {
    await bindAttachmentReferencesIn(db, {
      projectId: conv.projectId,
      actorId: entry.createdBy ?? conv.createdBy,
      kind: "conversation",
      referenceId: conversationID,
      content: entry.body,
      shared: conv.ticketId !== null,
    });
    const devOnly = entry.payload?.["visibility"] === "developer";
    const audience = conv.ticketId === null ? conv.createdBy : devOnly ? "developer" : "shared";
    await notifyInvalidation(
      transaction,
      conversationInvalidationEvents({
        projectId: conv.projectId,
        ticketId: conv.ticketId,
        audience,
      }),
    );
  }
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
      contexts: ticketConversation.contexts,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID));
  const row = rows[0];
  if (!row) return undefined;
  const { contexts, ...current } = row;
  if (!contextID) return current;
  const context = contexts.find((item) => item.id === contextID);
  if (!context) throw new CommandError("not-found", "Conversation not found.");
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
    ? await contextIn(database.client, conversationID, contextID)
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

export const MAX_ARCHIVED_CONVERSATION_CONTEXTS = 10;

export function capArchivedContexts(
  contexts: readonly ConversationContextRecord[],
  activeCodingContextId: string | null | undefined,
  maxArchived = MAX_ARCHIVED_CONVERSATION_CONTEXTS,
): ConversationContextRecord[] {
  const archivedIndices: number[] = [];
  for (let i = 0; i < contexts.length; i++) {
    const item = contexts[i];
    if (!item) continue;
    if (item.archivedSession !== undefined && item.id !== activeCodingContextId) {
      archivedIndices.push(i);
    }
  }
  if (archivedIndices.length <= maxArchived) return [...contexts];
  const sortedByRecency = [...archivedIndices].sort((a, b) => {
    const ordA = contexts[a]?.ordinal ?? 0;
    const ordB = contexts[b]?.ordinal ?? 0;
    return ordA !== ordB ? ordA - ordB : a - b;
  });
  const dropped = new Set(sortedByRecency.slice(0, sortedByRecency.length - maxArchived));
  return contexts.filter((_item, idx) => !dropped.has(idx));
}

async function prepareContextTranscript(value: unknown): Promise<unknown> {
  if (value === null || value === undefined) return value;
  return storeJsonBlob("conversation-transcripts", value);
}

async function prepareContextSession(value: unknown): Promise<unknown> {
  if (value === null || value === undefined) return value;
  return storeJsonBlob("conversation-sessions", value);
}

export async function prepareContextArchive(archive: {
  session?: unknown;
  transcript?: unknown;
}): Promise<{ session: unknown; transcript: unknown }> {
  const [session, transcript] = await Promise.all([
    prepareContextSession(archive.session),
    prepareContextTranscript(archive.transcript),
  ]);
  return { session, transcript };
}

export async function readArchivedSession(
  stored: unknown,
): Promise<Record<string, unknown> | null> {
  if (stored === null || stored === undefined) return null;
  const decoded = await readJsonBlob<unknown>(stored);
  return decoded && typeof decoded === "object" && !Array.isArray(decoded)
    ? (decoded as Record<string, unknown>)
    : null;
}

export async function contextIn(
  connection: ReturnType<typeof createDatabase>["client"] | DatabaseTransaction,
  conversationID: string,
  contextID: string,
) {
  const [row] = await drizzleTransaction(connection)
    .select({ contexts: ticketConversation.contexts })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID))
    .limit(1);
  const context = row?.contexts.find((item) => item.id === contextID);
  if (!context) throw new CommandError("not-found", "Conversation not found.");
  return {
    id: context.id,
    kind: context.kind,
    original: context.original,
    nativeSessionID: context.nativeSessionId,
    mode: context.mode,
  };
}

export async function contextsIn(transaction: DatabaseTransaction, conversationID: string) {
  const db = drizzleTransaction(transaction);
  const [row] = await db
    .select({ contexts: ticketConversation.contexts })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID))
    .limit(1);
  const contexts = row?.contexts ?? [];
  if (contexts.length === 0) return [];
  const contextIDs = contexts.map((item) => item.id);
  const idList = sql.join(
    contextIDs.map((id) => sql`${id}`),
    sql`, `,
  );
  const hasOriginal = contexts.some((item) => item.original);
  const entryContextExpr = sql<string | null>`${conversationEntry.payload}->>'contextId'`;
  const turnContextExpr = sql<string>`${agentTurn.input}->>'contextId'`;
  const entryRows = await db
    .selectDistinctOn([entryContextExpr], {
      contextId: entryContextExpr,
      title: sql<string>`left(regexp_replace(${conversationEntry.body},'[[:space:]]+',' ','g'),80)`,
    })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, conversationID),
        eq(conversationEntry.actor, "user"),
        eq(conversationEntry.kind, "user-message"),
        hasOriginal
          ? sql<boolean>`(${entryContextExpr} IS NULL OR ${entryContextExpr} IN (${idList}))`
          : sql<boolean>`${entryContextExpr} IN (${idList})`,
      ),
    )
    .orderBy(entryContextExpr, asc(conversationEntry.ordinal));
  const turnRows = await db
    .selectDistinctOn([turnContextExpr], {
      contextId: turnContextExpr,
      title: sql<string>`left(regexp_replace(${agentTurn.input}->>'text','[[:space:]]+',' ','g'),80)`,
    })
    .from(agentTurn)
    .where(
      and(
        sql<boolean>`${turnContextExpr} IN (${idList})`,
        isNotNull(agentTurn.createdBy),
        sql<boolean>`${agentTurn.input}->>'text' IS NOT NULL`,
      ),
    )
    .orderBy(turnContextExpr, asc(agentTurn.createdAt), asc(agentTurn.id));
  const entryTitles = new Map(entryRows.map((entry) => [entry.contextId, entry.title]));
  const turnTitles = new Map(turnRows.map((turn) => [turn.contextId, turn.title]));
  return [...contexts]
    .sort((a, b) => b.ordinal - a.ordinal)
    .map((context) => ({
      id: context.id,
      kind: context.kind,
      title:
        entryTitles.get(context.original ? null : context.id) ??
        turnTitles.get(context.id) ??
        context.title,
      ordinal: context.ordinal,
      original: context.original,
      createdAt: new Date(context.createdAt).toISOString(),
    }));
}

export async function contextTranscriptIn(
  connection: ReturnType<typeof createDatabase>["client"] | DatabaseTransaction,
  conversationID: string,
  contextID?: string,
) {
  const [row] = await drizzleTransaction(connection)
    .select({ contexts: ticketConversation.contexts })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID))
    .limit(1);
  const archive = row?.contexts.find((context) =>
    contextID ? context.id === contextID : context.original,
  );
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
  const [row] = await drizzleTransaction(transaction)
    .select({
      conversationID: ticketConversation.id,
      contexts: ticketConversation.contexts,
    })
    .from(ticketConversation)
    .where(
      sql<boolean>`${ticketConversation.contexts} @> ${JSON.stringify([{ commandId: command.commandID }])}::jsonb`,
    )
    .limit(1);
  const previous = row?.contexts.find((context) => context.commandId === command.commandID);
  if (!row || !previous) return undefined;
  if (
    row.conversationID !== command.conversationID ||
    previous.createdBy !== command.createdBy ||
    previous.kind !== command.kind ||
    (command.kind === "coding" &&
      (previous.changeId !== command.changeID ||
        previous.previousContextId !== command.previousContextID))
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
  const db = drizzleTransaction(transaction);
  const [row] = await db
    .select({
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      createdBy: ticketConversation.createdBy,
      contexts: ticketConversation.contexts,
      activeCodingContextId: ticketConversation.activeCodingContextId,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, context.conversationID))
    .for("update");
  if (!row) throw new CommandError("not-found", "Conversation not found.");
  const ordinal = row.contexts.reduce((max, item) => Math.max(max, item.ordinal), 0) + 1;
  const hasArchivedSession = coding?.archive !== undefined && coding.archive.session !== undefined;
  const hasTranscript = coding?.archive !== undefined && coding.archive.transcript !== undefined;
  const [archivedSession, transcript] = await Promise.all([
    hasArchivedSession
      ? prepareContextSession(coding.archive?.session)
      : Promise.resolve(undefined),
    hasTranscript ? prepareContextTranscript(coding.archive?.transcript) : Promise.resolve([]),
  ]);
  // Omitting `archivedSession` preserves unarchived (SQL NULL) semantics, while explicit `null`
  // serializes as JSON null so retained null archives remain distinct from active contexts.
  const record: ConversationContextRecord = {
    id: context.id,
    commandId: context.commandID,
    kind: context.kind,
    mode: context.mode,
    ordinal,
    title: context.title,
    createdBy: context.createdBy,
    createdAt: new Date().toISOString(),
    changeId: coding?.changeID ?? null,
    nativeSessionId: coding?.nativeSessionID ?? null,
    previousContextId: coding?.previousContextID ?? null,
    original: coding?.original ?? false,
    archivedSession,
    transcript,
  };
  await db
    .update(ticketConversation)
    .set({
      contexts: capArchivedContexts([...row.contexts, record], row.activeCodingContextId),
    })
    .where(eq(ticketConversation.id, context.conversationID));
  await notifyInvalidation(
    transaction,
    conversationInvalidationEvents({
      projectId: row.projectId,
      ticketId: row.ticketId,
      audience: row.ticketId === null ? row.createdBy : "shared",
    }),
  );
}

export async function archiveContextIn(
  transaction: DatabaseTransaction,
  conversationID: string,
  contextID: string,
  archive: { session: unknown; transcript: unknown },
) {
  const db = drizzleTransaction(transaction);
  const [row] = await db
    .select({
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      createdBy: ticketConversation.createdBy,
      contexts: ticketConversation.contexts,
      activeCodingContextId: ticketConversation.activeCodingContextId,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID))
    .for("update");
  const index = row?.contexts.findIndex((item) => item.id === contextID) ?? -1;
  if (!row || index < 0) throw new CommandError("conflict", "Conversation context changed.");
  const [storedSession, storedTranscript] = await Promise.all([
    archive.session !== undefined
      ? prepareContextSession(archive.session)
      : Promise.resolve(undefined),
    archive.transcript !== undefined
      ? prepareContextTranscript(archive.transcript)
      : Promise.resolve(undefined),
  ]);
  const updated = row.contexts.map((item, i) =>
    i !== index
      ? item
      : {
          ...item,
          ...(archive.session !== undefined ? { archivedSession: storedSession } : {}),
          ...(archive.transcript !== undefined ? { transcript: storedTranscript } : {}),
        },
  );
  const retainedActiveId =
    row.activeCodingContextId === contextID ? null : row.activeCodingContextId;
  await db
    .update(ticketConversation)
    .set({ contexts: capArchivedContexts(updated, retainedActiveId) })
    .where(eq(ticketConversation.id, conversationID));
  await notifyInvalidation(
    transaction,
    conversationInvalidationEvents({
      projectId: row.projectId,
      ticketId: row.ticketId,
      audience: row.ticketId === null ? row.createdBy : "shared",
    }),
  );
}

export async function activateCodingContextIn(
  transaction: DatabaseTransaction,
  conversationID: string,
  contextID: string,
) {
  // Context rotation does not change the Conversation version.
  const [updated] = await drizzleTransaction(transaction)
    .update(ticketConversation)
    .set({ activeCodingContextId: contextID, updatedAt: sql<Date>`now()` })
    .where(eq(ticketConversation.id, conversationID))
    .returning({
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      createdBy: ticketConversation.createdBy,
    });
  if (updated) {
    await notifyInvalidation(
      transaction,
      conversationInvalidationEvents({
        projectId: updated.projectId,
        ticketId: updated.ticketId,
        audience: updated.ticketId === null ? updated.createdBy : "shared",
      }),
    );
  }
}
