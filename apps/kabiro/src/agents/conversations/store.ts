import { and, asc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { resolveInboxItemsIn, upsertInboxItemsIn } from "#db/inbox";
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
import { mentionedPeople } from "#domain/ticket";
import { projectAuthorityIn } from "../../platform/access/authority";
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

const resolveSpace = (ticketID: string | undefined, space?: NonTicketConversationSpace) =>
  ticketID ? "project" : (space ?? "project");

const conversationScopeWhere = (
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  space: NonTicketConversationSpace,
) =>
  and(
    eq(ticketConversation.projectId, projectID),
    ticketID
      ? eq(ticketConversation.ticketId, ticketID)
      : and(
          isNull(ticketConversation.ticketId),
          eq(ticketConversation.createdBy, userID),
          eq(ticketConversation.space, space),
        ),
  );

const notifyConversationInvalidation = (
  transaction: DatabaseTransaction,
  row: { projectId: string; ticketId: string | null; createdBy: string },
  audience?: string,
) =>
  notifyInvalidation(
    transaction,
    conversationInvalidationEvents({
      projectId: row.projectId,
      ticketId: row.ticketId,
      audience: audience ?? (row.ticketId === null ? row.createdBy : "shared"),
    }),
  );

const loadContexts = async (
  conn: Database["client"] | DatabaseTransaction,
  conversationID: string,
) =>
  (
    await drizzleTransaction(conn)
      .select({ contexts: ticketConversation.contexts })
      .from(ticketConversation)
      .where(eq(ticketConversation.id, conversationID))
      .limit(1)
  )[0]?.contexts;

const requireContext = (
  contexts: readonly ConversationContextRecord[] | undefined,
  contextID: string,
) => {
  const ctx = contexts?.find((item) => item.id === contextID);
  if (!ctx) throw new CommandError("not-found", "Conversation not found.");
  return ctx;
};

const withResearchContext = (
  conv: ConversationRow,
  contexts: readonly ConversationContextRecord[],
  contextID: string | undefined,
  researchOnly = false,
): ConversationRow | undefined => {
  if (!contextID) return conv;
  const ctx = requireContext(contexts, contextID);
  if (researchOnly && ctx.kind !== "research") return undefined;
  return {
    ...conv,
    contextId: contextID,
    ...(ctx.kind === "research" ? { mode: ctx.mode, version: 1 } : {}),
  };
};

export async function ensureConversationIn(
  transaction: DatabaseTransaction,
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  space?: NonTicketConversationSpace,
): Promise<ConversationRow> {
  const db = drizzleTransaction(transaction);
  const resolvedSpace = resolveSpace(ticketID, space);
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
      );
    if (!row) throw new CommandError("not-found", "Ticket not found");
  }
  await projectAuthorityIn(transaction, userID, projectID);
  const selectFields = {
    ...conversationFields,
    activeCodingContextId: ticketConversation.activeCodingContextId,
  };
  const selectOne = () =>
    db
      .select(selectFields)
      .from(ticketConversation)
      .where(conversationScopeWhere(projectID, ticketID, userID, resolvedSpace))
      .limit(1);
  const [existing] = await selectOne();
  if (existing) return existing;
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
    .returning(selectFields);
  if (created) {
    await notifyConversationInvalidation(transaction, { ...created, createdBy: userID });
    return created;
  }
  const [raced] = await selectOne();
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
  const devOnly = entry.payload?.["visibility"] === "developer";
  const mentioned = mentionedPeople(entry.body);
  const [created] = await db
    .insert(conversationEntry)
    .values({
      id: crypto.randomUUID(),
      conversationId: conversationID,
      ordinal: sql<number>`(${ordinal})`,
      kind: entry.kind,
      actor: entry.actor,
      mode: entry.mode,
      body: entry.body,
      visibility: devOnly ? "developer" : "all",
      payload: { ...entry.payload, ...(entry.contextId ? { contextId: entry.contextId } : {}) },
      citations: entry.citations,
      inReplyToEntryId: entry.inReplyToEntryId,
      requirementRevisionId: entry.requirementRevisionId,
      createdBy: entry.createdBy ?? null,
      mentionedUserIds: mentioned,
    })
    .returning(entryFields);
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
    const mentionRecipients = mentioned.filter((uid) => uid !== entry.createdBy);
    if (mentionRecipients.length) {
      await upsertInboxItemsIn(db, {
        userIds: mentionRecipients,
        itemKey: `conversation-mention:${conversationID}:${entry.contextId ?? "main"}`,
        kind: "conversation-mention",
        eventId: created.id,
        projectId: conv.projectId,
        ticketId: conv.ticketId,
        title: "Mentioned you in conversation",
        preview: entry.body,
        target: "conversation",
        targetId: conversationID,
        contextId: entry.contextId ?? null,
        needsAction: false,
      });
    }
    if (entry.kind === "question") {
      await upsertInboxItemsIn(db, {
        userIds: [conv.createdBy],
        itemKey: `question:${created.id}`,
        kind: "question",
        eventId: created.id,
        projectId: conv.projectId,
        ticketId: conv.ticketId,
        title: "Answer the Agent’s question",
        preview: entry.body,
        target: "conversation",
        targetId: conversationID,
        contextId: entry.contextId ?? null,
        needsAction: true,
      });
    } else if (entry.kind === "answer" && entry.inReplyToEntryId) {
      await resolveInboxItemsIn(db, { itemKey: `question:${entry.inReplyToEntryId}` });
    }
    const audience = conv.ticketId === null ? conv.createdBy : devOnly ? "developer" : "shared";
    await notifyConversationInvalidation(transaction, conv, audience);
  }
  return { ...created, createdAt: created.createdAt.toISOString() };
}

