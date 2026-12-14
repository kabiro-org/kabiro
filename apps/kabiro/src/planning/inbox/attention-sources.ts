import {
  type AnyColumn,
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  max,
  ne,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias, type PgTable } from "drizzle-orm/pg-core";
import type { createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn as at,
  authUser as au,
  conversationEntry as ce,
  change as ch,
  candidateReview as cr,
  monitoringIncident as mi,
  reviewFeedback as rf,
  ticketConversation as tc,
  ticket as tk,
  ticketRevision as tr,
  verification as vf,
} from "#db/schema";
import { type AttentionCapability, mentionedPeople } from "#domain/ticket";
import { plainFailureMessage } from "../../shared/command-error";
import type { InboxItem } from "./contracts";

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
  eventId: string;
  projectId: string;
  ticketId: string | null;
  title: string;
  preview: string;
  createdAt: Date | string;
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

const ZOD_MSG =
  "Kabiro encountered an unexpected validation response from the runtime or cluster. Check the installation status before retrying.";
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
      /* Not a serialized ZodError array; preserve original message. */
    }
  }
  return plainFailureMessage(message);
};

const jText = (col: AnyColumn, key: string) => sql<string | null>`${col}->>${key}`;
const jStr = (v: unknown, key: string): string | null => {
  const val =
    v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)[key]
      : undefined;
  return typeof val === "string" ? val : null;
};
const newerRow = (
  a: { createdAt: AnyColumn; id: AnyColumn },
  b: { createdAt: AnyColumn; id: AnyColumn },
) => sql<boolean>`(${a.createdAt},${a.id})>(${b.createdAt},${b.id})`;
const sameCtx = (a: AnyColumn, b: AnyColumn) =>
  sql<boolean>`${a}->>'contextId' is not distinct from ${b}->>'contextId'`;
const noRow = (
  db: InboxTransactionDB,
  table: PgTable & { id: AnyColumn },
  ...conds: (SQL | undefined)[]
) =>
  notExists(
    db
      .select({ id: sql`1` })
      .from(table)
      .where(and(...conds)),
  );
const followedOrMention = (
  col: AnyColumn,
  followedIDs: string[],
  userID: string,
  text: AnyColumn | SQL,
) => or(inArray(col, followedIDs), sql<boolean>`position(${userID} IN ${text})>0`);

type TurnState = typeof at.$inferSelect.state;
const ACTIVE_TURNS: TurnState[] = ["pending", "dispatching", "running", "uncertain"];
const RUNNING_TURNS: TurnState[] = ["pending", "dispatching", "running"];
const CH_SCOPE = { projectId: ch.projectId, ticketId: ch.ticketId };

const noTurns = (
  db: InboxTransactionDB,
  col: typeof at.changeId | typeof at.ticketId,
  target: AnyColumn,
  states: TurnState[] = ACTIVE_TURNS,
) => noRow(db, at, eq(col, target), inArray(at.state, states));

const latestReqId = (db: InboxTransactionDB, ticketIdCol: AnyColumn) =>
  db
    .select({ id: tr.id })
    .from(tr)
    .where(and(eq(tr.ticketId, ticketIdCol), eq(tr.kind, "requirement")))
    .orderBy(desc(tr.ordinal))
    .limit(1);

const latestRevOrd = (db: InboxTransactionDB, verIdCol: AnyColumn) => {
  const n = alias(cr, "newest_review");
  return db
    .select({ ordinal: max(n.ordinal) })
    .from(n)
    .where(eq(n.verificationId, verIdCol));
};

type RowBase = { projectId: string; ticketId: string | null; createdAt: Date | string };
const src = (
  id: string,
  eventId: string,
  row: RowBase,
  title: string,
  preview: string,
  extra?: Partial<AttentionSource>,
): AttentionSource => ({
  id,
  eventId,
  projectId: row.projectId,
  ticketId: row.ticketId,
  title,
  preview,
  createdAt: row.createdAt,
  target: "ticket",
  capability: "develop",
  ...extra,
});

