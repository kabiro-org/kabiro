import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { createDatabase, DbExecutor } from "#db/client";
import { resolveInboxItemsIn, upsertInboxItemsIn } from "#db/inbox";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import { conversationEntry, ticket, ticketConversation } from "#db/schema";
import {
  type ConversationMode,
  type ConversationSessionSummary,
  type sourceCitationInput,
  unansweredClarification,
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
  title: string;
  settledAt: Date | null;
  mode: ConversationMode;
  version: number;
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
  title: ticketConversation.title,
  settledAt: ticketConversation.settledAt,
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

const deriveSessionTitle = (raw: string): string => {
  const clean = raw
    .replace(/\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/[`*_#>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length <= 68 ? clean : `${clean.slice(0, 65).trimEnd()}…`;
};

const conversationScopeWhere = (
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  conversationID?: string,
) =>
  conversationID
    ? and(
        eq(ticketConversation.id, conversationID),
        eq(ticketConversation.projectId, projectID),
        ticketID
          ? eq(ticketConversation.ticketId, ticketID)
          : and(isNull(ticketConversation.ticketId), eq(ticketConversation.createdBy, userID)),
      )
    : and(
        eq(ticketConversation.projectId, projectID),
        ticketID
          ? eq(ticketConversation.ticketId, ticketID)
          : and(
              isNull(ticketConversation.ticketId),
              eq(ticketConversation.createdBy, userID),
              isNull(ticketConversation.settledAt),
            ),
      );
const notifyConv = (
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

export async function ensureConversationIn(
  db: DbExecutor,
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  options?: { conversationID?: string | undefined; createNew?: boolean | undefined },
): Promise<ConversationRow> {
  let hasImplementation = false;
  if (ticketID) {
    const [row] = await db
      .select({
        id: ticket.id,
        branchName: ticket.branchName,
        deliveryState: ticket.deliveryState,
      })
      .from(ticket)
      .where(
        and(
          eq(ticket.id, ticketID),
          eq(ticket.projectId, projectID),
          isNull(ticket.convertedToEpicId),
        ),
      );
    if (!row) throw new CommandError("not-found", "Ticket not found");
    hasImplementation = Boolean(row.branchName || row.deliveryState);
  }
  await projectAuthorityIn(db, userID, projectID);
  const selectOne = () =>
    db
      .select(conversationFields)
      .from(ticketConversation)
      .where(conversationScopeWhere(projectID, ticketID, userID, options?.conversationID))
      .orderBy(desc(ticketConversation.updatedAt))
      .limit(1);
  if (!options?.createNew || ticketID || options?.conversationID) {
    const [existing] = await selectOne();
    if (existing) return existing;
    if (options?.conversationID && !options.createNew)
      throw new CommandError("not-found", "Conversation session not found");
  }
  const [created] = await db
    .insert(ticketConversation)
    .values({
      id: options?.conversationID ?? crypto.randomUUID(),
      projectId: projectID,
      ticketId: ticketID ?? null,
      createdBy: userID,
      mode: hasImplementation ? "build" : "plan",
    })
    .onConflictDoNothing()
    .returning(conversationFields);
  if (created) {
    await notifyConv(db, { ...created, createdBy: userID });
    return created;
  }
  const [raced] = await selectOne();
  if (!raced) throw new Error("Conversation could not be created");
  return raced;
}

async function syncEntrySideEffects(
  db: DbExecutor,
  conversationID: string,
  conv: { projectId: string; ticketId: string | null; createdBy: string },
  entry: Omit<ConversationEntry, "id" | "ordinal" | "createdAt"> & { createdBy?: string },
  createdId: string,
  devOnly: boolean,
) {
  await bindAttachmentReferencesIn(db, {
    projectId: conv.projectId,
    actorId: entry.createdBy ?? conv.createdBy,
    content: entry.body,
    shared: conv.ticketId !== null,
  });
  const mentions = mentionedPeople(entry.body).filter((uid) => uid !== entry.createdBy);
  if (mentions.length)
    await upsertInboxItemsIn(db, {
      userIds: mentions,
      itemKey: `conversation-mention:${conversationID}:main`,
      kind: "conversation-mention",
      eventId: createdId,
      projectId: conv.projectId,
      ticketId: conv.ticketId,
      title: "Mentioned you in conversation",
      preview: entry.body,
      target: "conversation",
      targetId: conversationID,
      needsAction: false,
    });
  if (entry.kind === "question")
    await upsertInboxItemsIn(db, {
      userIds: [conv.createdBy],
      itemKey: `question:${createdId}`,
      kind: "question",
      eventId: createdId,
      projectId: conv.projectId,
      ticketId: conv.ticketId,
      title: "Answer the Agent’s question",
      preview: entry.body,
      target: "conversation",
      targetId: conversationID,
      needsAction: true,
    });
  else if (entry.kind === "answer" && entry.inReplyToEntryId)
    await resolveInboxItemsIn(db, { itemKey: `question:${entry.inReplyToEntryId}` });
  const audience = conv.ticketId === null ? conv.createdBy : devOnly ? "developer" : "shared";
  await notifyConv(db, conv, audience);
}

export async function appendConversationEntry(
  db: DbExecutor,
  conversationID: string,
  entry: Omit<ConversationEntry, "id" | "ordinal" | "createdAt"> & { createdBy?: string },
): Promise<ConversationEntry> {
  const [conv] = await db
    .select({
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      title: ticketConversation.title,
      settledAt: ticketConversation.settledAt,
      createdBy: ticketConversation.createdBy,
    })
    .from(ticketConversation)
    .where(eq(ticketConversation.id, conversationID));
  const ordinal = db
    .select({ next: sql<number>`COALESCE(MAX(${conversationEntry.ordinal}), 0) + 1` })
    .from(conversationEntry)
    .where(eq(conversationEntry.conversationId, conversationID));
  const devOnly = entry.payload?.["visibility"] === "developer";
  let created: typeof conversationEntry.$inferSelect | undefined;
  for (let attempt = 0; attempt < 8 && !created; attempt++) {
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
    created = row as typeof conversationEntry.$inferSelect | undefined;
  }
  if (!created) throw new Error("Conversation Entry could not be created");
  if (conv) {
    const nextTitle =
      !conv.title && entry.kind === "user-message" ? deriveSessionTitle(entry.body) : undefined;
    await db
      .update(ticketConversation)
      .set({
        updatedAt: new Date(),
        ...(nextTitle ? { title: nextTitle } : {}),
        ...(conv.settledAt && entry.kind === "user-message" ? { settledAt: null } : {}),
      })
      .where(eq(ticketConversation.id, conversationID));
    await syncEntrySideEffects(db, conversationID, conv, entry, created.id, devOnly);
  }
  return { ...created, createdAt: created.createdAt.toISOString() };
}

export const findConversation = async (
  database: Database,
  projectID: string,
  ticketID: string | undefined,
  userID: string,
  conversationID?: string,
): Promise<ConversationRow | undefined> =>
  (
    await database.db
      .select(conversationFields)
      .from(ticketConversation)
      .where(conversationScopeWhere(projectID, ticketID, userID, conversationID))
      .orderBy(desc(ticketConversation.updatedAt))
      .limit(1)
  )[0];

export async function listProjectConversations(
  database: Database,
  projectID: string,
  userID: string,
  isRunning: (conversationId: string) => boolean,
): Promise<ConversationSessionSummary[]> {
  await projectAuthorityIn(database.db, userID, projectID);
  const rows = await database.db
    .select({
      id: ticketConversation.id,
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      title: ticketConversation.title,
      settledAt: ticketConversation.settledAt,
      updatedAt: ticketConversation.updatedAt,
    })
    .from(ticketConversation)
    .where(
      and(
        eq(ticketConversation.projectId, projectID),
        isNull(ticketConversation.ticketId),
        eq(ticketConversation.createdBy, userID),
      ),
    )
    .orderBy(desc(ticketConversation.updatedAt))
    .limit(40);
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const ranked = database.db
    .select({
      id: conversationEntry.id,
      conversationId: conversationEntry.conversationId,
      ordinal: conversationEntry.ordinal,
      kind: conversationEntry.kind,
      body: conversationEntry.body,
      inReplyToEntryId: conversationEntry.inReplyToEntryId,
      rn: sql<number>`ROW_NUMBER() OVER (PARTITION BY ${conversationEntry.conversationId} ORDER BY ${conversationEntry.ordinal} DESC)`.as(
        "rn",
      ),
    })
    .from(conversationEntry)
    .where(inArray(conversationEntry.conversationId, ids))
    .as("ranked");
  const recentEntries = await database.db
    .select({
      id: ranked.id,
      conversationId: ranked.conversationId,
      ordinal: ranked.ordinal,
      kind: ranked.kind,
      body: ranked.body,
      inReplyToEntryId: ranked.inReplyToEntryId,
    })
    .from(ranked)
    .where(sql`${ranked.rn} <= 16`)
    .orderBy(desc(ranked.ordinal));
  const byConv = new Map<string, typeof recentEntries>();
  for (const entry of recentEntries) {
    const list = byConv.get(entry.conversationId);
    if (list) list.push(entry);
    else byConv.set(entry.conversationId, [entry]);
  }
  return rows.map((row): ConversationSessionSummary => {
    const list = (byConv.get(row.id) ?? []).toReversed();
    const last = list.at(-1);
    const firstUser = list.find((e) => e.kind === "user-message");
    const pending = unansweredClarification(list);
    return {
      id: row.id,
      projectId: row.projectId,
      title: row.title.trim() || (firstUser ? deriveSessionTitle(firstUser.body) : ""),
      preview: last?.body.replace(/\s+/g, " ").trim().slice(0, 140) ?? "",
      settledAt: row.settledAt ? row.settledAt.toISOString() : null,
      updatedAt: row.updatedAt.toISOString(),
      running: isRunning(row.id),
      needsReply: Boolean(pending),
    };
  });
}

export async function settleConversation(
  database: Database,
  projectID: string,
  conversationID: string,
  userID: string,
  settled: boolean,
): Promise<void> {
  await projectAuthorityIn(database.db, userID, projectID);
  const [updated] = await database.db
    .update(ticketConversation)
    .set({ settledAt: settled ? new Date() : null, updatedAt: new Date() })
    .where(
      and(
        eq(ticketConversation.id, conversationID),
        eq(ticketConversation.projectId, projectID),
        eq(ticketConversation.createdBy, userID),
        isNull(ticketConversation.ticketId),
      ),
    )
    .returning({
      id: ticketConversation.id,
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      createdBy: ticketConversation.createdBy,
    });
  if (!updated) throw new CommandError("not-found", "Session not found");
  await notifyConv(database.db, updated, userID);
}

export const readConversation = async (
  db: DbExecutor,
  conversationID: string,
): Promise<ConversationRow | undefined> =>
  (
    await db
      .select(conversationFields)
      .from(ticketConversation)
      .where(eq(ticketConversation.id, conversationID))
  )[0];

export async function readConversationEntries(
  database: Database,
  conversationID: string,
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
  const rows = await database.db
    .select({ ...entryFields, payload: payloadExpr })
    .from(conversationEntry)
    .where(eq(conversationEntry.conversationId, conversationID))
    .orderBy(sql`${conversationEntry.ordinal} DESC`)
    .limit(options?.limit ?? 200);
  return rows.toReversed().map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

export function shortTicketRef(ticketID: string): string {
  const clean = ticketID
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 6)
    .toUpperCase();
  return clean ? `TCK-${clean}` : "TCK";
}
