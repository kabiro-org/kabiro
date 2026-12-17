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

const LIMIT = 200;
const ZOD_MSG =
  "Kabiro encountered an unexpected validation response from the runtime or cluster. Check the installation status before retrying.";
const ACTION_META = {
  question: {
    title: "Answer the Agent’s question",
    defaultPreview: "",
    target: "conversation" as const,
  },
  requirement: {
    title: "Confirm proposed requirements",
    defaultPreview: "",
    target: "conversation" as const,
  },
  design: {
    title: "Review the technical design",
    defaultPreview:
      "Technical planning is complete. Review the design before approving implementation.",
    target: "ticket" as const,
  },
  turn: {
    title: "Agent work needs attention",
    defaultPreview: "Work stopped without a confirmed result. Inspect before retrying.",
    target: "conversation" as const,
    plain: true,
  },
  change: {
    title: "Implementation is blocked",
    defaultPreview: "Implementation failed. Inspect the Ticket before retrying.",
    target: "ticket" as const,
    plain: true,
  },
  recheck: {
    title: "Recheck implemented feedback",
    defaultPreview:
      "The Agent reports this Thread implemented. Inspect the result and resolve it or request changes.",
    target: "review" as const,
  },
  delivery: {
    title: "Review and approve Delivery",
    defaultPreview:
      "Verification and independent review passed. Inspect the exact candidate before Delivery.",
    target: "ticket" as const,
  },
  review: {
    title: "Independent review needs attention",
    defaultPreview: "Independent review is incomplete. Inspect its evidence before retrying.",
    target: "ticket" as const,
  },
  verification: {
    title: "Verification needs attention",
    defaultPreview:
      "Verification failed after the correction attempt. Inspect the checks before continuing.",
    target: "ticket" as const,
  },
} satisfies Record<
  string,
  { title: string; defaultPreview: string; target: InboxItem["target"]; plain?: boolean }
>;

type ActionKind = keyof typeof ACTION_META;
type ActionRow = {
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
};

export const ACTION_PREFIX_SET: ReadonlySet<string> = new Set(Object.keys(ACTION_META));
export const uuidList = (ids: string[]) =>
  ids.length
    ? sql`ARRAY[${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}]`
    : sql`ARRAY[]::uuid[]`;

const scopeIDs = (scopes: Map<string, ProjectScope>, cap: "develop" | "manage") =>
  [...scopes.values()].filter((s) => s[cap]).map((s) => s.id);
const parseSpace = (s: unknown): "project" | "system" | "agents" | null =>
  s === "project" || s === "system" || s === "agents" ? s : null;

const LIVE_TK = sql`tk.trashed_at IS NULL AND tk.converted_to_epic_id IS NULL`;
const OPEN_TK = sql`${LIVE_TK} AND tk.state NOT IN ('done','cancelled')`;
const RECENT_TK = sql`${LIVE_TK} AND (tk.state NOT IN ('done','cancelled') OR tk.updated_at >= now() - interval '30 days')`;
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