const discussionsFor = (rows: AttentionSource[], ctx: InboxQueryContext, mentionTitle: string) =>
  rows.flatMap((row) => {
    const mentioned = mentionedPeople(row.preview).includes(ctx.userID);
    return (row.ticketId && ctx.tickets.get(row.ticketId)?.following) || mentioned
      ? [{ ...row, title: mentioned ? mentionTitle : row.title }]
      : [];
  });

export async function collectChangeSources({
  db,
  projectIDs,
}: InboxQueryContext): Promise<AttentionSource[]> {
  const n = alias(ch, "newer_change");
  const [changes, feedback] = await Promise.all([
    db
      .select({
        ...CH_SCOPE,
        id: ch.id,
        version: ch.version,
        failure: ch.failure,
        createdAt: ch.createdAt,
      })
      .from(ch)
      .where(
        and(
          inArray(ch.projectId, projectIDs),
          eq(ch.state, "failed"),
          noRow(db, n, eq(n.ticketId, ch.ticketId), newerRow(n, ch)),
        ),
      ),
    db
      .select({
        ...CH_SCOPE,
        id: rf.id,
        version: rf.version,
        createdAt: rf.createdAt,
        authorId: rf.authorId,
      })
      .from(rf)
      .innerJoin(ch, eq(ch.id, rf.changeId))
      .where(
        and(
          inArray(ch.projectId, projectIDs),
          eq(rf.kind, "thread"),
          eq(rf.state, "implemented"),
          notInArray(ch.state, ["cancelled", "delivered"]),
        ),
      ),
  ]);
  const chMsg = "Implementation failed. Inspect the Ticket before retrying.";
  const fbMsg =
    "The Agent reports this Thread implemented. Inspect the result and resolve it or request changes.";
  return [
    ...changes.map((r) =>
      src(
        `change:${r.id}`,
        `${r.id}:${r.version}`,
        r,
        "Implementation is blocked",
        plain(r.failure ?? chMsg),
      ),
    ),
    ...feedback.map((r) =>
      src(`recheck:${r.id}`, `${r.id}:${r.version}`, r, "Recheck implemented feedback", fbMsg, {
        target: "review",
        targetId: r.id,
        authorID: r.authorId,
      }),
    ),
  ];
}

