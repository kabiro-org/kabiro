import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import type { createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  authUser,
  change,
  conversationEntry,
  monitoringIncident,
  reviewFeedback,
  ticket,
  ticketConversation,
} from "#db/schema";
import { type AttentionCapability, mentionedPeople } from "#domain/ticket";
import { plainFailureMessage } from "../../shared/command-error";
import type { InboxItem, InboxItemKind } from "./contracts";

export type InboxDatabase = ReturnType<typeof createDatabase>;
export type InboxTransactionDB = ReturnType<typeof drizzleTransaction>;
export type ProjectScope = { id: string; name: string; develop: boolean; manage: boolean };
export type InboxTicket = {
  id: string;
  projectId: string;
  title: string;
  responsibleId: string | null;
  following: boolean;
  state: string;
};
export type AttentionSource = {
  id: string;
  kind: InboxItemKind;
  eventId: string;
  projectId: string;
  ticketId: string | null;
  title: string;
  preview: string;
  createdAt: Date | string;
  updates?: number;
  target: InboxItem["target"];
  targetId?: string | null;
  contextId?: string | null;
  conversationSpace?: "project" | "system" | "agents" | null;
  capability: AttentionCapability;
  addressedTo?: string | null;
  authorID?: string | null;
};
export type InboxQueryContext = {
  db: InboxTransactionDB;
  userID: string;
  projectIDs: string[];
  followedIDs: string[];
  scopes: Map<string, ProjectScope>;
  tickets: Map<string, InboxTicket>;
};

export const LIMIT = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZOD_MSG =
  "Kabiro encountered an unexpected validation response from the runtime or cluster. Check the installation status before retrying.";
export const ACTIVE_TURN_STATES = ["pending", "dispatching", "running"] as const;
export const CLOSED_TICKET_STATES = ["done", "cancelled"] as const;

export const uuidList = (ids: string[]) =>
  ids.length
    ? sql`ARRAY[${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}]`
    : sql`ARRAY[]::uuid[]`;

const plain = (message: string) => {
  const s = message.trim();
  const i = s.indexOf("[{");
  if (i !== -1 && s.endsWith("]")) {
    try {
      const p: unknown = JSON.parse(s.slice(i));
      if (
        Array.isArray(p) &&
        p.length > 0 &&
        p.every((x) => x && typeof x === "object" && "code" in x && "path" in x && "message" in x)
      ) {
        const pre = s.slice(0, i).trim();
        return plainFailureMessage(pre ? `${pre} ${ZOD_MSG}` : ZOD_MSG);
      }
    } catch {
      /* Preserve non-Zod message. */
    }
  }
  return plainFailureMessage(message);
};

export const scopeIDs = (scopes: Map<string, ProjectScope>, cap: "develop" | "manage") =>
  [...scopes.values()].filter((s) => s[cap]).map((s) => s.id);

export const liveTicket = () => and(isNull(ticket.trashedAt), isNull(ticket.convertedToEpicId));
export const openTicket = () =>
  and(liveTicket(), notInArray(ticket.state, [...CLOSED_TICKET_STATES]));
const recentTicket = (only?: ParsedInboxItemId) =>
  only
    ? liveTicket()
    : and(
        liveTicket(),
        or(
          notInArray(ticket.state, [...CLOSED_TICKET_STATES]),
          gte(ticket.updatedAt, new Date(Date.now() - 30 * 86_400_000)),
        ),
      );

const SIMPLE_ACTIVITY = ["feedback", "responsibility", "input"] as const;
const ACTION_PREFIXES = [
  "change",
  "recheck",
  "question",
  "requirement",
  "design",
  "turn",
  "delivery",
  "review",
  "verification",
] as const;

export type ParsedInboxItemId =
  | {
      readonly prefix: "conversation" | "coding";
      readonly entityId: string;
      readonly contextKey: string;
      readonly needsAction: false;
    }
  | {
      readonly prefix: (typeof SIMPLE_ACTIVITY)[number];
      readonly entityId: string;
      readonly needsAction: false;
    }
  | {
      readonly prefix: (typeof ACTION_PREFIXES)[number];
      readonly entityId: string;
      readonly needsAction: true;
    };

