import { type SQL, sql } from "drizzle-orm";
import type { createDatabase, drizzleTransaction } from "#db/client";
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

export const uuidList = (ids: string[]) =>
  ids.length
    ? sql`ARRAY[${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}]`
    : sql`ARRAY[]::uuid[]`;

export const scopeIDs = (scopes: Map<string, ProjectScope>, cap: "develop" | "manage") =>
  [...scopes.values()].filter((s) => s[cap]).map((s) => s.id);
export const matchesOnly = (
  only: ParsedInboxItemId | undefined,
  prefixes: readonly ParsedInboxItemId["prefix"][],
) => !only || prefixes.includes(only.prefix);
export const parseSpace = (s: unknown): "project" | "system" | "agents" | null =>
  s === "project" || s === "system" || s === "agents" ? s : null;

export const LIVE_TK = sql`tk.trashed_at IS NULL AND tk.converted_to_epic_id IS NULL`;
export const OPEN_TK = sql`${LIVE_TK} AND tk.state NOT IN ('done','cancelled')`;
const recentTk = (only?: ParsedInboxItemId) =>
  only
    ? LIVE_TK
    : sql`${LIVE_TK} AND (tk.state NOT IN ('done','cancelled') OR tk.updated_at >= now() - interval '30 days')`;
const followedOrMentionedSql = (ctx: InboxQueryContext, col: SQL) =>
  ctx.followedIDs.length
    ? sql`(tk.id = ANY(${uuidList(ctx.followedIDs)}) OR ${col} @> ARRAY[${ctx.userID}]::uuid[])`
    : sql`${col} @> ARRAY[${ctx.userID}]::uuid[]`;

function plain(message: string) {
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
}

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
  const q =
    p.prefix === "conversation"
      ? sql`SELECT ticket_id AS id FROM kabiro.ticket_conversation WHERE id=${p.entityId}::uuid LIMIT 1`
      : p.prefix === "coding"
        ? sql`SELECT ticket_id AS id FROM kabiro.change WHERE id=${p.entityId}::uuid LIMIT 1`
        : p.prefix === "feedback"
          ? sql`SELECT ch.ticket_id AS id FROM kabiro.review_feedback rf JOIN kabiro.change ch ON ch.id=rf.change_id WHERE rf.id=${p.entityId}::uuid LIMIT 1`
          : null;
  return q ? ((await db.execute<{ id: string | null }>(q))[0]?.id ?? null) : null;
}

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

export function makeAction(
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
): AttentionSource {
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
}

type DiscussionRow = {
  groupId: string;
  eventId: string;
  projectId: string;
  ticketId: string | null;
  text: string;
  contextId: string | null;
  mentionedUserIds: readonly string[] | null;
  createdAt: Date | string;
  targetId: string | null;
};

function groupDiscussion(
  rows: readonly DiscussionRow[],
  opts: {
    prefix: "conversation" | "coding";
    mentionTitle: string;
    activityTitle: string;
    capability: AttentionCapability;
    userID: string;
    followedSet: ReadonlySet<string>;
    only?: ParsedInboxItemId | undefined;
  },
): AttentionSource[] {
  const grouped = new Map<string, { latest: DiscussionRow; updates: number; mentioned: boolean }>();
  for (const r of rows) {
    const contextKey = r.contextId ?? "original";
    if (opts.only && "contextKey" in opts.only && contextKey !== opts.only.contextKey) continue;
    const following = Boolean(r.ticketId && opts.followedSet.has(r.ticketId));
    const mentioned =
      Boolean(r.mentionedUserIds?.includes(opts.userID)) ||
      mentionedPeople(r.text).includes(opts.userID);
    if (!following && !mentioned) continue;
    const key = `${opts.prefix}:${r.groupId}:${contextKey}`;
    const existing = grouped.get(key);
    if (!existing) grouped.set(key, { latest: r, updates: 1, mentioned });
    else existing.updates++;
  }
  return [...grouped.entries()].slice(0, LIMIT).map(([id, g]) => ({
    id,
    kind: g.mentioned ? `${opts.prefix}-mention` : opts.prefix,
    eventId: g.latest.eventId,
    projectId: g.latest.projectId,
    ticketId: g.latest.ticketId,
    title: g.mentioned ? opts.mentionTitle : opts.activityTitle,
    preview: g.latest.text,
    createdAt: g.latest.createdAt,
    updates: g.updates,
    target: opts.prefix,
    targetId: g.latest.targetId,
    contextId: g.latest.contextId,
    capability: opts.capability,
  }));
}