export async function collectActivitySources(ctx: InboxQueryContext): Promise<AttentionSource[]> {
  const { db, userID, projectIDs, followedIDs, scopes } = ctx;
  const msgAt = sql<Date | string>`(message.value->>'createdAt')::timestamptz`;
  const respAt = sql<Date | string>`(${tk.responsibilityEvent}->>'createdAt')::timestamptz`;

  const [conversations, coding, discussions, assignments, inputs] = await Promise.all([
    db
      .select({
        cid: tc.id,
        eid: ce.id,
        projectId: tc.projectId,
        ticketId: tc.ticketId,
        body: ce.body,
        createdAt: ce.createdAt,
        payload: ce.payload,
      })
      .from(ce)
      .innerJoin(tc, eq(tc.id, ce.conversationId))
      .where(
        and(
          inArray(tc.projectId, projectIDs),
          isNotNull(tc.ticketId),
          eq(ce.actor, "user"),
          inArray(ce.kind, ["user-message", "answer"]),
          ne(ce.createdBy, userID),
          followedOrMention(tc.ticketId, followedIDs, userID, ce.body),
        ),
      )
      .orderBy(ce.createdAt, ce.ordinal),
    db
      .select({
        cid: ch.id,
        tid: at.id,
        projectId: at.projectId,
        ticketId: at.ticketId,
        input: at.input,
        createdAt: at.createdAt,
        promptId: at.codingPromptId,
      })
      .from(at)
      .innerJoin(ch, eq(ch.id, at.changeId))
      .where(
        and(
          inArray(at.projectId, projectIDs),
          isNotNull(at.codingPromptId),
          eq(jText(at.input, "kind"), "change-prompt"),
          ne(at.createdBy, userID),
          followedOrMention(at.ticketId, followedIDs, userID, jText(at.input, "text")),
        ),
      )
      .orderBy(at.createdAt, at.id),
    db
      .select({
        ...CH_SCOPE,
        fid: rf.id,
        eventId: sql<string>`message.value->>'id'`,
        body: sql<string>`message.value->>'body'`,
        createdAt: msgAt,
      })
      .from(rf)
      .innerJoin(ch, eq(ch.id, rf.changeId))
      .innerJoin(sql`LATERAL jsonb_array_elements(${rf.messages}) message(value)`, sql`true`)
      .where(
        and(
          inArray(ch.projectId, projectIDs),
          sql<boolean>`(message.value->>'authorId')::uuid <> ${userID}::uuid`,
          followedOrMention(ch.ticketId, followedIDs, userID, sql`message.value->>'body'`),
        ),
      )
      .orderBy(msgAt, sql`(message.value->>'id')::uuid`),
    db
      .select({
        ticketId: tk.id,
        projectId: tk.projectId,
        actor: au.name,
        eventId: jText(tk.responsibilityEvent, "id"),
        createdAt: respAt,
      })
      .from(tk)
      .innerJoin(au, sql`${au.id} = (${tk.responsibilityEvent}->>'actorId')::uuid`)
      .where(
        and(
          inArray(tk.projectId, projectIDs),
          isNotNull(tk.responsibilityEvent),
          eq(jText(tk.responsibilityEvent, "userId"), userID),
          sql`(${tk.responsibilityEvent}->>'actorId')::uuid <> ${userID}::uuid`,
        ),
      )
      .orderBy(respAt, sql`(${tk.responsibilityEvent}->>'id')::uuid`),
    db
      .select({
        id: mi.id,
        state: mi.state,
        projectId: mi.projectId,
        ticketId: mi.ticketId,
        reason: mi.reason,
        createdAt: mi.lastSeenAt,
      })
      .from(mi)
      .where(and(inArray(mi.projectId, projectIDs), inArray(mi.state, ["blocked", "uncertain"]))),
  ]);

  const inputMsg =
    "This external request could not continue. Inspect its retained outcome before retrying.";
  return [
    ...discussionsFor(
      conversations
        .filter(
          (r) => jStr(r.payload, "visibility") !== "developer" || scopes.get(r.projectId)?.develop,
        )
        .map((r) => {
          const contextId = jStr(r.payload, "contextId");
          return src(
            `conversation:${r.cid}:${contextId ?? "original"}`,
            r.eid,
            r,
            "New Ticket discussion",
            r.body,
            {
              target: "conversation",
              targetId: r.eid,
              contextId,
              capability: "contribute",
            },
          );
        }),
      ctx,
      "You were mentioned in Ticket chat",
    ),
    ...discussionsFor(
      coding.map((r) => {
        const contextId = jStr(r.input, "contextId");
        return src(
          `coding:${r.cid}:${contextId ?? "original"}`,
          r.tid,
          r,
          "New Coding discussion",
          jStr(r.input, "text") ?? "",
          {
            target: "coding",
            targetId: r.promptId,
            contextId,
          },
        );
      }),
      ctx,
      "You were mentioned in Coding",
    ),
    ...discussionsFor(
      discussions.map((r) =>
        src(`feedback:${r.fid}`, r.eventId, r, "New review discussion", r.body, {
          target: "review",
          targetId: r.fid,
          capability: "contribute",
        }),
      ),
      ctx,
      "You were mentioned in review",
    ),
    ...assignments.map((r) =>
      src(
        `responsibility:${r.ticketId}`,
        r.eventId ?? "",
        r,
        "You are responsible for this Ticket",
        `${r.actor} assigned you responsibility. This does not start Agent work.`,
        {
          capability: "contribute",
        },
      ),
    ),
    ...inputs.map((r) =>
      src(
        `input:${r.id}`,
        `${r.id}:${r.state}`,
        r,
        "Project Input needs attention",
        r.reason ?? inputMsg,
        {
          target: "inputs",
          targetId: r.id,
          capability: "manage",
        },
      ),
    ),
  ];
}