export async function lockConversation(
  transaction: DatabaseTransaction,
  conversationID: string,
  contextID?: string,
): Promise<ConversationRow | undefined> {
  const [row] = await drizzleTransaction(transaction)
    .select({ ...conversationFields, contexts: ticketConversation.contexts })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID))
    .for("update");
  if (!row) return undefined;
  const { contexts, ...conv } = row;
  return withResearchContext(conv, contexts, contextID, true);
}

export async function findConversation(
  database: Database,
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  space?: NonTicketConversationSpace,
): Promise<ConversationRow | undefined> {
  return (
    await drizzleTransaction(database.client)
      .select(conversationFields)
      .from(ticketConversation)
      .where(conversationScopeWhere(projectID, ticketID, userID, resolveSpace(ticketID, space)))
      .limit(1)
  )[0];
}

export async function readConversation(
  database: Database,
  conversationID: string,
  contextID?: string,
): Promise<ConversationRow | undefined> {
  const [row] = await drizzleTransaction(database.client)
    .select({
      ...conversationFields,
      activeCodingContextId: ticketConversation.activeCodingContextId,
      contexts: ticketConversation.contexts,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID));
  if (!row) return undefined;
  const { contexts, ...current } = row;
  return withResearchContext(current, contexts, contextID);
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
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

function capArchivedContexts(
  contexts: readonly ConversationContextRecord[],
  activeCodingContextId: string | null | undefined,
  maxArchived = 10,
): ConversationContextRecord[] {
  const archivedIndices = contexts
    .map((item, idx) =>
      item.archivedSession !== undefined && item.id !== activeCodingContextId ? idx : -1,
    )
    .filter((idx) => idx >= 0);
  if (archivedIndices.length <= maxArchived) return [...contexts];
  archivedIndices.sort(
    (a, b) => (contexts[a]?.ordinal ?? 0) - (contexts[b]?.ordinal ?? 0) || a - b,
  );
  const dropped = new Set(archivedIndices.slice(0, archivedIndices.length - maxArchived));
  return contexts.filter((_item, idx) => !dropped.has(idx));
}

export async function contextIn(
  connection: Database["client"] | DatabaseTransaction,
  conversationID: string,
  contextID: string,
) {
  const { id, kind, original, nativeSessionId, mode } = requireContext(
    await loadContexts(connection, conversationID),
    contextID,
  );
  return { id, kind, original, nativeSessionID: nativeSessionId, mode };
}

export async function contextsIn(transaction: DatabaseTransaction, conversationID: string) {
  const db = drizzleTransaction(transaction);
  const contexts = (await loadContexts(transaction, conversationID)) ?? [];
  if (contexts.length === 0) return [];
  const idList = sql.join(
    contexts.map((item) => sql`${item.id}`),
    sql`, `,
  );
  const hasOriginal = contexts.some((item) => item.original);
  const entryContextExpr = sql<string | null>`${conversationEntry.payload}->>'contextId'`;
  const turnContextExpr = sql<string>`${agentTurn.input}->>'contextId'`;
  const [entryRows, turnRows] = await Promise.all([
    db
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
      .orderBy(entryContextExpr, asc(conversationEntry.ordinal)),
    db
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
      .orderBy(turnContextExpr, asc(agentTurn.createdAt), asc(agentTurn.id)),
  ]);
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
  connection: Database["client"] | DatabaseTransaction,
  conversationID: string,
  contextID?: string,
) {
  const contexts = await loadContexts(connection, conversationID);
  const archive = contexts?.find((c) => (contextID ? c.id === contextID : c.original));
  return archive ? { transcript: archive.transcript as Record<string, unknown> } : undefined;
}

type ContextCommand = {
  conversationID: string;
  commandID: string;
  createdBy: string;
} & ({ kind: "research" } | { kind: "coding"; changeID: string; previousContextID: string | null });

export async function contextCommandIn(transaction: DatabaseTransaction, command: ContextCommand) {
  const [row] = await drizzleTransaction(transaction)
    .select({ conversationID: ticketConversation.id, contexts: ticketConversation.contexts })
    .from(ticketConversation)
    .where(
      sql<boolean>`${ticketConversation.contexts} @> ${JSON.stringify([{ commandId: command.commandID }])}::text::jsonb`,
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

async function updateConversationContextsIn(
  transaction: DatabaseTransaction,
  conversationID: string,
  transform: (row: {
    contexts: ConversationContextRecord[];
    activeCodingContextId: string | null;
  }) => { contexts: ConversationContextRecord[]; activeCodingContextId?: string | null },
  missingError = () => new CommandError("not-found", "Conversation not found."),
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
    .where(eq(ticketConversation.id, conversationID));
  if (!row) throw missingError();
  const next = transform(row);
  const retainedActiveId =
    next.activeCodingContextId === undefined
      ? row.activeCodingContextId
      : next.activeCodingContextId;
  const [updated] = await db
    .update(ticketConversation)
    .set({
      contexts: capArchivedContexts(next.contexts, retainedActiveId),
      updatedAt: sql<Date>`now()`,
    })
    .where(eq(ticketConversation.id, conversationID))
    .returning({ id: ticketConversation.id });
  if (!updated) throw new CommandError("conflict", "Conversation context changed.");
  await notifyConversationInvalidation(transaction, row);
}

export async function insertContextIn(transaction: DatabaseTransaction, context: ContextInsert) {
  const coding = context.kind === "coding" ? context : undefined;
  await updateConversationContextsIn(transaction, context.conversationID, (row) => {
    const ordinal = row.contexts.reduce((max, item) => Math.max(max, item.ordinal), 0) + 1;
    return {
      contexts: [
        ...row.contexts,
        {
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
          archivedSession: coding?.archive?.session,
          transcript: coding?.archive?.transcript !== undefined ? coding.archive.transcript : [],
        },
      ],
    };
  });
}

export async function archiveContextIn(
  transaction: DatabaseTransaction,
  conversationID: string,
  contextID: string,
  archive: { session: unknown; transcript: unknown },
) {
  const conflict = () => new CommandError("conflict", "Conversation context changed.");
  await updateConversationContextsIn(
    transaction,
    conversationID,
    (row) => {
      const index = row.contexts.findIndex((item) => item.id === contextID);
      if (index < 0) throw conflict();
      return {
        contexts: row.contexts.map((item, i) =>
          i !== index
            ? item
            : {
                ...item,
                ...(archive.session !== undefined ? { archivedSession: archive.session } : {}),
                ...(archive.transcript !== undefined ? { transcript: archive.transcript } : {}),
              },
        ),
        activeCodingContextId:
          row.activeCodingContextId === contextID ? null : row.activeCodingContextId,
      };
    },
    conflict,
  );
}

export async function activateCodingContextIn(
  transaction: DatabaseTransaction,
  conversationID: string,
  contextID: string,
) {
  const [updated] = await drizzleTransaction(transaction)
    .update(ticketConversation)
    .set({ activeCodingContextId: contextID, updatedAt: sql<Date>`now()` })
    .where(eq(ticketConversation.id, conversationID))
    .returning({
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      createdBy: ticketConversation.createdBy,
    });
  if (updated) await notifyConversationInvalidation(transaction, updated);
}
