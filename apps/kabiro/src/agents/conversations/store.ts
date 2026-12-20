import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { createDatabase, DbExecutor } from "#db/client";
import { resolveInboxItemsIn, upsertInboxItemsIn } from "#db/inbox";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import {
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
export type WorkerGateKind = "needs-reply" | "ready-for-review" | "blocked" | "delivered";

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
const DEFAULT_CONTEXT_TITLES = [
  "New conversation",
  "New Coding conversation",
  "Original Coding conversation",
];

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

const loadContextById = async (db: DbExecutor, conversationID: string, contextID: string) =>
  (
    await db
      .select({
        id: conversationContext.id,
        kind: conversationContext.kind,
        original: conversationContext.original,
        nativeSessionId: conversationContext.nativeSessionId,
        mode: conversationContext.mode,
      })
      .from(conversationContext)
      .where(
        and(
          eq(conversationContext.conversationId, conversationID),
          eq(conversationContext.id, contextID),
        ),
      )
      .limit(1)
  )[0];

const loadConversationMeta = async (db: DbExecutor, conversationID: string) =>
  (
    await db
      .select({
        id: ticketConversation.id,
        projectId: ticketConversation.projectId,
        ticketId: ticketConversation.ticketId,
        createdBy: ticketConversation.createdBy,
        activeCodingContextId: ticketConversation.activeCodingContextId,
      })
      .from(ticketConversation)
      .where(eq(ticketConversation.id, conversationID))
  )[0];

async function withResearchContext(
  db: DbExecutor,
  conv: ConversationRow,
  contextID: string | undefined,
  researchOnly = false,
): Promise<ConversationRow | undefined> {
  if (!contextID) return conv;
  const ctx = await loadContextById(db, conv.id, contextID);
  if (!ctx) throw new CommandError("not-found", "Conversation not found.");
  if (researchOnly && ctx.kind !== "research") return undefined;
  return {
    ...conv,
    contextId: contextID,
    ...(ctx.kind === "research" ? { mode: ctx.mode, version: 1 } : {}),
  };
}

async function retryOrdinalInsert<T>(
  attemptInsert: () => Promise<T | undefined>,
): Promise<T | undefined> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const inserted = await attemptInsert();
    if (inserted) return inserted;
  }
  return undefined;
}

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
  const conv = await loadConversationMeta(db, conversationID);
  const ordinal = db
    .select({ next: sql<number>`COALESCE(MAX(${conversationEntry.ordinal}), 0) + 1` })
    .from(conversationEntry)
    .where(eq(conversationEntry.conversationId, conversationID));
  const devOnly = entry.payload?.["visibility"] === "developer";
  const created = await retryOrdinalInsert(async () => {
    const [row] = await db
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
      .onConflictDoNothing({
        target: [conversationEntry.conversationId, conversationEntry.ordinal],
      })
      .returning(entryFields);
    return row;
  });
  if (!created) throw new Error("Conversation Entry could not be created");
  if (entry.actor === "user" && entry.kind === "user-message") {
    const nextTitle = entry.body.replace(/\s+/g, " ").trim().slice(0, 80);
    if (nextTitle)
      await db
        .update(conversationContext)
        .set({ title: nextTitle })
        .where(
          and(
            eq(conversationContext.conversationId, conversationID),
            entry.contextId
              ? eq(conversationContext.id, entry.contextId)
              : eq(conversationContext.original, true),
            inArray(conversationContext.title, DEFAULT_CONTEXT_TITLES),
          ),
        );
  }
  if (conv) {
    await bindAttachmentReferencesIn(db, {
      projectId: conv.projectId,
      actorId: entry.createdBy ?? conv.createdBy,
      content: entry.body,
      shared: conv.ticketId !== null,
    });
    const mentionRecipients = mentionedPeople(entry.body).filter((uid) => uid !== entry.createdBy);
    if (mentionRecipients.length)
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
    if (entry.kind === "question")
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
    else if (entry.kind === "answer" && entry.inReplyToEntryId)
      await resolveInboxItemsIn(db, { itemKey: `question:${entry.inReplyToEntryId}` });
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
    .where(eq(ticketConversation.id, conversationID));
  return row ? withResearchContext(db, row, contextID, true) : undefined;
}

export const findConversation = async (
  database: Database,
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  space?: NonTicketConversationSpace,
): Promise<ConversationRow | undefined> =>
  (
    await database.db
      .select(conversationFields)
      .from(ticketConversation)
      .where(conversationScopeWhere(projectID, ticketID, userID, resolveSpace(ticketID, space)))
      .limit(1)
  )[0];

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
  return row ? withResearchContext(database.db, row, contextID) : undefined;
}