export async function collectPlanningSources({
  db,
  userID,
  projectIDs,
}: InboxQueryContext): Promise<AttentionSource[]> {
  const ans = alias(ce, "answer");
  const nce = alias(ce, "newer_entry");
  const nd = alias(tr, "newest_design");
  const nt = alias(at, "newer_turn");

  const [questions, designs, failures] = await Promise.all([
    db
      .select({
        kind: ce.kind,
        id: ce.id,
        projectId: tc.projectId,
        ticketId: tc.ticketId,
        createdBy: tc.createdBy,
        space: tc.space,
        body: ce.body,
        createdAt: ce.createdAt,
        payload: ce.payload,
      })
      .from(ce)
      .innerJoin(tc, eq(tc.id, ce.conversationId))
      .where(
        and(
          inArray(tc.projectId, projectIDs),
          or(isNotNull(tc.ticketId), eq(tc.createdBy, userID)),
          inArray(ce.kind, ["question", "requirement"]),
          noRow(db, ans, eq(ans.inReplyToEntryId, ce.id), eq(ans.kind, "answer")),
          noRow(db, tr, eq(tr.kind, "document"), eq(tr.proposalEntryId, ce.id)),
          noRow(
            db,
            nce,
            eq(nce.conversationId, ce.conversationId),
            gt(nce.ordinal, ce.ordinal),
            sameCtx(nce.payload, ce.payload),
            inArray(nce.kind, ["question", "requirement", "user-message"]),
          ),
        ),
      ),
    db
      .select({ id: tr.id, projectId: tk.projectId, ticketId: tk.id, createdAt: tr.createdAt })
      .from(tr)
      .innerJoin(tk, eq(tk.id, tr.ticketId))
      .where(
        and(
          eq(tr.kind, "technical_design"),
          inArray(tk.projectId, projectIDs),
          eq(tk.state, "ready"),
          eq(
            tr.ordinal,
            db
              .select({ ordinal: max(nd.ordinal) })
              .from(nd)
              .where(and(eq(nd.ticketId, tk.id), eq(nd.kind, "technical_design"))),
          ),
          eq(tr.requirementRevisionId, latestReqId(db, tk.id)),
          sql`${tk.approvedTechnicalDesignRevisionId} IS DISTINCT FROM ${tr.id}`,
          noRow(db, ch, eq(ch.ticketId, tk.id)),
          noTurns(db, at.ticketId, tk.id),
        ),
      ),
    db
      .select({
        id: at.id,
        projectId: at.projectId,
        ticketId: at.ticketId,
        createdBy: at.createdBy,
        summary: at.outcomeSummary,
        createdAt: at.updatedAt,
        input: at.input,
        authority: at.authority,
      })
      .from(at)
      .where(
        and(
          inArray(at.projectId, projectIDs),
          inArray(at.state, ["failed", "uncertain"]),
          or(isNotNull(at.ticketId), eq(at.createdBy, userID)),
          noRow(db, ch, eq(ch.id, at.changeId), eq(ch.state, "failed")),
          noRow(
            db,
            nt,
            or(
              and(isNotNull(at.changeId), eq(nt.changeId, at.changeId)),
              and(
                isNull(at.changeId),
                eq(nt.conversationId, at.conversationId),
                sameCtx(nt.input, at.input),
              ),
            ),
            newerRow(nt, at),
          ),
        ),
      ),
  ]);

  const designMsg =
    "Technical planning is complete. Review the design before approving implementation.";
  const turnMsg = "Work stopped without a confirmed result. Inspect before retrying.";
  return [
    ...questions
      .filter((r) => r.ticketId || r.kind === "question")
      .map((r) =>
        src(
          `${r.kind}:${r.id}`,
          r.id,
          r,
          r.kind === "question" ? "Answer the Agent’s question" : "Confirm proposed requirements",
          r.body,
          {
            target: "conversation",
            targetId: r.id,
            contextId: jStr(r.payload, "contextId"),
            conversationSpace: r.space,
            capability: jStr(r.payload, "visibility") === "developer" ? "develop" : "contribute",
            addressedTo: r.ticketId ? null : r.createdBy,
          },
        ),
      ),
    ...designs.map((r) => src(`design:${r.id}`, r.id, r, "Review the technical design", designMsg)),
    ...failures.map((r) => {
      const intent = jStr(r.input, "intent");
      const space = jStr(r.input, "space");
      const dev =
        jStr(r.authority, "mode") === "build" ||
        jStr(r.authority, "visibility") === "developer" ||
        intent === "technical-planning" ||
        intent === "full-planning";
      return src(
        `turn:${r.id}`,
        r.id,
        r,
        "Agent work needs attention",
        plain(r.summary ?? turnMsg),
        {
          target: "conversation",
          contextId: jStr(r.input, "contextId"),
          conversationSpace:
            space === "project" || space === "system" || space === "agents" ? space : null,
          capability: dev ? "develop" : "contribute",
          addressedTo: r.ticketId ? null : r.createdBy,
        },
      );
    }),
  ];
}

