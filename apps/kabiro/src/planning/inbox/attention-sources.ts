import { sql } from "drizzle-orm";
import {
  type AttentionSource,
  collectActivitySources,
  discussionTicketId,
  type InboxDatabase,
  type InboxQueryContext,
  type InboxTicket,
  type InboxTransactionDB,
  LIMIT,
  LIVE_TK,
  makeAction,
  matchesOnly,
  OPEN_TK,
  type ParsedInboxItemId,
  type ProjectScope,
  parseInboxItemId,
  parseSpace,
  scopeIDs,
  uuidList,
} from "./attention-queries";

export {
  type AttentionSource,
  collectActivitySources,
  discussionTicketId,
  type InboxDatabase,
  type InboxQueryContext,
  type InboxTicket,
  type InboxTransactionDB,
  type ProjectScope,
  parseInboxItemId,
  uuidList,
};

async function collectQuestionAndRequirement(
  ctx: InboxQueryContext,
  devSet: ReadonlySet<string>,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await ctx.db.execute<{
    id: string;
    kind: "question" | "requirement";
    body: string;
    createdAt: Date | string;
    projectId: string;
    ticketId: string | null;
    convCreatedBy: string;
    space: string | null;
    contextId: string | null;
    visibility: string | null;
  }>(sql`
    SELECT * FROM (
      SELECT DISTINCT ON (ce.conversation_id, COALESCE(ce.payload->>'contextId',''))
        ce.id, ce.kind, ce.body, ce.created_at AS "createdAt",
        tc.project_id AS "projectId", tc.ticket_id AS "ticketId",
        tc.created_by AS "convCreatedBy", tc.space,
        ce.payload->>'contextId' AS "contextId", ce.payload->>'visibility' AS visibility
      FROM kabiro.conversation_entry ce
      JOIN kabiro.ticket_conversation tc ON tc.id=ce.conversation_id
      LEFT JOIN kabiro.ticket tk ON tk.id=tc.ticket_id
      WHERE tc.project_id=ANY(${uuidList(ctx.projectIDs)})
        AND ${only ? sql`ce.conversation_id=(SELECT conversation_id FROM kabiro.conversation_entry WHERE id=${only.entityId}::uuid)` : sql`true`}
        AND (tc.ticket_id IS NOT NULL OR tc.created_by=${ctx.userID}::uuid)
        AND ce.kind IN ('question','requirement','user-message')
        AND (tc.ticket_id IS NULL OR (${OPEN_TK}))
      ORDER BY ce.conversation_id, COALESCE(ce.payload->>'contextId',''), ce.ordinal DESC
    ) latest
    WHERE latest.kind IN ('question','requirement')
      AND (latest."ticketId" IS NOT NULL OR latest.kind='question')
      AND ${only ? sql`latest.id=${only.entityId}::uuid AND latest.kind=${only.prefix}` : sql`true`}
      AND NOT EXISTS(SELECT 1 FROM kabiro.conversation_entry a WHERE a.in_reply_to_entry_id=latest.id AND a.kind='answer')
      AND NOT EXISTS(SELECT 1 FROM kabiro.ticket_revision tr WHERE tr.proposal_entry_id=latest.id AND tr.kind='document')
    ORDER BY latest."createdAt" DESC LIMIT ${LIMIT}`);
  return rows
    .filter((r) => r.visibility !== "developer" || devSet.has(r.projectId))
    .map((c) =>
      makeAction(c.kind, {
        id: c.id,
        projectId: c.projectId,
        ticketId: c.ticketId,
        preview: c.body,
        createdAt: c.createdAt,
        targetId: c.id,
        contextId: c.contextId,
        conversationSpace: parseSpace(c.space),
        capability: c.visibility === "developer" ? "develop" : "contribute",
        addressedTo: c.ticketId === null ? c.convCreatedBy : null,
      }),
    );
}