export async function collectActivitySources(
  ctx: InboxQueryContext,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const devIDs = scopeIDs(ctx.scopes, "develop");
  const manageIDs = scopeIDs(ctx.scopes, "manage");
  const [devSet, followedSet] = [new Set(devIDs), new Set(ctx.followedIDs)];
  const pArr = uuidList(ctx.projectIDs);
  const recent = recentTk(only);

  const [conv, coding, feedback, resp, inputs] = await Promise.all([
    matchesOnly(only, ["conversation"])
      ? ctx.db
          .execute<DiscussionRow & { visibility: string | null }>(sql`
            SELECT ce.conversation_id AS "groupId", ce.id AS "eventId", tc.project_id AS "projectId",
              tc.ticket_id AS "ticketId", ce.body AS text, ce.payload->>'contextId' AS "contextId",
              ce.payload->>'visibility' AS visibility, ce.mentioned_user_ids AS "mentionedUserIds",
              ce.created_at AS "createdAt", ce.id AS "targetId"
            FROM kabiro.conversation_entry ce
            JOIN kabiro.ticket_conversation tc ON tc.id=ce.conversation_id
            JOIN kabiro.ticket tk ON tk.id=tc.ticket_id
            WHERE tc.project_id=ANY(${pArr}) AND ${recent}
              AND ${only ? sql`tc.id=${only.entityId}::uuid` : sql`true`}
              AND ${followedOrMentionedSql(ctx, sql`ce.mentioned_user_ids`)}
              AND ce.actor='user' AND ce.kind IN ('user-message','answer') AND ce.created_by<>${ctx.userID}::uuid
            ORDER BY ce.created_at DESC, ce.ordinal DESC LIMIT ${LIMIT * 4}`)
          .then((rows) =>
            groupDiscussion(
              rows.filter((r) => r.visibility !== "developer" || devSet.has(r.projectId)),
              {
                prefix: "conversation",
                mentionTitle: "You were mentioned in Ticket chat",
                activityTitle: "New Ticket discussion",
                capability: "contribute",
                userID: ctx.userID,
                followedSet,
                only,
              },
            ),
          )
      : [],
    devIDs.length > 0 && matchesOnly(only, ["coding"])
      ? ctx.db
          .execute<DiscussionRow>(sql`
            SELECT at.change_id AS "groupId", at.id AS "eventId", at.project_id AS "projectId",
              at.ticket_id AS "ticketId", COALESCE(at.input->>'text','') AS text,
              at.input->>'contextId' AS "contextId", at.mentioned_user_ids AS "mentionedUserIds",
              at.created_at AS "createdAt", at.coding_prompt_id AS "targetId"
            FROM kabiro.agent_turn at JOIN kabiro.ticket tk ON tk.id=at.ticket_id
            WHERE at.project_id=ANY(${uuidList(devIDs)}) AND at.change_id IS NOT NULL
              AND at.coding_prompt_id IS NOT NULL AND at.input->>'kind'='change-prompt' AND ${recent}
              AND ${only ? sql`at.change_id=${only.entityId}::uuid` : sql`true`}
              AND ${followedOrMentionedSql(ctx, sql`at.mentioned_user_ids`)}
              AND at.created_by<>${ctx.userID}::uuid
            ORDER BY at.created_at DESC, at.id DESC LIMIT ${LIMIT * 4}`)
          .then((rows) =>
            groupDiscussion(rows, {
              prefix: "coding",
              mentionTitle: "You were mentioned in Coding",
              activityTitle: "New Coding discussion",
              capability: "develop",
              userID: ctx.userID,
              followedSet,
              only,
            }),
          )
      : [],
    matchesOnly(only, ["feedback"])
      ? ctx.db
          .execute<{
            id: string;
            messages: Array<{
              id: string;
              authorId: string;
              body: string;
              createdAt: string;
            }> | null;
            projectId: string;
            ticketId: string;
          }>(sql`
            SELECT rf.id, rf.messages, ch.project_id AS "projectId", ch.ticket_id AS "ticketId"
            FROM kabiro.review_feedback rf
            JOIN kabiro.change ch ON ch.id=rf.change_id
            JOIN kabiro.ticket tk ON tk.id=ch.ticket_id
            WHERE ch.project_id=ANY(${pArr}) AND ${recent}
              AND ${only ? sql`rf.id=${only.entityId}::uuid` : sql`true`}
              AND ${followedOrMentionedSql(ctx, sql`rf.mentioned_user_ids`)}
            ORDER BY rf.created_at DESC, rf.id DESC LIMIT ${LIMIT * 4}`)
          .then((rows) =>
            rows
              .flatMap((r) => {
                const following = followedSet.has(r.ticketId);
                const matching = (r.messages ?? [])
                  .filter(
                    (m) =>
                      m.authorId !== ctx.userID &&
                      (following || mentionedPeople(m.body).includes(ctx.userID)),
                  )
                  .sort(
                    (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
                  );
                const latest = matching[0];
                if (!latest) return [];
                const mentioned = mentionedPeople(latest.body).includes(ctx.userID);
                return [
                  {
                    id: `feedback:${r.id}`,
                    kind: (mentioned ? "feedback-mention" : "feedback") as InboxItemKind,
                    eventId: latest.id,
                    projectId: r.projectId,
                    ticketId: r.ticketId,
                    title: mentioned ? "You were mentioned in review" : "New review discussion",
                    preview: latest.body,
                    createdAt: latest.createdAt,
                    updates: matching.length,
                    target: "review" as const,
                    targetId: r.id,
                    capability: "contribute" as const,
                  },
                ];
              })
              .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
              .slice(0, LIMIT),
          )
      : [],
    matchesOnly(only, ["responsibility"])
      ? ctx.db
          .execute<{
            id: string;
            projectId: string;
            eventId: string;
            createdAt: string;
            actorName: string | null;
          }>(sql`
            SELECT tk.id, tk.project_id AS "projectId", tk.responsibility_event->>'id' AS "eventId",
              tk.responsibility_event->>'createdAt' AS "createdAt", au.name AS "actorName"
            FROM kabiro.ticket tk
            LEFT JOIN auth."user" au ON au.id=(tk.responsibility_event->>'actorId')::uuid
            WHERE tk.project_id=ANY(${pArr}) AND ${recent}
              AND ${only ? sql`tk.id=${only.entityId}::uuid` : sql`true`}
              AND tk.responsibility_event IS NOT NULL
              AND (tk.responsibility_event->>'userId')=${ctx.userID}
              AND (tk.responsibility_event->>'actorId')<>${ctx.userID}
            ORDER BY tk.responsibility_event->>'createdAt' DESC LIMIT ${LIMIT}`)
          .then((rows) =>
            rows.map<AttentionSource>((r) => ({
              id: `responsibility:${r.id}`,
              kind: "responsibility",
              eventId: r.eventId,
              projectId: r.projectId,
              ticketId: r.id,
              title: "You are responsible for this Ticket",
              preview: `${r.actorName ?? ""} assigned you responsibility. This does not start Agent work.`,
              createdAt: r.createdAt,
              updates: 1,
              target: "ticket",
              capability: "contribute",
            })),
          )
      : [],
    manageIDs.length > 0 && matchesOnly(only, ["input"])
      ? ctx.db
          .execute<{
            id: string;
            state: string;
            projectId: string;
            ticketId: string | null;
            reason: string | null;
            createdAt: Date | string;
          }>(sql`
            SELECT id, state, project_id AS "projectId", ticket_id AS "ticketId", reason, last_seen_at AS "createdAt"
            FROM kabiro.monitoring_incident
            WHERE project_id=ANY(${uuidList(manageIDs)}) AND state='blocked'
              AND ${only ? sql`id=${only.entityId}::uuid` : sql`true`}
            ORDER BY last_seen_at DESC LIMIT ${LIMIT}`)
          .then((rows) =>
            rows.map<AttentionSource>((r) => ({
              id: `input:${r.id}`,
              kind: "input",
              eventId: `${r.id}:${r.state}`,
              projectId: r.projectId,
              ticketId: r.ticketId,
              title: "Project Input needs attention",
              preview:
                r.reason ??
                "This external request could not continue. Inspect its retained outcome before retrying.",
              createdAt: r.createdAt,
              updates: 1,
              target: "inputs",
              targetId: r.id,
              capability: "manage",
            })),
          )
      : [],
  ]);
  return [...conv, ...coding, ...feedback, ...resp, ...inputs];
}