export function parseInboxItemId(itemId: string): ParsedInboxItemId | null {
  const [prefix, entityId, ...rest] = itemId.split(":");
  if (!prefix || !entityId || !UUID_RE.test(entityId)) return null;
  if (prefix === "conversation" || prefix === "coding") {
    const contextKey = rest.join(":");
    return contextKey === "original" || UUID_RE.test(contextKey)
      ? { prefix, entityId, contextKey, needsAction: false }
      : null;
  }
  if (rest.length > 0) return null;
  const simple = SIMPLE_ACTIVITY.find((p) => p === prefix);
  if (simple) return { prefix: simple, entityId, needsAction: false };
  const action = ACTION_PREFIXES.find((p) => p === prefix);
  return action ? { prefix: action, entityId, needsAction: true } : null;
}

export async function discussionTicketId(
  db: InboxTransactionDB,
  p: ParsedInboxItemId,
): Promise<string | null> {
  if (p.prefix === "conversation") {
    const [row] = await db
      .select({ id: ticketConversation.ticketId })
      .from(ticketConversation)
      .where(eq(ticketConversation.id, p.entityId))
      .limit(1);
    return row?.id ?? null;
  }
  if (p.prefix === "coding") {
    const [row] = await db
      .select({ id: change.ticketId })
      .from(change)
      .where(eq(change.id, p.entityId))
      .limit(1);
    return row?.id ?? null;
  }
  if (p.prefix === "feedback") {
    const [row] = await db
      .select({ id: change.ticketId })
      .from(reviewFeedback)
      .innerJoin(change, eq(change.id, reviewFeedback.changeId))
      .where(eq(reviewFeedback.id, p.entityId))
      .limit(1);
    return row?.id ?? null;
  }
  return null;
}

export const matchesOnly = (
  only: ParsedInboxItemId | undefined,
  prefixes: readonly ParsedInboxItemId["prefix"][],
) => !only || prefixes.includes(only.prefix);

export const parseSpace = (space: unknown): "project" | "system" | "agents" | null =>
  space === "project" || space === "system" || space === "agents" ? space : null;

export const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const str = (value: unknown): string | null => (typeof value === "string" ? value : null);

function isMentioned(userID: string, text: string, storedMentions?: readonly string[] | null) {
  return Boolean(storedMentions?.includes(userID)) || mentionedPeople(text).includes(userID);
}

const followedOrMentioned = (
  ctx: InboxQueryContext,
  mentionedColumn:
    | typeof conversationEntry.mentionedUserIds
    | typeof agentTurn.mentionedUserIds
    | typeof reviewFeedback.mentionedUserIds,
) =>
  or(
    ctx.followedIDs.length ? inArray(ticket.id, ctx.followedIDs) : undefined,
    sql`${mentionedColumn} @> ARRAY[${ctx.userID}]::uuid[]`,
  );

const ACTION_META: Record<
  (typeof ACTION_PREFIXES)[number],
  { title: string; defaultPreview: string; target: InboxItem["target"]; plain?: boolean }
> = {
  question: { title: "Answer the Agent’s question", defaultPreview: "", target: "conversation" },
  requirement: {
    title: "Confirm proposed requirements",
    defaultPreview: "",
    target: "conversation",
  },
  design: {
    title: "Review the technical design",
    defaultPreview:
      "Technical planning is complete. Review the design before approving implementation.",
    target: "ticket",
  },
  turn: {
    title: "Agent work needs attention",
    defaultPreview: "Work stopped without a confirmed result. Inspect before retrying.",
    target: "conversation",
    plain: true,
  },
  change: {
    title: "Implementation is blocked",
    defaultPreview: "Implementation failed. Inspect the Ticket before retrying.",
    target: "ticket",
    plain: true,
  },
  recheck: {
    title: "Recheck implemented feedback",
    defaultPreview:
      "The Agent reports this Thread implemented. Inspect the result and resolve it or request changes.",
    target: "review",
  },
  delivery: {
    title: "Review and approve Delivery",
    defaultPreview:
      "Verification and independent review passed. Inspect the exact candidate before Delivery.",
    target: "ticket",
  },
  review: {
    title: "Independent review needs attention",
    defaultPreview: "Independent review is incomplete. Inspect its evidence before retrying.",
    target: "ticket",
  },
  verification: {
    title: "Verification needs attention",
    defaultPreview:
      "Verification failed after the correction attempt. Inspect the checks before continuing.",
    target: "ticket",
  },
};

