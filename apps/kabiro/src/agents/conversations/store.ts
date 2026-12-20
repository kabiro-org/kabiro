import { and, eq, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { createDatabase, DbExecutor } from "#db/client";
import { resolveInboxItemsIn, upsertInboxItemsIn } from "#db/inbox";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { change, conversationEntry, ticket, ticketConversation } from "#db/schema";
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

const loadConversationMeta = async (db: DbExecutor, conversationID: string) =>
  (
    await db
      .select({
        id: ticketConversation.id,
        projectId: ticketConversation.projectId,
        ticketId: ticketConversation.ticketId,
        createdBy: ticketConversation.createdBy,
      })
      .from(ticketConversation)
      .where(eq(ticketConversation.id, conversationID))
  )[0];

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
  const selectOne = () =>
    db
      .select(conversationFields)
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
    .returning(conversationFields);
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
        payload: entry.payload,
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
        itemKey: `conversation-mention:${conversationID}:main`,
        kind: "conversation-mention",
        eventId: created.id,
        projectId: conv.projectId,
        ticketId: conv.ticketId,
        title: "Mentioned you in conversation",
        preview: entry.body,
        target: "conversation",
        targetId: conversationID,
        contextId: null,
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
        contextId: null,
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
): Promise<ConversationRow | undefined> {
  const [row] = await db
    .select(conversationFields)
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID));
  return row;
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
): Promise<ConversationRow | undefined> {
  const [row] = await database.db
    .select(conversationFields)
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID));
  return row;
}

export async function readConversationEntries(
  database: Database,
  conversationID: string,
  _contextID?: string,
  options?: { readonly stripContext?: boolean; readonly limit?: number },
): Promise<ConversationEntry[]> {
  const payloadExpr = options?.stripContext
    ? sql<
        typeof conversationEntry.$inferSelect.payload
      >`${conversationEntry.payload} - 'projectContext' - 'ticketContext'`
    : sql<typeof conversationEntry.$inferSelect.payload>`CASE
        WHEN ${conversationEntry.ordinal} = (SELECT MAX(e.ordinal) FROM kabiro.conversation_entry e WHERE e.conversation_id = ${conversationID})
        THEN ${conversationEntry.payload}
        ELSE ${conversationEntry.payload} - 'projectContext' - 'ticketContext'
      END`;
  const limit = options?.limit ?? 200;
  const rows = await database.db
    .select({ ...entryFields, payload: payloadExpr })
    .from(conversationEntry)
    .where(eq(conversationEntry.conversationId, conversationID))
    .orderBy(sql`${conversationEntry.ordinal} DESC`)
    .limit(limit);
  return rows.toReversed().map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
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