export async function readConversationEntries(
  database: Database,
  conversationID: string,
  contextID?: string,
  options?: { readonly stripContext?: boolean },
): Promise<ConversationEntry[]> {
  const context = contextID ? await contextIn(database.db, conversationID, contextID) : undefined;
  const fields = options?.stripContext
    ? {
        ...entryFields,
        payload: sql<
          typeof conversationEntry.$inferSelect.payload
        >`${conversationEntry.payload} - 'projectContext' - 'ticketContext'`,
      }
    : entryFields;
  const where = and(
    eq(conversationEntry.conversationId, conversationID),
    sql<boolean>`${conversationEntry.payload}->>'contextId' IS NOT DISTINCT FROM ${context?.original ? null : (contextID ?? null)}`,
  );
  const rows = await database.db
    .select(fields)
    .from(conversationEntry)
    .where(where)
    .orderBy(asc(conversationEntry.ordinal));
  return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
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
  return (
    await db
      .select({
        id: conversationContext.id,
        kind: conversationContext.kind,
        title: conversationContext.title,
        ordinal: conversationContext.ordinal,
        original: conversationContext.original,
        createdAt: conversationContext.createdAt,
      })
      .from(conversationContext)
      .where(eq(conversationContext.conversationId, conversationID))
      .orderBy(desc(conversationContext.ordinal))
  ).map((c) => ({
    id: c.id,
    kind: c.kind,
    title: c.title,
    ordinal: c.ordinal,
    original: c.original,
    createdAt: new Date(c.createdAt).toISOString(),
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

export async function contextCommandIn(
  db: DbExecutor,
  command: {
    conversationID: string;
    commandID: string;
    createdBy: string;
  } & (
    | { kind: "research" }
    | { kind: "coding"; changeID: string; previousContextID: string | null }
  ),
) {
  const [previous] = await db
    .select({
      id: conversationContext.id,
      conversationId: conversationContext.conversationId,
      createdBy: conversationContext.createdBy,
      kind: conversationContext.kind,
      changeId: conversationContext.changeId,
      previousContextId: conversationContext.previousContextId,
    })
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

async function finishContextMutation(
  db: DbExecutor,
  conversationID: string,
  row: { projectId: string; ticketId: string | null; createdBy: string },
  retainedActiveId: string | null | undefined,
) {
  const archived = await db
    .select({ id: conversationContext.id })
    .from(conversationContext)
    .where(
      and(
        eq(conversationContext.conversationId, conversationID),
        isNotNull(conversationContext.archivedSession),
        ...(retainedActiveId ? [ne(conversationContext.id, retainedActiveId)] : []),
      ),
    )
    .orderBy(desc(conversationContext.ordinal), desc(conversationContext.id));
  if (archived.length > 10)
    await db.delete(conversationContext).where(
      inArray(
        conversationContext.id,
        archived.slice(10).map((r) => r.id),
      ),
    );
  await db
    .update(ticketConversation)
    .set({ updatedAt: sql<Date>`now()` })
    .where(eq(ticketConversation.id, conversationID));
  await notifyConversationInvalidation(db, row);
}

export async function insertContextIn(
  db: DbExecutor,
  context: {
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
  ),
) {
  const row = await loadConversationMeta(db, context.conversationID);
  if (!row) throw new CommandError("not-found", "Conversation not found.");
  const coding = context.kind === "coding" ? context : undefined;
  const nextOrdinal = db
    .select({ next: sql<number>`COALESCE(MAX(${conversationContext.ordinal}), 0) + 1` })
    .from(conversationContext)
    .where(eq(conversationContext.conversationId, context.conversationID));
  const inserted = await retryOrdinalInsert(async () => {
    const [res] = await db
      .insert(conversationContext)
      .values({
        id: context.id,
        conversationId: context.conversationID,
        commandId: context.commandID,
        kind: context.kind,
        mode: context.mode,
        ordinal: sql<number>`(${nextOrdinal})`,
        title: context.title,
        createdBy: context.createdBy,
        changeId: coding?.changeID ?? null,
        nativeSessionId: coding?.nativeSessionID ?? null,
        previousContextId: coding?.previousContextID ?? null,
        original: coding?.original ?? false,
        archivedSession: coding?.archive?.session ?? null,
        transcript: (coding?.archive?.transcript as Record<string, unknown> | undefined) ?? null,
      })
      .onConflictDoNothing({
        target: [conversationContext.conversationId, conversationContext.ordinal],
      })
      .returning({ id: conversationContext.id });
    return res;
  });
  if (!inserted) throw new CommandError("conflict", "Conversation context could not be created.");
  await finishContextMutation(db, context.conversationID, row, row.activeCodingContextId);
}

export async function archiveContextIn(
  db: DbExecutor,
  conversationID: string,
  contextID: string,
  archive: { session: unknown; transcript: unknown },
) {
  const row = await loadConversationMeta(db, conversationID);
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
  await finishContextMutation(
    db,
    conversationID,
    row,
    row.activeCodingContextId === contextID ? null : row.activeCodingContextId,
  );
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

export function shortTicketRef(ticketID: string): string {
  const clean = ticketID
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 6)
    .toUpperCase();
  return clean ? `TCK-${clean}` : "TCK";
}

/** Persists an idempotent Chief-of-Staff broadcast message into the project's Orchestrator conversation(s). */
export async function broadcastWorkerGateIn(
  db: DbExecutor,
  input: {
    projectId: string;
    ticketId: string;
    gate: WorkerGateKind;
    gateKey: string;
    summary?: string | undefined;
    userId?: string | undefined;
  },
): Promise<void> {
  const [ticketRow] = await db
    .select({
      title: ticket.title,
      responsibleUserId: ticket.responsibleUserId,
      createdBy: ticket.createdBy,
    })
    .from(ticket)
    .where(and(eq(ticket.id, input.ticketId), eq(ticket.projectId, input.projectId)))
    .limit(1);
  const title = ticketRow?.title?.trim() || "Ticket";
  const detail = input.summary?.trim();
  const cleanDetail =
    detail && detail.toLowerCase() !== title.toLowerCase() && detail.length <= 160
      ? detail.replace(/[.!?]+$/, "")
      : undefined;
  const body = cleanDetail ? `${title}: ${cleanDetail}` : title;

  let conversations = await db
    .select({
      id: ticketConversation.id,
      mode: ticketConversation.mode,
      createdBy: ticketConversation.createdBy,
    })
    .from(ticketConversation)
    .where(
      and(
        eq(ticketConversation.projectId, input.projectId),
        isNull(ticketConversation.ticketId),
        eq(ticketConversation.space, "project"),
        ...(input.userId ? [eq(ticketConversation.createdBy, input.userId)] : []),
      ),
    );
  if (!conversations.length) {
    const fallbackUserId = input.userId ?? ticketRow?.responsibleUserId ?? ticketRow?.createdBy;
    if (fallbackUserId) {
      try {
        const ensured = await ensureConversationIn(
          db,
          input.projectId,
          undefined,
          fallbackUserId,
          "project",
        );
        conversations = [{ id: ensured.id, mode: ensured.mode, createdBy: fallbackUserId }];
      } catch {}
    }
  }
  const workerBroadcast = {
    ticketId: input.ticketId,
    gate: input.gate,
    gateKey: input.gateKey,
    summary: cleanDetail ?? title,
  };
  for (const conv of conversations) {
    const existing = await db
      .select({ id: conversationEntry.id })
      .from(conversationEntry)
      .where(
        and(
          eq(conversationEntry.conversationId, conv.id),
          eq(
            sql<string>`${conversationEntry.payload}->'workerBroadcast'->>'gateKey'`,
            input.gateKey,
          ),
        ),
      )
      .limit(1);
    if (existing.length) continue;
    await appendConversationEntry(db, conv.id, {
      kind: "agent-message",
      actor: "project-agent",
      mode: conv.mode,
      body,
      payload: { workerBroadcast },
      citations: [],
      inReplyToEntryId: null,
      requirementRevisionId: null,
    });
  }
}

export async function broadcastWorkerGateForChangeIn(
  db: DbExecutor,
  input: {
    changeId: string;
    gate: WorkerGateKind;
    gateKey: string;
    summary?: string | undefined;
  },
): Promise<void> {
  const [row] = await db
    .select({ projectId: change.projectId, ticketId: change.ticketId })
    .from(change)
    .where(eq(change.id, input.changeId))
    .limit(1);
  if (row)
    await broadcastWorkerGateIn(db, {
      projectId: row.projectId,
      ticketId: row.ticketId,
      gate: input.gate,
      gateKey: input.gateKey,
      summary: input.summary,
    });
}