export async function collectDeliverySources({
  db,
  projectIDs,
}: InboxQueryContext): Promise<AttentionSource[]> {
  const nv = alias(vf, "newer_verification");
  const active = [inArray(ch.projectId, projectIDs), eq(ch.state, "active")];

  const [delivery, reviewFailures, checks] = await Promise.all([
    db
      .select({ ...CH_SCOPE, id: cr.id, result: cr.result, createdAt: cr.completedAt })
      .from(ch)
      .innerJoin(vf, and(eq(vf.changeId, ch.id), eq(vf.state, "succeeded")))
      .innerJoin(cr, and(eq(cr.verificationId, vf.id), eq(cr.state, "passed")))
      .innerJoin(
        tk,
        and(
          eq(tk.id, ch.ticketId),
          eq(tk.approvedRequirementRevisionId, ch.approvedRequirementRevisionId),
        ),
      )
      .where(
        and(
          ...active,
          isNull(ch.cancelRequestedAt),
          eq(ch.sessionState, "committed"),
          eq(ch.sessionStopPending, false),
          eq(vf.commitSha, ch.headSha),
          eq(cr.ordinal, latestRevOrd(db, vf.id)),
          eq(tk.approvedRequirementRevisionId, latestReqId(db, ch.ticketId)),
          sql`(${ch.deliveryApproval}->>'verificationId') IS DISTINCT FROM ${vf.id}::text`,
          noRow(db, rf, eq(rf.changeId, ch.id), eq(rf.kind, "thread"), ne(rf.state, "resolved")),
          noTurns(db, at.changeId, ch.id),
        ),
      ),
    db
      .select({
        ...CH_SCOPE,
        id: cr.id,
        result: cr.result,
        completedAt: cr.completedAt,
        createdAt: cr.createdAt,
      })
      .from(cr)
      .innerJoin(ch, eq(ch.id, cr.changeId))
      .where(
        and(
          ...active,
          eq(cr.state, "incomplete"),
          eq(cr.ordinal, latestRevOrd(db, cr.verificationId)),
          eq(cr.commitSha, ch.headSha),
          noTurns(db, at.changeId, ch.id, RUNNING_TURNS),
        ),
      ),
    db
      .select({ ...CH_SCOPE, id: vf.id, summary: vf.summary, createdAt: vf.updatedAt })
      .from(vf)
      .innerJoin(ch, eq(ch.id, vf.changeId))
      .where(
        and(
          ...active,
          eq(vf.state, "failed"),
          isNotNull(jText(vf.meta, "repairPromptedAt")),
          eq(vf.commitSha, ch.headSha),
          noRow(db, nv, eq(nv.changeId, ch.id), newerRow(nv, vf)),
          noTurns(db, at.changeId, ch.id, RUNNING_TURNS),
        ),
      ),
  ]);

  const delMsg =
    "Verification and independent review passed. Inspect the exact candidate before Delivery.";
  const revMsg = "Independent review is incomplete. Inspect its evidence before retrying.";
  const verMsg =
    "Verification failed after the correction attempt. Inspect the checks before continuing.";
  return [
    ...delivery.map((r) =>
      src(
        `delivery:${r.id}`,
        r.id,
        { ...r, createdAt: r.createdAt ?? "" },
        "Review and approve Delivery",
        jStr(r.result, "summary") ?? delMsg,
      ),
    ),
    ...reviewFailures.map((r) =>
      src(
        `review:${r.id}`,
        r.id,
        { ...r, createdAt: r.completedAt ?? r.createdAt },
        "Independent review needs attention",
        jStr(r.result, "summary") ?? revMsg,
        {
          capability: "contribute",
        },
      ),
    ),
    ...checks.map((r) =>
      src(`verification:${r.id}`, r.id, r, "Verification needs attention", r.summary ?? verMsg),
    ),
  ];
}