async function collectDesign(
  db: InboxTransactionDB,
  devIDs: string[],
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await db.execute<{
    id: string;
    projectId: string;
    ticketId: string;
    createdAt: Date | string;
  }>(sql`
    SELECT * FROM (
      SELECT DISTINCT ON (tr.ticket_id)
        tr.id, tk.project_id AS "projectId", tr.ticket_id AS "ticketId",
        tr.created_at AS "createdAt", tr.requirement_revision_id AS "reqId",
        tk.approved_technical_design_revision_id AS "approvedDesignId"
      FROM kabiro.ticket_revision tr JOIN kabiro.ticket tk ON tk.id=tr.ticket_id
      WHERE tr.kind='technical_design' AND tk.project_id=ANY(${uuidList(devIDs)})
        AND ${only ? sql`tr.ticket_id=(SELECT ticket_id FROM kabiro.ticket_revision WHERE id=${only.entityId}::uuid)` : sql`true`}
        AND tk.state='ready' AND ${LIVE_TK}
      ORDER BY tr.ticket_id, tr.ordinal DESC
    ) latest
    WHERE latest."approvedDesignId" IS DISTINCT FROM latest.id
      AND ${only ? sql`latest.id=${only.entityId}::uuid` : sql`true`}
      AND latest."reqId"=(SELECT r.id FROM kabiro.ticket_revision r WHERE r.ticket_id=latest."ticketId" AND r.kind='requirement' ORDER BY r.ordinal DESC LIMIT 1)
      AND NOT EXISTS(SELECT 1 FROM kabiro.change ch WHERE ch.ticket_id=latest."ticketId")
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn at WHERE at.ticket_id=latest."ticketId" AND at.state IN ('pending','dispatching','running'))
    ORDER BY latest."createdAt" DESC LIMIT ${LIMIT}`);
  return rows.map((c) => makeAction("design", c));
}

async function collectTurns(
  ctx: InboxQueryContext,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await ctx.db.execute<{
    id: string;
    projectId: string;
    ticketId: string | null;
    createdBy: string;
    outcomeSummary: string | null;
    createdAt: Date | string;
    contextId: string | null;
    space: string | null;
    isDev: boolean;
  }>(sql`
    SELECT at.id, at.project_id AS "projectId", at.ticket_id AS "ticketId",
      at.created_by AS "createdBy", at.outcome_summary AS "outcomeSummary",
      at.updated_at AS "createdAt", at.input->>'contextId' AS "contextId",
      at.input->>'space' AS space,
      (at.authority->>'mode'='build' OR at.authority->>'visibility'='developer'
        OR at.input->>'intent' IN ('technical-planning','full-planning')) AS "isDev"
    FROM kabiro.agent_turn at LEFT JOIN kabiro.ticket tk ON tk.id=at.ticket_id
    WHERE at.project_id=ANY(${uuidList(ctx.projectIDs)}) AND at.state='failed'
      AND ${only ? sql`at.id=${only.entityId}::uuid` : sql`true`}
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
    ORDER BY at.updated_at DESC LIMIT ${LIMIT}`);
  return rows.map((r) =>
    makeAction("turn", {
      id: r.id,
      projectId: r.projectId,
      ticketId: r.ticketId,
      preview: r.outcomeSummary,
      createdAt: r.createdAt,
      contextId: r.contextId,
      conversationSpace: parseSpace(r.space),
      capability: r.isDev ? "develop" : "contribute",
      addressedTo: r.ticketId === null ? r.createdBy : null,
    }),
  );
}

async function collectChanges(
  db: InboxTransactionDB,
  devIDs: string[],
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await db.execute<{
    id: string;
    version: number;
    projectId: string;
    ticketId: string;
    failure: string | null;
    createdAt: Date | string;
  }>(sql`
    SELECT * FROM (
      SELECT DISTINCT ON (ch.ticket_id)
        ch.id, ch.version, ch.project_id AS "projectId", ch.ticket_id AS "ticketId",
        ch.failure, ch.created_at AS "createdAt", ch.state
      FROM kabiro.change ch JOIN kabiro.ticket tk ON tk.id=ch.ticket_id
      WHERE ch.project_id=ANY(${uuidList(devIDs)}) AND ${OPEN_TK}
        AND ${only ? sql`ch.ticket_id=(SELECT ticket_id FROM kabiro.change WHERE id=${only.entityId}::uuid)` : sql`true`}
      ORDER BY ch.ticket_id, ch.created_at DESC, ch.id DESC
    ) latest
    WHERE latest.state='failed' AND ${only ? sql`latest.id=${only.entityId}::uuid` : sql`true`}
    ORDER BY latest."createdAt" DESC, latest.id DESC LIMIT ${LIMIT}`);
  return rows.map((r) =>
    makeAction("change", {
      id: r.id,
      eventId: `${r.id}:${r.version}`,
      projectId: r.projectId,
      ticketId: r.ticketId,
      preview: r.failure,
      createdAt: r.createdAt,
    }),
  );
}