export const makeAction = (
  kind: (typeof ACTION_PREFIXES)[number],
  fields: {
    id: string;
    eventId?: string;
    projectId: string;
    ticketId: string | null;
    preview?: string | null;
    createdAt: Date | string;
    capability?: AttentionCapability;
    targetId?: string | null;
    contextId?: string | null;
    conversationSpace?: "project" | "system" | "agents" | null;
    addressedTo?: string | null;
    authorID?: string | null;
  },
): AttentionSource => {
  const meta = ACTION_META[kind];
  const rawPreview = fields.preview ?? meta.defaultPreview;
  return {
    id: `${kind}:${fields.id}`,
    kind,
    eventId: fields.eventId ?? fields.id,
    projectId: fields.projectId,
    ticketId: fields.ticketId,
    title: meta.title,
    preview: meta.plain ? plain(rawPreview) : rawPreview,
    createdAt: fields.createdAt,
    target: meta.target,
    capability: fields.capability ?? "develop",
    ...(fields.targetId != null ? { targetId: fields.targetId } : {}),
    ...(meta.target === "conversation"
      ? {
          contextId: fields.contextId ?? null,
          conversationSpace: fields.conversationSpace ?? null,
          addressedTo: fields.addressedTo ?? null,
        }
      : {}),
    ...(fields.authorID != null ? { authorID: fields.authorID } : {}),
  };
};

// --- Activity collectors (typed Drizzle + TS grouping & mention matching) ---

async function collectConversationActivity(
  ctx: InboxQueryContext,
  devSet: ReadonlySet<string>,
  followedSet: ReadonlySet<string>,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await ctx.db
    .select({
      conversationId: conversationEntry.conversationId,
      entryId: conversationEntry.id,
      ordinal: conversationEntry.ordinal,
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      body: conversationEntry.body,
      payload: conversationEntry.payload,
      mentionedUserIds: conversationEntry.mentionedUserIds,
      createdAt: conversationEntry.createdAt,
    })
    .from(conversationEntry)
    .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
    .innerJoin(ticket, eq(ticket.id, ticketConversation.ticketId))
    .where(
      and(
        inArray(ticketConversation.projectId, ctx.projectIDs),
        only ? eq(ticketConversation.id, only.entityId) : undefined,
        recentTicket(only),
        followedOrMentioned(ctx, conversationEntry.mentionedUserIds),
        eq(conversationEntry.actor, "user"),
        inArray(conversationEntry.kind, ["user-message", "answer"]),
        ne(conversationEntry.createdBy, ctx.userID),
      ),
    )
    .orderBy(desc(conversationEntry.createdAt), desc(conversationEntry.ordinal))
    .limit(LIMIT * 4);

  const grouped = new Map<
    string,
    { latest: (typeof rows)[number]; contextId: string | null; updates: number; mentioned: boolean }
  >();
  for (const row of rows) {
    const payload = asRecord(row.payload);
    if (payload["visibility"] === "developer" && !devSet.has(row.projectId)) continue;
    const contextId = str(payload["contextId"]);
    const contextKey = contextId ?? "original";
    if (only && "contextKey" in only && contextKey !== only.contextKey) continue;
    const following = Boolean(row.ticketId && followedSet.has(row.ticketId));
    const mentioned = isMentioned(ctx.userID, row.body, row.mentionedUserIds);
    if (!following && !mentioned) continue;
    const key = `conversation:${row.conversationId}:${contextKey}`;
    const existing = grouped.get(key);
    if (!existing) grouped.set(key, { latest: row, contextId, updates: 1, mentioned });
    else existing.updates++;
  }
  return [...grouped.entries()].slice(0, LIMIT).map(([id, g]) => ({
    id,
    kind: g.mentioned ? "conversation-mention" : "conversation",
    eventId: g.latest.entryId,
    projectId: g.latest.projectId,
    ticketId: g.latest.ticketId,
    title: g.mentioned ? "You were mentioned in Ticket chat" : "New Ticket discussion",
    preview: g.latest.body,
    createdAt: g.latest.createdAt,
    updates: g.updates,
    target: "conversation",
    targetId: g.latest.entryId,
    contextId: g.contextId,
    capability: "contribute",
  }));
}

