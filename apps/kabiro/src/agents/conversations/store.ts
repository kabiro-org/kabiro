import { and, desc, eq, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { bindAttachmentReferencesIn } from "#db/attachment-binding";
import type { createDatabase, DbExecutor } from "#db/client";
import { resolveInboxItemsIn, upsertInboxItemsIn } from "#db/inbox";
import { conversationInvalidationEvents, notifyInvalidation } from "#db/invalidation";
import {
  authUser,
  conversationEntry,
  projectMembership,
  reviewFeedback,
  reviewFeedbackMessage,
  ticket,
  ticketConversation,
} from "#db/schema";
import {
  type ConversationMode,
  type ConversationParticipant,
  type ConversationSessionSummary,
  type sourceCitationInput,
  unansweredClarification,
} from "#domain/conversation";
import type { JsonObject } from "#domain/schema-primitives";
import { mentionedPeople } from "#domain/ticket";
import { projectAuthorityIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import { activeRuns } from "../active-runs";

type Database = ReturnType<typeof createDatabase>;

export type ConversationRow = {
  id: string;
  projectId: string;
  ticketId: string | null;
  title: string;
  settledAt: Date | null;
  mode: ConversationMode;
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
  createdAt: string;
};

const conversationFields = {
  id: ticketConversation.id,
  projectId: ticketConversation.projectId,
  ticketId: ticketConversation.ticketId,
  title: ticketConversation.title,
  settledAt: ticketConversation.settledAt,
  mode: ticketConversation.mode,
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
      })
      .from(ticket)
      .where(
        and(eq(ticket.id, ticketID), eq(ticket.projectId, projectID), isNull(ticket.trashedAt)),
      );
    if (!row) throw new CommandError("not-found", "Ticket not found");
    hasImplementation = Boolean(row.branchName);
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
  else if (entry.actor === "user" && (entry.kind === "user-message" || entry.kind === "answer"))
    await resolveInboxItemsIn(db, { targetId: conversationID, kind: "question" });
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
  const devOnly = entry.payload?.["visibility"] === "developer";
  const insertOnce = () =>
    db
      .insert(conversationEntry)
      .values({
        id: crypto.randomUUID(),
        conversationId: conversationID,
        ordinal: sql<number>`(SELECT COALESCE(MAX(ordinal), 0) + 1 FROM kabiro.conversation_entry WHERE conversation_id = ${conversationID})`,
        kind: entry.kind,
        actor: entry.actor,
        mode: entry.mode,
        body: entry.body,
        payload: entry.payload,
        citations: entry.citations,
        inReplyToEntryId: entry.inReplyToEntryId,
      })
      .onConflictDoNothing({
        target: [conversationEntry.conversationId, conversationEntry.ordinal],
      })
      .returning(entryFields);
  let saved: Awaited<ReturnType<typeof insertOnce>>[number] | undefined;
  for (let attempt = 0; attempt < 8 && !saved; attempt++) [saved] = await insertOnce();
  if (!saved) throw new Error("Conversation Entry could not be created");
  const createdEntry = saved;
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
    await syncEntrySideEffects(db, conversationID, conv, entry, createdEntry.id, devOnly);
  }
  return { ...createdEntry, createdAt: createdEntry.createdAt.toISOString() };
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
  cursor?: { beforeUpdatedAt?: string | undefined; beforeId?: string | undefined },
): Promise<{
  sessions: ConversationSessionSummary[];
  hasMore: boolean;
  olderCursor?: { beforeUpdatedAt: string; beforeId: string } | undefined;
}> {
  await projectAuthorityIn(database.db, userID, projectID);
  const rows = await database.db
    .select({
      id: ticketConversation.id,
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      title: ticketConversation.title,
      settledAt: ticketConversation.settledAt,
      updatedAt: ticketConversation.updatedAt,
      cursorUpdatedAt: sql<string>`to_char(${ticketConversation.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(ticketConversation)
    .where(
      and(
        eq(ticketConversation.projectId, projectID),
        isNull(ticketConversation.ticketId),
        eq(ticketConversation.createdBy, userID),
        cursor?.beforeUpdatedAt
          ? or(
              lt(ticketConversation.updatedAt, sql`${cursor.beforeUpdatedAt}::timestamptz`),
              cursor.beforeId
                ? and(
                    eq(ticketConversation.updatedAt, sql`${cursor.beforeUpdatedAt}::timestamptz`),
                    lt(ticketConversation.id, cursor.beforeId),
                  )
                : undefined,
            )
          : undefined,
      ),
    )
    .orderBy(desc(ticketConversation.updatedAt), desc(ticketConversation.id))
    .limit(41);
  const hasMore = rows.length > 40;
  rows.splice(40);
  if (!rows.length) return { sessions: [], hasMore: false };
  const ids = rows.map((r) => r.id);
  const lateralEntries = database.db
    .select({
      id: conversationEntry.id,
      conversationId: conversationEntry.conversationId,
      ordinal: conversationEntry.ordinal,
      kind: conversationEntry.kind,
      body: sql<string>`left(${conversationEntry.body}, 240)`.as("body"),
      inReplyToEntryId: conversationEntry.inReplyToEntryId,
    })
    .from(conversationEntry)
    .where(eq(conversationEntry.conversationId, ticketConversation.id))
    .orderBy(desc(conversationEntry.ordinal))
    .limit(16)
    .as("recent_entry");
  const recentEntries = await database.db
    .select({
      id: lateralEntries.id,
      conversationId: lateralEntries.conversationId,
      ordinal: lateralEntries.ordinal,
      kind: lateralEntries.kind,
      body: lateralEntries.body,
      inReplyToEntryId: lateralEntries.inReplyToEntryId,
    })
    .from(ticketConversation)
    .innerJoinLateral(lateralEntries, sql`true`)
    .where(inArray(ticketConversation.id, ids))
    .orderBy(desc(lateralEntries.ordinal));
  const byConv = new Map<string, typeof recentEntries>();
  for (const entry of recentEntries) {
    const list = byConv.get(entry.conversationId);
    if (list) list.push(entry);
    else byConv.set(entry.conversationId, [entry]);
  }
  const last = rows.at(-1);
  return {
    hasMore,
    olderCursor: last ? { beforeUpdatedAt: last.cursorUpdatedAt, beforeId: last.id } : undefined,
    sessions: rows.map((row): ConversationSessionSummary => {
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
    }),
  };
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
  if (settled)
    await resolveInboxItemsIn(database.db, { targetId: conversationID, kind: "question" });
  await notifyConv(database.db, updated, userID);
}

const DEFAULT_STALE_CONVERSATION_DAYS = 14;

export async function settleStaleConversations(
  database: Database,
  maxIdleDays = DEFAULT_STALE_CONVERSATION_DAYS,
): Promise<number> {
  if (typeof database?.db?.update !== "function") return 0;
  const activeIds = activeRuns
    .all()
    .map((r) => r.conversationId)
    .filter((id): id is string => Boolean(id));
  const cutoff = new Date(Date.now() - maxIdleDays * 24 * 60 * 60_000);
  const settled = await database.db
    .update(ticketConversation)
    .set({ settledAt: sql`now()` })
    .where(
      and(
        isNull(ticketConversation.ticketId),
        isNull(ticketConversation.settledAt),
        lt(ticketConversation.updatedAt, cutoff),
        ...(activeIds.length ? [notInArray(ticketConversation.id, activeIds)] : []),
      ),
    )
    .returning({ id: ticketConversation.id });
  return settled.length;
}

export async function readTicketParticipants(
  database: Database,
  projectID: string,
  ticketID: string,
): Promise<{ participants: ConversationParticipant[]; memberCount: number }> {
  const [[tk], fbRows, msgRows, [countRow]] = await Promise.all([
    database.db
      .select({
        createdBy: ticket.createdBy,
        responsibleUserId: ticket.responsibleUserId,
        requirementApprovedBy: ticket.requirementApprovedBy,
        deliveryApproval: ticket.deliveryApproval,
      })
      .from(ticket)
      .where(and(eq(ticket.id, ticketID), eq(ticket.projectId, projectID)))
      .limit(1),
    database.db
      .select({ authorId: reviewFeedback.authorId })
      .from(reviewFeedback)
      .where(eq(reviewFeedback.ticketId, ticketID))
      .limit(20),
    database.db
      .select({ authorId: reviewFeedbackMessage.authorId })
      .from(reviewFeedbackMessage)
      .innerJoin(reviewFeedback, eq(reviewFeedback.id, reviewFeedbackMessage.feedbackId))
      .where(eq(reviewFeedback.ticketId, ticketID))
      .limit(30),
    database.db
      .select({ count: sql<number>`count(*)::int` })
      .from(projectMembership)
      .where(eq(projectMembership.projectId, projectID)),
  ]);
  const ids = [
    ...new Set(
      [
        tk?.responsibleUserId,
        tk?.createdBy,
        tk?.requirementApprovedBy,
        tk?.deliveryApproval?.approvedBy,
        ...fbRows.map((r) => r.authorId),
        ...msgRows.map((r) => r.authorId),
      ].filter((id): id is string => Boolean(id)),
    ),
  ].slice(0, 8);
  const users = ids.length
    ? await database.db
        .select({ id: authUser.id, name: authUser.name, image: authUser.image })
        .from(authUser)
        .where(inArray(authUser.id, ids))
    : [];
  const byId = new Map(users.map((u) => [u.id, u]));
  const participants = ids.flatMap((id) => {
    const u = byId.get(id);
    return u ? [{ id: u.id, name: u.name, ...(u.image ? { image: u.image } : {}) }] : [];
  });
  return { participants, memberCount: Number(countRow?.count ?? participants.length) };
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
  options?: {
    readonly limit?: number;
    readonly afterOrdinal?: number | undefined;
    readonly beforeOrdinal?: number | undefined;
  },
): Promise<ConversationEntry[]> {
  const rows = await database.db
    .select(entryFields)
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, conversationID),
        options?.afterOrdinal !== undefined
          ? sql`${conversationEntry.ordinal} > ${options.afterOrdinal}`
          : undefined,
        options?.beforeOrdinal !== undefined
          ? lt(conversationEntry.ordinal, options.beforeOrdinal)
          : undefined,
      ),
    )
    .orderBy(
      options?.afterOrdinal !== undefined
        ? conversationEntry.ordinal
        : desc(conversationEntry.ordinal),
    )
    .limit(options?.limit ?? 200);
  return (options?.afterOrdinal !== undefined ? rows : rows.toReversed()).map((row) => ({
    ...row,
    createdAt: row.createdAt.toISOString(),
  }));
}

export function shortTicketRef(ticketID: string): string {
  const clean = ticketID
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(0, 6)
    .toUpperCase();
  return clean ? `TCK-${clean}` : "TCK";
}