function makeAction(kind: ActionKind, f: ActionRow): AttentionSource {
  const meta = ACTION_META[kind];
  const rawPreview = f.preview ?? meta.defaultPreview;
  return {
    id: `${kind}:${f.id}`,
    kind,
    eventId: f.eventId ?? f.id,
    projectId: f.projectId,
    ticketId: f.ticketId,
    title: meta.title,
    preview: "plain" in meta && meta.plain ? plain(rawPreview) : rawPreview,
    createdAt: f.createdAt,
    target: meta.target,
    capability: f.capability ?? "develop",
    ...(f.targetId != null ? { targetId: f.targetId } : {}),
    ...(meta.target === "conversation"
      ? {
          contextId: f.contextId ?? null,
          conversationSpace: f.conversationSpace ?? null,
          addressedTo: f.addressedTo ?? null,
        }
      : {}),
    ...(f.authorID != null ? { authorID: f.authorID } : {}),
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
  prefix: "conversation" | "coding",
  mentionTitle: string,
  activityTitle: string,
  capability: AttentionCapability,
  userID: string,
  followedSet: ReadonlySet<string>,
): AttentionSource[] {
  const grouped = new Map<string, { latest: DiscussionRow; updates: number; mentioned: boolean }>();
  for (const r of rows) {
    const following = Boolean(r.ticketId && followedSet.has(r.ticketId));
    const mentioned =
      Boolean(r.mentionedUserIds?.includes(userID)) || mentionedPeople(r.text).includes(userID);
    if (!following && !mentioned) continue;
    const key = `${prefix}:${r.groupId}:${r.contextId ?? "original"}`;
    const existing = grouped.get(key);
    if (!existing) grouped.set(key, { latest: r, updates: 1, mentioned });
    else existing.updates++;
  }
  return [...grouped.entries()].slice(0, LIMIT).map(([id, g]) => ({
    id,
    kind: g.mentioned ? `${prefix}-mention` : prefix,
    eventId: g.latest.eventId,
    projectId: g.latest.projectId,
    ticketId: g.latest.ticketId,
    title: g.mentioned ? mentionTitle : activityTitle,
    preview: g.latest.text,
    createdAt: g.latest.createdAt,
    updates: g.updates,
    target: prefix,
    targetId: g.latest.targetId,
    contextId: g.latest.contextId,
    capability,
  }));
}

export async function collectActivitySources(ctx: InboxQueryContext): Promise<AttentionSource[]> {
  const devIDs = scopeIDs(ctx.scopes, "develop");
  const manageIDs = scopeIDs(ctx.scopes, "manage");
  const [devSet, followedSet] = [new Set(devIDs), new Set(ctx.followedIDs)];
  const pArr = uuidList(ctx.projectIDs);

  return (
    await Promise.all([
      ctx.db
        .execute<DiscussionRow & { visibility: string | null }>(sql`
          SELECT ce.conversation_id AS "groupId", ce.id AS "eventId", tc.project_id AS "projectId",
            tc.ticket_id AS "ticketId", ce.body AS text, ce.payload->>'contextId' AS "contextId",
            ce.payload->>'visibility' AS visibility, ce.mentioned_user_ids AS "mentionedUserIds",
            ce.created_at AS "createdAt", ce.id AS "targetId"
          FROM kabiro.conversation_entry ce
          JOIN kabiro.ticket_conversation tc ON tc.id=ce.conversation_id
          JOIN kabiro.ticket tk ON tk.id=tc.ticket_id
          WHERE tc.project_id=ANY(${pArr}) AND ${RECENT_TK}
            AND ${followedOrMentionedSql(ctx, sql`ce.mentioned_user_ids`)}
            AND ce.actor='user' AND ce.kind IN ('user-message','answer') AND ce.created_by<>${ctx.userID}::uuid
          ORDER BY ce.created_at DESC, ce.ordinal DESC LIMIT ${LIMIT * 4}`)
        .then((rows) =>
          groupDiscussion(
            rows.filter((r) => r.visibility !== "developer" || devSet.has(r.projectId)),
            "conversation",
            "You were mentioned in Ticket chat",
            "New Ticket discussion",
            "contribute",
            ctx.userID,
            followedSet,
          ),
        ),
      devIDs.length > 0
        ? ctx.db
            .execute<DiscussionRow>(sql`
              SELECT at.change_id AS "groupId", at.id AS "eventId", at.project_id AS "projectId",
                at.ticket_id AS "ticketId", COALESCE(at.input->>'text','') AS text,
                at.input->>'contextId' AS "contextId", at.mentioned_user_ids AS "mentionedUserIds",
                at.created_at AS "createdAt", at.coding_prompt_id AS "targetId"
              FROM kabiro.agent_turn at JOIN kabiro.ticket tk ON tk.id=at.ticket_id
              WHERE at.project_id=ANY(${uuidList(devIDs)}) AND at.change_id IS NOT NULL
                AND at.coding_prompt_id IS NOT NULL AND at.input->>'kind'='change-prompt' AND ${RECENT_TK}
                AND ${followedOrMentionedSql(ctx, sql`at.mentioned_user_ids`)}
                AND at.created_by<>${ctx.userID}::uuid
              ORDER BY at.created_at DESC, at.id DESC LIMIT ${LIMIT * 4}`)
            .then((rows) =>
              groupDiscussion(
                rows,
                "coding",
                "You were mentioned in Coding",
                "New Coding discussion",
                "develop",
                ctx.userID,
                followedSet,
              ),
            )
        : [],
      ctx.db
        .execute<{
          id: string;
          messages: Array<{ id: string; authorId: string; body: string; createdAt: string }> | null;
          projectId: string;
          ticketId: string;
        }>(sql`
          SELECT rf.id, rf.messages, ch.project_id AS "projectId", ch.ticket_id AS "ticketId"
          FROM kabiro.review_feedback rf
          JOIN kabiro.change ch ON ch.id=rf.change_id
          JOIN kabiro.ticket tk ON tk.id=ch.ticket_id
          WHERE ch.project_id=ANY(${pArr}) AND ${RECENT_TK}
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
                .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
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
        ),
      ctx.db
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
          WHERE tk.project_id=ANY(${pArr}) AND ${RECENT_TK}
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
        ),
      manageIDs.length > 0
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
    ])
  ).flat();
}

export async function collectActionSources(ctx: InboxQueryContext): Promise<AttentionSource[]> {
  const devIDs = scopeIDs(ctx.scopes, "develop");
  const devSet = new Set(devIDs);
  const [pArr, dArr] = [uuidList(ctx.projectIDs), uuidList(devIDs)];
  const { db } = ctx;

  return (
    await Promise.all([
      db
        .execute<
          ActionRow & {
            kind: "question" | "requirement";
            convCreatedBy: string;
            space: string | null;
            visibility: string | null;
          }
        >(sql`
          SELECT * FROM (
            SELECT DISTINCT ON (ce.conversation_id, COALESCE(ce.payload->>'contextId',''))
              ce.id, ce.id AS "targetId", ce.kind, ce.body AS preview, ce.created_at AS "createdAt",
              tc.project_id AS "projectId", tc.ticket_id AS "ticketId",
              tc.created_by AS "convCreatedBy", tc.space,
              ce.payload->>'contextId' AS "contextId", ce.payload->>'visibility' AS visibility
            FROM kabiro.conversation_entry ce
            JOIN kabiro.ticket_conversation tc ON tc.id=ce.conversation_id
            LEFT JOIN kabiro.ticket tk ON tk.id=tc.ticket_id
            WHERE tc.project_id=ANY(${pArr})
              AND (tc.ticket_id IS NOT NULL OR tc.created_by=${ctx.userID}::uuid)
              AND ce.kind IN ('question','requirement','user-message')
              AND (tc.ticket_id IS NULL OR (${OPEN_TK}))
            ORDER BY ce.conversation_id, COALESCE(ce.payload->>'contextId',''), ce.ordinal DESC
          ) latest
          WHERE latest.kind IN ('question','requirement')
            AND (latest."ticketId" IS NOT NULL OR latest.kind='question')
            AND NOT EXISTS(SELECT 1 FROM kabiro.conversation_entry a WHERE a.in_reply_to_entry_id=latest.id AND a.kind='answer')
            AND NOT EXISTS(SELECT 1 FROM kabiro.ticket_revision tr WHERE tr.proposal_entry_id=latest.id AND tr.kind='document')
          ORDER BY latest."createdAt" DESC LIMIT ${LIMIT}`)
        .then((rows) =>
          rows
            .filter((r) => r.visibility !== "developer" || devSet.has(r.projectId))
            .map((c) =>
              makeAction(c.kind, {
                ...c,
                conversationSpace: parseSpace(c.space),
                capability: c.visibility === "developer" ? "develop" : "contribute",
                addressedTo: c.ticketId === null ? c.convCreatedBy : null,
              }),
            ),
        ),
      devIDs.length > 0
        ? db
            .execute<ActionRow>(sql`
              SELECT * FROM (
                SELECT DISTINCT ON (tr.ticket_id)
                  tr.id, tk.project_id AS "projectId", tr.ticket_id AS "ticketId",
                  tr.created_at AS "createdAt", tr.requirement_revision_id AS "reqId",
                  tk.approved_technical_design_revision_id AS "approvedDesignId"
                FROM kabiro.ticket_revision tr JOIN kabiro.ticket tk ON tk.id=tr.ticket_id
                WHERE tr.kind='technical_design' AND tk.project_id=ANY(${dArr}) AND tk.state='ready' AND ${LIVE_TK}
                ORDER BY tr.ticket_id, tr.ordinal DESC
              ) latest
              WHERE latest."approvedDesignId" IS DISTINCT FROM latest.id
                AND latest."reqId"=(SELECT r.id FROM kabiro.ticket_revision r WHERE r.ticket_id=latest."ticketId" AND r.kind='requirement' ORDER BY r.ordinal DESC LIMIT 1)
                AND NOT EXISTS(SELECT 1 FROM kabiro.change ch WHERE ch.ticket_id=latest."ticketId")
                AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn at WHERE at.ticket_id=latest."ticketId" AND at.state IN ('pending','dispatching','running'))
              ORDER BY latest."createdAt" DESC LIMIT ${LIMIT}`)
            .then((rows) => rows.map((r) => makeAction("design", r)))
        : [],
      db
        .execute<ActionRow & { createdBy: string; space: string | null; isDev: boolean }>(sql`
          SELECT at.id, at.project_id AS "projectId", at.ticket_id AS "ticketId",
            at.created_by AS "createdBy", at.outcome_summary AS preview,
            at.updated_at AS "createdAt", at.input->>'contextId' AS "contextId", at.input->>'space' AS space,
            (at.authority->>'mode'='build' OR at.authority->>'visibility'='developer'
              OR at.input->>'intent' IN ('technical-planning','full-planning')) AS "isDev"
          FROM kabiro.agent_turn at LEFT JOIN kabiro.ticket tk ON tk.id=at.ticket_id
          WHERE at.project_id=ANY(${pArr}) AND at.state='failed'
            AND (at.ticket_id IS NOT NULL OR at.created_by=${ctx.userID}::uuid)
            AND (at.ticket_id IS NULL OR (${OPEN_TK}))
            AND (at.change_id IS NULL OR (
              NOT EXISTS(SELECT 1 FROM kabiro.change ch WHERE ch.id=at.change_id AND ch.state='failed')
              AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn t WHERE t.change_id=at.change_id AND (t.created_at, t.id) > (at.created_at, at.id))
            ))
            AND (at.change_id IS NOT NULL OR at.conversation_id IS NULL OR NOT EXISTS(
              SELECT 1 FROM kabiro.agent_turn t
              WHERE t.change_id IS NULL AND t.conversation_id=at.conversation_id
                AND (t.input->>'contextId') IS NOT DISTINCT FROM (at.input->>'contextId')
                AND (t.ticket_id IS NOT NULL OR t.created_by=${ctx.userID}::uuid)
                AND (t.created_at, t.id) > (at.created_at, at.id)
            ))
          ORDER BY at.updated_at DESC LIMIT ${LIMIT}`)
        .then((rows) =>
          rows.map((r) =>
            makeAction("turn", {
              ...r,
              conversationSpace: parseSpace(r.space),
              capability: r.isDev ? "develop" : "contribute",
              addressedTo: r.ticketId === null ? r.createdBy : null,
            }),
          ),
        ),
      devIDs.length > 0
        ? db
            .execute<ActionRow>(sql`
              SELECT * FROM (
                SELECT DISTINCT ON (ch.ticket_id)
                  ch.id, ch.id || ':' || ch.version AS "eventId", ch.project_id AS "projectId",
                  ch.ticket_id AS "ticketId", ch.failure AS preview, ch.created_at AS "createdAt", ch.state
                FROM kabiro.change ch JOIN kabiro.ticket tk ON tk.id=ch.ticket_id
                WHERE ch.project_id=ANY(${dArr}) AND ${OPEN_TK}
                ORDER BY ch.ticket_id, ch.created_at DESC, ch.id DESC
              ) latest WHERE latest.state='failed'
              ORDER BY latest."createdAt" DESC, latest.id DESC LIMIT ${LIMIT}`)
            .then((rows) => rows.map((r) => makeAction("change", r)))
        : [],
      db
        .execute<ActionRow>(sql`
          SELECT rf.id, rf.id AS "targetId", rf.id || ':' || rf.version AS "eventId",
            ch.project_id AS "projectId", ch.ticket_id AS "ticketId",
            rf.created_at AS "createdAt", rf.author_id AS "authorID"
          FROM kabiro.review_feedback rf
          JOIN kabiro.change ch ON ch.id=rf.change_id
          JOIN kabiro.ticket tk ON tk.id=ch.ticket_id
          WHERE ch.project_id=ANY(${pArr}) AND ${OPEN_TK}
            AND rf.kind='thread' AND rf.state='implemented' AND ch.state NOT IN ('cancelled','delivered')
          ORDER BY rf.created_at DESC LIMIT ${LIMIT}`)
        .then((rows) =>
          rows
            .filter((r) => devSet.has(r.projectId) || r.authorID === ctx.userID)
            .map((r) => makeAction("recheck", r)),
        ),
      db
        .execute<ActionRow & { deliveryReady: boolean; reviewIncomplete: boolean }>(sql`
          SELECT latest.id, latest.preview, latest."createdAt", latest."projectId", latest."ticketId",
            (latest.state='passed' AND latest."verState"='succeeded' AND latest."verCommitSha"=latest."headSha"
              AND latest."cancelRequestedAt" IS NULL AND latest."sessionState"='committed'
              AND latest."approvalVerId" IS DISTINCT FROM latest."verificationId"::text
              AND latest."ticketApprovedReqId"=latest."changeApprovedReqId"
              AND latest."ticketApprovedReqId"=(SELECT tr.id FROM kabiro.ticket_revision tr WHERE tr.ticket_id=latest."ticketId" AND tr.kind='requirement' ORDER BY tr.ordinal DESC LIMIT 1)
              AND NOT EXISTS(SELECT 1 FROM kabiro.review_feedback rf WHERE rf.change_id=latest."changeId" AND rf.kind='thread' AND rf.state<>'resolved')
            ) AS "deliveryReady",
            (latest.state='incomplete' AND latest."reviewCommitSha"=latest."headSha") AS "reviewIncomplete"
          FROM (
            SELECT DISTINCT ON (cr.verification_id)
              cr.id, cr.verification_id AS "verificationId", cr.state, cr.result->>'summary' AS preview,
              COALESCE(cr.completed_at, cr.created_at) AS "createdAt", cr.commit_sha AS "reviewCommitSha",
              ch.id AS "changeId", ch.project_id AS "projectId", ch.ticket_id AS "ticketId",
              ch.head_sha AS "headSha", ch.cancel_requested_at AS "cancelRequestedAt",
              ch.session_state AS "sessionState", ch.delivery_approval->>'verificationId' AS "approvalVerId",
              ch.approved_requirement_revision_id AS "changeApprovedReqId",
              tk.approved_requirement_revision_id AS "ticketApprovedReqId",
              v.state AS "verState", v.commit_sha AS "verCommitSha"
            FROM kabiro.candidate_review cr
            JOIN kabiro.change ch ON ch.id=cr.change_id
            JOIN kabiro.ticket tk ON tk.id=ch.ticket_id
            LEFT JOIN kabiro.verification v ON v.id=cr.verification_id
            WHERE ch.project_id=ANY(${pArr}) AND ch.state='active' AND ${OPEN_TK}
            ORDER BY cr.verification_id, cr.ordinal DESC
          ) latest
          WHERE NOT EXISTS(SELECT 1 FROM kabiro.agent_turn at WHERE at.change_id=latest."changeId" AND at.state IN ('pending','dispatching','running'))
            AND ((latest.state='passed' AND latest."verState"='succeeded' AND latest."verCommitSha"=latest."headSha"
                  AND latest."approvalVerId" IS DISTINCT FROM latest."verificationId"::text)
              OR (latest.state='incomplete' AND latest."reviewCommitSha"=latest."headSha"))
          ORDER BY latest."createdAt" DESC LIMIT ${LIMIT}`)
        .then((rows) =>
          rows
            .flatMap((r) => [
              ...(devSet.size > 0 && r.deliveryReady && devSet.has(r.projectId)
                ? [makeAction("delivery", r)]
                : []),
              ...(r.reviewIncomplete
                ? [makeAction("review", { ...r, capability: "contribute" })]
                : []),
            ])
            .slice(0, LIMIT),
        ),
      devIDs.length > 0
        ? db
            .execute<ActionRow>(sql`
              SELECT * FROM (
                SELECT DISTINCT ON (v.change_id)
                  v.id, v.change_id AS "changeId", ch.project_id AS "projectId", ch.ticket_id AS "ticketId",
                  v.state, v.summary AS preview, v.updated_at AS "createdAt", v.commit_sha AS "commitSha",
                  ch.head_sha AS "headSha", v.meta->>'repairPromptedAt' AS "repairPromptedAt"
                FROM kabiro.verification v
                JOIN kabiro.change ch ON ch.id=v.change_id
                JOIN kabiro.ticket tk ON tk.id=ch.ticket_id
                WHERE ch.project_id=ANY(${dArr}) AND ch.state='active' AND ${OPEN_TK}
                ORDER BY v.change_id, v.created_at DESC, v.id DESC
              ) latest
              WHERE latest.state='failed' AND latest."commitSha"=latest."headSha"
                AND latest."repairPromptedAt" IS NOT NULL
                AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn at WHERE at.change_id=latest."changeId" AND at.state IN ('pending','dispatching','running'))
              ORDER BY latest."createdAt" DESC LIMIT ${LIMIT}`)
            .then((rows) => rows.map((r) => makeAction("verification", r)))
        : [],
    ])
  ).flat();
}