async function collectCodingActivity(
  ctx: InboxQueryContext,
  devIDs: string[],
  followedSet: ReadonlySet<string>,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await ctx.db
    .select({
      changeId: agentTurn.changeId,
      turnId: agentTurn.id,
      projectId: agentTurn.projectId,
      ticketId: agentTurn.ticketId,
      input: agentTurn.input,
      mentionedUserIds: agentTurn.mentionedUserIds,
      createdAt: agentTurn.createdAt,
      promptId: agentTurn.codingPromptId,
    })
    .from(agentTurn)
    .innerJoin(ticket, eq(ticket.id, agentTurn.ticketId))
    .where(
      and(
        inArray(agentTurn.projectId, devIDs),
        isNotNull(agentTurn.changeId),
        isNotNull(agentTurn.codingPromptId),
        only ? eq(agentTurn.changeId, only.entityId) : undefined,
        recentTicket(only),
        followedOrMentioned(ctx, agentTurn.mentionedUserIds),
        ne(agentTurn.createdBy, ctx.userID),
      ),
    )
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(LIMIT * 4);

  const grouped = new Map<
    string,
    {
      latest: (typeof rows)[number];
      text: string;
      contextId: string | null;
      updates: number;
      mentioned: boolean;
    }
  >();
  for (const row of rows) {
    const inp = asRecord(row.input);
    if (inp["kind"] !== "change-prompt" || !row.changeId) continue;
    const text = str(inp["text"]) ?? "";
    const contextId = str(inp["contextId"]);
    const contextKey = contextId ?? "original";
    if (only && "contextKey" in only && contextKey !== only.contextKey) continue;
    const following = Boolean(row.ticketId && followedSet.has(row.ticketId));
    const mentioned = isMentioned(ctx.userID, text, row.mentionedUserIds);
    if (!following && !mentioned) continue;
    const key = `coding:${row.changeId}:${contextKey}`;
    const existing = grouped.get(key);
    if (!existing) grouped.set(key, { latest: row, text, contextId, updates: 1, mentioned });
    else existing.updates++;
  }
  return [...grouped.entries()].slice(0, LIMIT).map(([id, g]) => ({
    id,
    kind: g.mentioned ? "coding-mention" : "coding",
    eventId: g.latest.turnId,
    projectId: g.latest.projectId,
    ticketId: g.latest.ticketId,
    title: g.mentioned ? "You were mentioned in Coding" : "New Coding discussion",
    preview: g.text,
    createdAt: g.latest.createdAt,
    updates: g.updates,
    target: "coding",
    targetId: g.latest.promptId,
    contextId: g.contextId,
    capability: "develop",
  }));
}

