import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { createDatabase, DbExecutor } from "#db/client";
import { resolveInboxItemsIn, upsertInboxItemsIn } from "#db/inbox";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import {
  agentTurn,
  change,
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
import type { JsonObject } from "#domain/schema-primitives";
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
  payload: JsonObject;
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
  db: DbExecutor,
  row: { projectId: string; ticketId: string | null; createdBy: string },
  audience?: string,
) =>
  notifyInvalidation(
    db,
    conversationInvalidationEvents({
      projectId: row.projectId,
      ticketId: row.ticketId,
      audience: audience ?? (row.ticketId === null ? row.createdBy : "shared"),
    }),
  );

const loadContexts = async (db: DbExecutor, conversationID: string) =>
  db
    .select()
    .from(conversationContext)
    .where(eq(conversationContext.conversationId, conversationID))
    .orderBy(asc(conversationContext.ordinal));

const loadContextById = async (db: DbExecutor, conversationID: string, contextID: string) =>
  (
    await db
      .select()
      .from(conversationContext)
      .where(
        and(
          eq(conversationContext.conversationId, conversationID),
          eq(conversationContext.id, contextID),
        ),
      )
      .limit(1)
  )[0];

const withResearchContext = async (
  db: DbExecutor,
  conv: ConversationRow,
  contextID: string | undefined,
  researchOnly = false,
): Promise<ConversationRow | undefined> => {
  if (!contextID) return conv;
  const ctx = await loadContextById(db, conv.id, contextID);
  if (!ctx) throw new CommandError("not-found", "Conversation not found.");
  if (researchOnly && ctx.kind !== "research") return undefined;
  return {
    ...conv,
    contextId: contextID,
    ...(ctx.kind === "research" ? { mode: ctx.mode, version: 1 } : {}),
  };
};

export async function ensureConversationIn(
  db: DbExecutor,
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  space?: NonTicketConversationSpace,
): Promise<ConversationRow> {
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
  await projectAuthorityIn(db, userID, projectID);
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
    await notifyConversationInvalidation(db, { ...created, createdBy: userID });
    return created;
  }
  const [raced] = await selectOne();
  if (!raced) throw new Error("Conversation could not be created");
  return raced;
}

export async function appendConversationEntry(
  db: DbExecutor,
  conversationID: string,
  entry: Omit<ConversationEntry, "id" | "ordinal" | "createdAt"> & {
    createdBy?: string;
    contextId?: string;
  },
): Promise<ConversationEntry> {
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
    })
    .returning(entryFields);
  if (!created) throw new Error("Conversation Entry could not be created");
  if (conv) {
    await bindAttachmentReferencesIn(db, {
      projectId: conv.projectId,
      actorId: entry.createdBy ?? conv.createdBy,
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
    await notifyConversationInvalidation(db, conv, audience);
  }
  return { ...created, createdAt: created.createdAt.toISOString() };
}

export async function lockConversation(
  db: DbExecutor,
  conversationID: string,
  contextID?: string,
): Promise<ConversationRow | undefined> {
  const [row] = await db
    .select(conversationFields)
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID))
    .for("update");
  if (!row) return undefined;
  return withResearchContext(db, row, contextID, true);
}