async function collectRecheck(
  ctx: InboxQueryContext,
  devSet: ReadonlySet<string>,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await ctx.db.execute<{
    id: string;
    version: number;
    projectId: string;
    ticketId: string;
    createdAt: Date | string;
    authorId: string;
  }>(sql`
    SELECT rf.id, rf.version, ch.project_id AS "projectId", ch.ticket_id AS "ticketId",
      rf.created_at AS "createdAt", rf.author_id AS "authorId"
    FROM kabiro.review_feedback rf
    JOIN kabiro.change ch ON ch.id=rf.change_id
    JOIN kabiro.ticket tk ON tk.id=ch.ticket_id
    WHERE ch.project_id=ANY(${uuidList(ctx.projectIDs)}) AND ${OPEN_TK}
      AND ${only ? sql`rf.id=${only.entityId}::uuid` : sql`true`}
      AND rf.kind='thread' AND rf.state='implemented' AND ch.state NOT IN ('cancelled','delivered')
    ORDER BY rf.created_at DESC LIMIT ${LIMIT}`);
  return rows
    .filter((r) => devSet.has(r.projectId) || r.authorId === ctx.userID)
    .map((r) =>
      makeAction("recheck", {
        id: r.id,
        eventId: `${r.id}:${r.version}`,
        projectId: r.projectId,
        ticketId: r.ticketId,
        createdAt: r.createdAt,
        targetId: r.id,
        authorID: r.authorId,
      }),
    );
}

async function collectDeliveryAndReview(
  ctx: InboxQueryContext,
  devSet: ReadonlySet<string>,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const wantDelivery = matchesOnly(only, ["delivery"]) && devSet.size > 0;
  const wantReview = matchesOnly(only, ["review"]);
  if (!wantDelivery && !wantReview) return [];
  const rows = await ctx.db.execute<{
    id: string;
    state: string;
    summary: string | null;
    createdAt: Date | string;
    projectId: string;
    ticketId: string;
    deliveryReady: boolean;
    reviewIncomplete: boolean;
  }>(sql`
    SELECT latest.id, latest.state, latest.summary, latest."createdAt",
      latest."projectId", latest."ticketId",
      (latest.state='passed' AND latest."verState"='succeeded' AND latest."verCommitSha"=latest."headSha"
        AND latest."cancelRequestedAt" IS NULL AND latest."sessionState"='committed'
        AND NOT latest."sessionStopPending"
        AND latest."approvalVerId" IS DISTINCT FROM latest."verificationId"::text
        AND latest."ticketApprovedReqId"=latest."changeApprovedReqId"
        AND latest."ticketApprovedReqId"=(SELECT tr.id FROM kabiro.ticket_revision tr WHERE tr.ticket_id=latest."ticketId" AND tr.kind='requirement' ORDER BY tr.ordinal DESC LIMIT 1)
        AND NOT EXISTS(SELECT 1 FROM kabiro.review_feedback rf WHERE rf.change_id=latest."changeId" AND rf.kind='thread' AND rf.state<>'resolved')
      ) AS "deliveryReady",
      (latest.state='incomplete' AND latest."reviewCommitSha"=latest."headSha") AS "reviewIncomplete"
    FROM (
      SELECT DISTINCT ON (cr.verification_id)
        cr.id, cr.verification_id AS "verificationId", cr.state, cr.result->>'summary' AS summary,
        COALESCE(cr.completed_at, cr.created_at) AS "createdAt", cr.commit_sha AS "reviewCommitSha",
        ch.id AS "changeId", ch.project_id AS "projectId", ch.ticket_id AS "ticketId",
        ch.head_sha AS "headSha", ch.cancel_requested_at AS "cancelRequestedAt",
        ch.session_state AS "sessionState", ch.session_stop_pending AS "sessionStopPending",
        ch.delivery_approval->>'verificationId' AS "approvalVerId",
        ch.approved_requirement_revision_id AS "changeApprovedReqId",
        tk.approved_requirement_revision_id AS "ticketApprovedReqId",
        v.state AS "verState", v.commit_sha AS "verCommitSha"
      FROM kabiro.candidate_review cr
      JOIN kabiro.change ch ON ch.id=cr.change_id
      JOIN kabiro.ticket tk ON tk.id=ch.ticket_id
      LEFT JOIN kabiro.verification v ON v.id=cr.verification_id
      WHERE ch.project_id=ANY(${uuidList(ctx.projectIDs)}) AND ch.state='active' AND ${OPEN_TK}
        AND ${only ? sql`cr.verification_id=(SELECT verification_id FROM kabiro.candidate_review WHERE id=${only.entityId}::uuid)` : sql`true`}
      ORDER BY cr.verification_id, cr.ordinal DESC
    ) latest
    WHERE NOT EXISTS(SELECT 1 FROM kabiro.agent_turn at WHERE at.change_id=latest."changeId" AND at.state IN ('pending','dispatching','running'))
      AND (
        (latest.state = 'passed' AND latest."verState" = 'succeeded' AND latest."verCommitSha" = latest."headSha"
          AND latest."approvalVerId" IS DISTINCT FROM latest."verificationId"::text)
        OR (latest.state = 'incomplete' AND latest."reviewCommitSha" = latest."headSha")
      )
    ORDER BY latest."createdAt" DESC LIMIT ${LIMIT}`);
  const out: AttentionSource[] = [];
  for (const r of rows) {
    const base = {
      id: r.id,
      projectId: r.projectId,
      ticketId: r.ticketId,
      preview: r.summary,
      createdAt: r.createdAt,
    };
    if (
      wantDelivery &&
      r.deliveryReady &&
      devSet.has(r.projectId) &&
      (!only || (only.prefix === "delivery" && r.id === only.entityId))
    )
      out.push(makeAction("delivery", base));
    if (
      wantReview &&
      r.reviewIncomplete &&
      (!only || (only.prefix === "review" && r.id === only.entityId))
    )
      out.push(makeAction("review", { ...base, capability: "contribute" }));
  }
  return out.slice(0, LIMIT);
}