async function collectFeedbackActivity(
  ctx: InboxQueryContext,
  followedSet: ReadonlySet<string>,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await ctx.db
    .select({
      id: reviewFeedback.id,
      messages: reviewFeedback.messages,
      projectId: change.projectId,
      ticketId: change.ticketId,
    })
    .from(reviewFeedback)
    .innerJoin(change, eq(change.id, reviewFeedback.changeId))
    .innerJoin(ticket, eq(ticket.id, change.ticketId))
    .where(
      and(
        inArray(change.projectId, ctx.projectIDs),
        only ? eq(reviewFeedback.id, only.entityId) : undefined,
        recentTicket(only),
        followedOrMentioned(ctx, reviewFeedback.mentionedUserIds),
      ),
    )
    .orderBy(desc(reviewFeedback.createdAt), desc(reviewFeedback.id))
    .limit(LIMIT * 4);

  const out: AttentionSource[] = [];
  for (const row of rows) {
    const following = followedSet.has(row.ticketId);
    const matching = (row.messages ?? [])
      .filter(
        (m) =>
          m.authorId !== ctx.userID && (following || mentionedPeople(m.body).includes(ctx.userID)),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    const latest = matching[0];
    if (!latest) continue;
    const mentioned = mentionedPeople(latest.body).includes(ctx.userID);
    out.push({
      id: `feedback:${row.id}`,
      kind: mentioned ? "feedback-mention" : "feedback",
      eventId: latest.id,
      projectId: row.projectId,
      ticketId: row.ticketId,
      title: mentioned ? "You were mentioned in review" : "New review discussion",
      preview: latest.body,
      createdAt: latest.createdAt,
      updates: matching.length,
      target: "review",
      targetId: row.id,
      capability: "contribute",
    });
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, LIMIT);
}

async function collectResponsibilityActivity(
  ctx: InboxQueryContext,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await ctx.db
    .select({
      id: ticket.id,
      projectId: ticket.projectId,
      event: ticket.responsibilityEvent,
    })
    .from(ticket)
    .where(
      and(
        inArray(ticket.projectId, ctx.projectIDs),
        only ? eq(ticket.id, only.entityId) : undefined,
        recentTicket(only),
        isNotNull(ticket.responsibilityEvent),
      ),
    );
  const matching = rows.filter((r): r is typeof r & { event: NonNullable<typeof r.event> } =>
    Boolean(r.event && r.event.userId === ctx.userID && r.event.actorId !== ctx.userID),
  );
  if (!matching.length) return [];
  const actorIds = [...new Set(matching.map((r) => r.event.actorId))];
  const actors = new Map(
    (
      await ctx.db
        .select({ id: authUser.id, name: authUser.name })
        .from(authUser)
        .where(inArray(authUser.id, actorIds))
    ).map((u) => [u.id, u.name]),
  );
  return matching
    .sort((a, b) => b.event.createdAt.localeCompare(a.event.createdAt))
    .slice(0, LIMIT)
    .map((r) => ({
      id: `responsibility:${r.id}`,
      kind: "responsibility" as const,
      eventId: r.event.id,
      projectId: r.projectId,
      ticketId: r.id,
      title: "You are responsible for this Ticket",
      preview: `${actors.get(r.event.actorId) ?? ""} assigned you responsibility. This does not start Agent work.`,
      createdAt: r.event.createdAt,
      updates: 1,
      target: "ticket" as const,
      capability: "contribute" as const,
    }));
}

async function collectInputActivity(
  db: InboxTransactionDB,
  manageIDs: string[],
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await db
    .select({
      id: monitoringIncident.id,
      state: monitoringIncident.state,
      projectId: monitoringIncident.projectId,
      ticketId: monitoringIncident.ticketId,
      reason: monitoringIncident.reason,
      lastSeenAt: monitoringIncident.lastSeenAt,
    })
    .from(monitoringIncident)
    .where(
      and(
        inArray(monitoringIncident.projectId, manageIDs),
        only ? eq(monitoringIncident.id, only.entityId) : undefined,
        eq(monitoringIncident.state, "blocked"),
      ),
    )
    .orderBy(desc(monitoringIncident.lastSeenAt))
    .limit(LIMIT);
  return rows.map((r) => ({
    id: `input:${r.id}`,
    kind: "input",
    eventId: `${r.id}:${r.state}`,
    projectId: r.projectId,
    ticketId: r.ticketId,
    title: "Project Input needs attention",
    preview:
      r.reason ??
      "This external request could not continue. Inspect its retained outcome before retrying.",
    createdAt: r.lastSeenAt,
    updates: 1,
    target: "inputs",
    targetId: r.id,
    capability: "manage",
  }));
}

export async function collectActivitySources(
  ctx: InboxQueryContext,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const devIDs = scopeIDs(ctx.scopes, "develop");
  const manageIDs = scopeIDs(ctx.scopes, "manage");
  const devSet = new Set(devIDs);
  const followedSet = new Set(ctx.followedIDs);
  const groups = await Promise.all([
    matchesOnly(only, ["conversation"])
      ? collectConversationActivity(ctx, devSet, followedSet, only)
      : Promise.resolve([]),
    devIDs.length > 0 && matchesOnly(only, ["coding"])
      ? collectCodingActivity(ctx, devIDs, followedSet, only)
      : Promise.resolve([]),
    matchesOnly(only, ["feedback"])
      ? collectFeedbackActivity(ctx, followedSet, only)
      : Promise.resolve([]),
    matchesOnly(only, ["responsibility"])
      ? collectResponsibilityActivity(ctx, only)
      : Promise.resolve([]),
    manageIDs.length > 0 && matchesOnly(only, ["input"])
      ? collectInputActivity(ctx.db, manageIDs, only)
      : Promise.resolve([]),
  ]);
  return groups.flat();
}