export async function findConversation(
  database: Database,
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  space?: NonTicketConversationSpace,
): Promise<ConversationRow | undefined> {
  return (
    await database.db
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
  const [row] = await database.db
    .select({
      ...conversationFields,
      activeCodingContextId: ticketConversation.activeCodingContextId,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID));
  if (!row) return undefined;
  return withResearchContext(database.db, row, contextID);
}

export async function readConversationEntries(
  database: Database,
  conversationID: string,
  contextID?: string,
): Promise<ConversationEntry[]> {
  const context = contextID ? await contextIn(database.db, conversationID, contextID) : undefined;
  const rows = await database.db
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

async function pruneArchivedContextsIn(
  db: DbExecutor,
  conversationID: string,
  activeCodingContextId: string | null | undefined,
  maxArchived = 10,
) {
  const archived = await db
    .select({ id: conversationContext.id })
    .from(conversationContext)
    .where(
      and(
        eq(conversationContext.conversationId, conversationID),
        isNotNull(conversationContext.archivedSession),
        ...(activeCodingContextId ? [ne(conversationContext.id, activeCodingContextId)] : []),
      ),
    )
    .orderBy(desc(conversationContext.ordinal), desc(conversationContext.id));
  if (archived.length <= maxArchived) return;
  const dropIds = archived.slice(maxArchived).map((r) => r.id);
  await db.delete(conversationContext).where(inArray(conversationContext.id, dropIds));
}

export async function contextIn(db: DbExecutor, conversationID: string, contextID: string) {
  const ctx = await loadContextById(db, conversationID, contextID);
  if (!ctx) throw new CommandError("not-found", "Conversation not found.");
  return {
    id: ctx.id,
    kind: ctx.kind,
    original: ctx.original,
    nativeSessionID: ctx.nativeSessionId,
    mode: ctx.mode,
  };
}

export async function contextsIn(db: DbExecutor, conversationID: string) {
  const contexts = (await loadContexts(db, conversationID)) ?? [];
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
  db: DbExecutor,
  conversationID: string,
  contextID?: string,
) {
  const [archive] = await db
    .select({ transcript: conversationContext.transcript })
    .from(conversationContext)
    .where(
      and(
        eq(conversationContext.conversationId, conversationID),
        contextID ? eq(conversationContext.id, contextID) : eq(conversationContext.original, true),
      ),
    )
    .limit(1);
  return archive?.transcript
    ? { transcript: archive.transcript as Record<string, unknown> }
    : undefined;
}

type ContextCommand = {
  conversationID: string;
  commandID: string;
  createdBy: string;
} & ({ kind: "research" } | { kind: "coding"; changeID: string; previousContextID: string | null });

export async function contextCommandIn(db: DbExecutor, command: ContextCommand) {
  const [previous] = await db
    .select()
    .from(conversationContext)
    .where(eq(conversationContext.commandId, command.commandID))
    .limit(1);
  if (!previous) return undefined;
  if (
    previous.conversationId !== command.conversationID ||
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

export async function insertContextIn(db: DbExecutor, context: ContextInsert) {
  const [row] = await db
    .select({
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      createdBy: ticketConversation.createdBy,
      activeCodingContextId: ticketConversation.activeCodingContextId,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, context.conversationID));
  if (!row) throw new CommandError("not-found", "Conversation not found.");
  const [latest] = await db
    .select({ ordinal: conversationContext.ordinal })
    .from(conversationContext)
    .where(eq(conversationContext.conversationId, context.conversationID))
    .orderBy(desc(conversationContext.ordinal))
    .limit(1);
  const coding = context.kind === "coding" ? context : undefined;
  await db.insert(conversationContext).values({
    id: context.id,
    conversationId: context.conversationID,
    commandId: context.commandID,
    kind: context.kind,
    mode: context.mode,
    ordinal: (latest?.ordinal ?? 0) + 1,
    title: context.title,
    createdBy: context.createdBy,
    changeId: coding?.changeID ?? null,
    nativeSessionId: coding?.nativeSessionID ?? null,
    previousContextId: coding?.previousContextID ?? null,
    original: coding?.original ?? false,
    archivedSession: coding?.archive?.session ?? null,
    transcript: (coding?.archive?.transcript as Record<string, unknown> | undefined) ?? null,
  });
  await pruneArchivedContextsIn(db, context.conversationID, row.activeCodingContextId);
  await db
    .update(ticketConversation)
    .set({ updatedAt: sql<Date>`now()` })
    .where(eq(ticketConversation.id, context.conversationID));
  await notifyConversationInvalidation(db, row);
}

export async function archiveContextIn(
  db: DbExecutor,
  conversationID: string,
  contextID: string,
  archive: { session: unknown; transcript: unknown },
) {
  const [row] = await db
    .select({
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      createdBy: ticketConversation.createdBy,
      activeCodingContextId: ticketConversation.activeCodingContextId,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID));
  if (!row) throw new CommandError("conflict", "Conversation context changed.");
  const [updated] = await db
    .update(conversationContext)
    .set({
      ...(archive.session !== undefined ? { archivedSession: archive.session } : {}),
      ...(archive.transcript !== undefined
        ? { transcript: (archive.transcript as Record<string, unknown> | null) ?? null }
        : {}),
    })
    .where(
      and(
        eq(conversationContext.id, contextID),
        eq(conversationContext.conversationId, conversationID),
      ),
    )
    .returning({ id: conversationContext.id });
  if (!updated) throw new CommandError("conflict", "Conversation context changed.");
  const retainedActiveId =
    row.activeCodingContextId === contextID ? null : row.activeCodingContextId;
  await pruneArchivedContextsIn(db, conversationID, retainedActiveId);
  await db
    .update(ticketConversation)
    .set({ updatedAt: sql<Date>`now()` })
    .where(eq(ticketConversation.id, conversationID));
  await notifyConversationInvalidation(db, row);
}

export async function activateCodingContextIn(
  db: DbExecutor,
  conversationID: string,
  contextID: string,
) {
  const [updated] = await db
    .update(ticketConversation)
    .set({ activeCodingContextId: contextID, updatedAt: sql<Date>`now()` })
    .where(eq(ticketConversation.id, conversationID))
    .returning({
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      createdBy: ticketConversation.createdBy,
    });
  if (updated) await notifyConversationInvalidation(db, updated);
}