async function collectVerification(
  db: InboxTransactionDB,
  devIDs: string[],
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const rows = await db.execute<{
    id: string;
    projectId: string;
    ticketId: string;
    summary: string | null;
    createdAt: Date | string;
  }>(sql`
    SELECT * FROM (
      SELECT DISTINCT ON (v.change_id)
        v.id, v.change_id AS "changeId", ch.project_id AS "projectId", ch.ticket_id AS "ticketId",
        v.state, v.summary, v.updated_at AS "createdAt", v.commit_sha AS "commitSha",
        ch.head_sha AS "headSha", v.meta->>'repairPromptedAt' AS "repairPromptedAt"
      FROM kabiro.verification v
      JOIN kabiro.change ch ON ch.id=v.change_id
      JOIN kabiro.ticket tk ON tk.id=ch.ticket_id
      WHERE ch.project_id=ANY(${uuidList(devIDs)}) AND ch.state='active' AND ${OPEN_TK}
        AND ${only ? sql`v.change_id=(SELECT change_id FROM kabiro.verification WHERE id=${only.entityId}::uuid)` : sql`true`}
      ORDER BY v.change_id, v.created_at DESC, v.id DESC
    ) latest
    WHERE latest.state='failed' AND latest."commitSha"=latest."headSha"
      AND latest."repairPromptedAt" IS NOT NULL
      AND ${only ? sql`latest.id=${only.entityId}::uuid` : sql`true`}
      AND NOT EXISTS(SELECT 1 FROM kabiro.agent_turn at WHERE at.change_id=latest."changeId" AND at.state IN ('pending','dispatching','running'))
    ORDER BY latest."createdAt" DESC LIMIT ${LIMIT}`);
  return rows.map((c) =>
    makeAction("verification", {
      id: c.id,
      projectId: c.projectId,
      ticketId: c.ticketId,
      preview: c.summary,
      createdAt: c.createdAt,
    }),
  );
}

export async function collectActionSources(
  ctx: InboxQueryContext,
  only?: ParsedInboxItemId,
): Promise<AttentionSource[]> {
  const devIDs = scopeIDs(ctx.scopes, "develop");
  const devSet = new Set(devIDs);
  return (
    await Promise.all([
      matchesOnly(only, ["question", "requirement"])
        ? collectQuestionAndRequirement(ctx, devSet, only)
        : [],
      devIDs.length > 0 && matchesOnly(only, ["design"]) ? collectDesign(ctx.db, devIDs, only) : [],
      matchesOnly(only, ["turn"]) ? collectTurns(ctx, only) : [],
      devIDs.length > 0 && matchesOnly(only, ["change"])
        ? collectChanges(ctx.db, devIDs, only)
        : [],
      matchesOnly(only, ["recheck"]) ? collectRecheck(ctx, devSet, only) : [],
      collectDeliveryAndReview(ctx, devSet, only),
      devIDs.length > 0 && matchesOnly(only, ["verification"])
        ? collectVerification(ctx.db, devIDs, only)
        : [],
    ])
  ).flat();
}

export async function collectSingleSource(
  ctx: InboxQueryContext,
  parsed: ParsedInboxItemId,
): Promise<AttentionSource | null> {
  const sources = parsed.needsAction
    ? await collectActionSources(ctx, parsed)
    : await collectActivitySources(ctx, parsed);
  return sources[0] ?? null;
}
