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
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  auditEvent,
  authUser,
  candidateReview,
  change,
  changeCommitOperation,
  conversationEntry,
  deliveryApproval,
  monitoringIncident,
  requirementRevision,
  reviewFeedback,
  reviewMessage,
  ticket,
  ticketConversation,
  ticketRevision,
  verification,
} from "#db/schema";
import { type AttentionCapability, mentionedPeople } from "#domain/ticket";
import { plainFailureMessage } from "../../shared/command-error";
import type { InboxItem } from "./contracts";

export type InboxDatabase = ReturnType<typeof createDatabase>;
export type InboxTransactionDB = ReturnType<typeof drizzleTransaction>;

export type ProjectScope = {
  id: string;
  name: string;
  develop: boolean;
  manage: boolean;
};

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

const ZOD_FAILURE_REPLACEMENT =
  "Kabiro encountered an unexpected validation response from the runtime or cluster. Check the installation status before retrying.";

function sanitizeZodFailure(message: string): string {
  const trimmed = message.trim();
  const start = trimmed.indexOf("[{");
  if (start === -1 || !trimmed.endsWith("]")) return message;
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(start));
    if (
      Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every(
        (issue) =>
          issue &&
          typeof issue === "object" &&
          "code" in issue &&
          "path" in issue &&
          "message" in issue,
      )
    ) {
      const prefix = trimmed.slice(0, start).trim();
      return prefix ? `${prefix} ${ZOD_FAILURE_REPLACEMENT}` : ZOD_FAILURE_REPLACEMENT;
    }
  } catch {
    // Not a serialized ZodError array; preserve original message.
  }
  return message;
}

// Stored failure text can still carry provider codes or bookkeeping words from before it was reworded.
const plainPreview = (source: AttentionSource): AttentionSource => ({
  ...source,
  preview: plainFailureMessage(sanitizeZodFailure(source.preview)),
});

function latestRequirementRevisionId(db: InboxTransactionDB, ticketIdCol: AnyColumn) {
  return db
    .select({ id: requirementRevision.id })
    .from(requirementRevision)
    .where(eq(requirementRevision.ticketId, ticketIdCol))
    .orderBy(desc(requirementRevision.ordinal))
    .limit(1);
}

export async function collectChangeSources(context: InboxQueryContext): Promise<AttentionSource[]> {
  const { db, projectIDs } = context;
  const sources: AttentionSource[] = [];

  const newerChange = alias(change, "newer_change");
  const changes = await db
    .select({
      id: sql<string>`'change:'||${change.id}::text`,
      eventId: sql<string>`${change.id}::text||':'||${change.version}::text`,
      projectId: change.projectId,
      ticketId: change.ticketId,
      title: sql<string>`'Implementation is blocked'`,
      preview: sql<string>`coalesce(${change.failure},'Implementation failed. Inspect the Ticket before retrying.')`,
      createdAt: change.createdAt,
      target: sql<AttentionSource["target"]>`'ticket'`,
      capability: sql<AttentionCapability>`'develop'`,
    })
    .from(change)
    .where(
      and(
        inArray(change.projectId, projectIDs),
        eq(change.state, "failed"),
        notExists(
          db
            .select({ id: newerChange.id })
            .from(newerChange)
            .where(
              and(
                eq(newerChange.ticketId, change.ticketId),
                sql<boolean>`(${newerChange.createdAt},${newerChange.id})>(${change.createdAt},${change.id})`,
              ),
            ),
        ),
      ),
    );
  for (const row of changes) sources.push(plainPreview(row));

  const feedback = await db
    .select({
      id: sql<string>`'recheck:'||${reviewFeedback.id}::text`,
      eventId: sql<string>`${reviewFeedback.id}::text||':'||${reviewFeedback.version}::text`,
      projectId: change.projectId,
      ticketId: change.ticketId,
      title: sql<string>`'Recheck implemented feedback'`,
      preview: sql<string>`'The Agent reports this Thread implemented. Inspect the result and resolve it or request changes.'`,
      createdAt: reviewFeedback.createdAt,
      target: sql<AttentionSource["target"]>`'review'`,
      targetId: reviewFeedback.id,
      capability: sql<AttentionCapability>`'develop'`,
      authorID: reviewFeedback.authorId,
    })
    .from(reviewFeedback)
    .innerJoin(change, eq(change.id, reviewFeedback.changeId))
    .where(
      and(
        inArray(change.projectId, projectIDs),
        eq(reviewFeedback.kind, "thread"),
        eq(reviewFeedback.state, "implemented"),
        notInArray(change.state, ["cancelled", "delivered"]),
      ),
    );
  sources.push(...feedback);

  return sources;
}

function collectDiscussionSources(
  rows: AttentionSource[],
  context: InboxQueryContext,
  mentionTitle: string,
): AttentionSource[] {
  const sources: AttentionSource[] = [];
  for (const row of rows) {
    const mentioned = mentionedPeople(row.preview).includes(context.userID);
    if ((row.ticketId && context.tickets.get(row.ticketId)?.following) || mentioned) {
      sources.push({ ...row, title: mentioned ? mentionTitle : row.title });
    }
  }
  return sources;
}

export async function collectActivitySources(
  context: InboxQueryContext,
): Promise<AttentionSource[]> {
  const { db, userID, projectIDs, followedIDs, scopes } = context;
  const sources: AttentionSource[] = [];

  // Shared Ticket chat only. Private Project histories never become team activity.
  const conversations = await db
    .select({
      id: sql<string>`'conversation:'||${ticketConversation.id}::text||':'||coalesce(${conversationEntry.payload}->>'contextId','original')`,
      eventId: conversationEntry.id,
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      title: sql<string>`'New Ticket discussion'`,
      preview: conversationEntry.body,
      createdAt: conversationEntry.createdAt,
      target: sql<AttentionSource["target"]>`'conversation'`,
      targetId: conversationEntry.id,
      contextId: sql<string | null>`(${conversationEntry.payload}->>'contextId')::uuid`,
      capability: sql<AttentionCapability>`'contribute'`,
      visibility: sql<string | null>`${conversationEntry.payload}->>'visibility'`,
    })
    .from(conversationEntry)
    .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
    .where(
      and(
        inArray(ticketConversation.projectId, projectIDs),
        isNotNull(ticketConversation.ticketId),
        eq(conversationEntry.actor, "user"),
        inArray(conversationEntry.kind, ["user-message", "answer"]),
        ne(conversationEntry.createdBy, userID),
        or(
          inArray(ticketConversation.ticketId, followedIDs),
          sql<boolean>`position(${userID} IN ${conversationEntry.body})>0`,
        ),
      ),
    )
    .orderBy(conversationEntry.createdAt, conversationEntry.ordinal);
  sources.push(
    ...collectDiscussionSources(
      conversations.filter(
        (row) => row.visibility !== "developer" || scopes.get(row.projectId)?.develop,
      ),
      context,
      "You were mentioned in Ticket chat",
    ),
  );

  const coding = await db
    .select({
      id: sql<string>`'coding:'||${change.id}::text||':'||coalesce(${agentTurn.input}->>'contextId','original')`,
      eventId: agentTurn.id,
      projectId: agentTurn.projectId,
      ticketId: agentTurn.ticketId,
      title: sql<string>`'New Coding discussion'`,
      preview: sql<string>`${agentTurn.input}->>'text'`,
      createdAt: agentTurn.createdAt,
      target: sql<AttentionSource["target"]>`'coding'`,
      targetId: sql<string>`${agentTurn.codingPromptId}`,
      contextId: sql<string | null>`(${agentTurn.input}->>'contextId')::uuid`,
      capability: sql<AttentionCapability>`'develop'`,
    })
    .from(agentTurn)
    .innerJoin(change, eq(change.id, agentTurn.changeId))
    .where(
      and(
        inArray(agentTurn.projectId, projectIDs),
        isNotNull(agentTurn.codingPromptId),
        sql<boolean>`${agentTurn.input}->>'kind'='change-prompt'`,
        ne(agentTurn.createdBy, userID),
        or(
          inArray(agentTurn.ticketId, followedIDs),
          sql<boolean>`position(${userID} IN ${agentTurn.input}->>'text')>0`,
        ),
      ),
    )
    .orderBy(agentTurn.createdAt, agentTurn.id);
  sources.push(...collectDiscussionSources(coding, context, "You were mentioned in Coding"));

  const discussions = await db
    .select({
      id: sql<string>`'feedback:'||${reviewFeedback.id}::text`,
      eventId: reviewMessage.id,
      projectId: change.projectId,
      ticketId: change.ticketId,
      title: sql<string>`'New review discussion'`,
      preview: reviewMessage.body,
      createdAt: reviewMessage.createdAt,
      target: sql<AttentionSource["target"]>`'review'`,
      targetId: reviewFeedback.id,
      capability: sql<AttentionCapability>`'contribute'`,
    })
    .from(reviewMessage)
    .innerJoin(reviewFeedback, eq(reviewFeedback.id, reviewMessage.feedbackId))
    .innerJoin(change, eq(change.id, reviewFeedback.changeId))
    .where(
      and(
        inArray(change.projectId, projectIDs),
        ne(reviewMessage.authorId, userID),
        or(
          inArray(change.ticketId, followedIDs),
          sql<boolean>`position(${userID} IN ${reviewMessage.body})>0`,
        ),
      ),
    )
    .orderBy(reviewMessage.createdAt, reviewMessage.id);
  sources.push(...collectDiscussionSources(discussions, context, "You were mentioned in review"));

  const assignments = await db
    .select({
      id: sql<string>`'responsibility:'||${auditEvent.scopeId}`,
      eventId: auditEvent.id,
      projectId: ticket.projectId,
      ticketId: ticket.id,
      title: sql<string>`'You are responsible for this Ticket'`,
      preview: sql<string>`${authUser.name}||' assigned you responsibility. This does not start Agent work.'`,
      createdAt: auditEvent.createdAt,
      target: sql<AttentionSource["target"]>`'ticket'`,
      capability: sql<AttentionCapability>`'contribute'`,
    })
    .from(auditEvent)
    .innerJoin(ticket, sql`${ticket.id}::text = ${auditEvent.scopeId}`)
    .innerJoin(authUser, eq(authUser.id, auditEvent.actorId))
    .where(
      and(
        eq(auditEvent.kind, "tickets.responsibility_event"),
        eq(auditEvent.scopeType, "ticket"),
        inArray(ticket.projectId, projectIDs),
        sql`${auditEvent.payload}->>'userId' = ${userID}`,
        ne(auditEvent.actorId, userID),
      ),
    )
    .orderBy(auditEvent.createdAt, auditEvent.id);
  sources.push(...assignments);

  // Inputs retain terminal outcomes but have no per-event resolve/retry command.
  // Notify their managers without manufacturing an unresolvable shared request.
  const inputs = await db
    .select({
      id: sql<string>`'input:'||${monitoringIncident.id}::text`,
      eventId: sql<string>`${monitoringIncident.id}::text||':'||${monitoringIncident.state}`,
      projectId: monitoringIncident.projectId,
      ticketId: monitoringIncident.ticketId,
      title: sql<string>`'Project Input needs attention'`,
      preview: sql<string>`coalesce(${monitoringIncident.reason},'This external request could not continue. Inspect its retained outcome before retrying.')`,
      createdAt: monitoringIncident.lastSeenAt,
      target: sql<AttentionSource["target"]>`'inputs'`,
      targetId: monitoringIncident.id,
      capability: sql<AttentionCapability>`'manage'`,
    })
    .from(monitoringIncident)
    .where(
      and(
        inArray(monitoringIncident.projectId, projectIDs),
        inArray(monitoringIncident.state, ["blocked", "uncertain"]),
      ),
    );
  sources.push(...inputs);

  return sources;
}

export async function collectPlanningSources(
  context: InboxQueryContext,
): Promise<AttentionSource[]> {
  const { db, userID, projectIDs } = context;
  const sources: AttentionSource[] = [];

  const answer = alias(conversationEntry, "answer");
  const newerEntry = alias(conversationEntry, "newer_entry");
  const questions = await db
    .select({
      id: sql<string>`${conversationEntry.kind}::text||':'||${conversationEntry.id}::text`,
      eventId: conversationEntry.id,
      projectId: ticketConversation.projectId,
      ticketId: ticketConversation.ticketId,
      title: sql<string>`case when ${conversationEntry.kind}='question' then 'Answer the Agent’s question' else 'Confirm proposed requirements' end`,
      preview: conversationEntry.body,
      createdAt: conversationEntry.createdAt,
      target: sql<AttentionSource["target"]>`'conversation'`,
      targetId: conversationEntry.id,
      contextId: sql<string | null>`(${conversationEntry.payload}->>'contextId')::uuid`,
      conversationSpace: ticketConversation.space,
      capability: sql<AttentionCapability>`case when ${conversationEntry.payload}->>'visibility'='developer' then 'develop' else 'contribute' end`,
      addressedTo: sql<
        string | null
      >`case when ${ticketConversation.ticketId} is null then ${ticketConversation.createdBy} end`,
    })
    .from(conversationEntry)
    .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
    .where(
      and(
        inArray(ticketConversation.projectId, projectIDs),
        or(isNotNull(ticketConversation.ticketId), eq(ticketConversation.createdBy, userID)),
        inArray(conversationEntry.kind, ["question", "requirement"]),
        notExists(
          db
            .select({ id: answer.id })
            .from(answer)
            .where(
              and(eq(answer.inReplyToEntryId, conversationEntry.id), eq(answer.kind, "answer")),
            ),
        ),
        notExists(
          db
            .select({ id: ticketRevision.id })
            .from(ticketRevision)
            .where(
              and(
                eq(ticketRevision.kind, "document"),
                eq(ticketRevision.proposalEntryId, conversationEntry.id),
              ),
            ),
        ),
        notExists(
          db
            .select({ id: newerEntry.id })
            .from(newerEntry)
            .where(
              and(
                eq(newerEntry.conversationId, conversationEntry.conversationId),
                gt(newerEntry.ordinal, conversationEntry.ordinal),
                sql<boolean>`${newerEntry.payload}->>'contextId' is not distinct from ${conversationEntry.payload}->>'contextId'`,
                inArray(newerEntry.kind, ["question", "requirement", "user-message"]),
              ),
            ),
        ),
      ),
    );
  for (const row of questions) {
    if (!row.ticketId && row.title === "Confirm proposed requirements") continue;
    sources.push(row);
  }

  const newestDesign = alias(ticketRevision, "newest_design");
  const designs = await db
    .select({
      id: sql<string>`'design:'||${ticketRevision.id}::text`,
      eventId: ticketRevision.id,
      projectId: ticket.projectId,
      ticketId: ticket.id,
      title: sql<string>`'Review the technical design'`,
      preview: sql<string>`'Technical planning is complete. Review the design before approving implementation.'`,
      createdAt: ticketRevision.createdAt,
      target: sql<AttentionSource["target"]>`'ticket'`,
      capability: sql<AttentionCapability>`'develop'`,
    })
    .from(ticketRevision)
    .innerJoin(ticket, eq(ticket.id, ticketRevision.ticketId))
    .where(
      and(
        eq(ticketRevision.kind, "technical_design"),
        inArray(ticket.projectId, projectIDs),
        eq(ticket.state, "ready"),
        eq(
          ticketRevision.ordinal,
          db
            .select({ ordinal: max(newestDesign.ordinal) })
            .from(newestDesign)
            .where(
              and(eq(newestDesign.ticketId, ticket.id), eq(newestDesign.kind, "technical_design")),
            ),
        ),
        eq(ticketRevision.requirementRevisionId, latestRequirementRevisionId(db, ticket.id)),
        sql`${ticket.approvedTechnicalDesignRevisionId} IS DISTINCT FROM ${ticketRevision.id}`,
        notExists(db.select({ id: change.id }).from(change).where(eq(change.ticketId, ticket.id))),
        notExists(
          db
            .select({ id: agentTurn.id })
            .from(agentTurn)
            .where(
              and(
                eq(agentTurn.ticketId, ticket.id),
                inArray(agentTurn.state, ["pending", "dispatching", "running", "uncertain"]),
              ),
            ),
        ),
      ),
    );
  sources.push(...designs);

  const newerTurn = alias(agentTurn, "newer_turn");
  const failures = await db
    .select({
      id: sql<string>`'turn:'||${agentTurn.id}::text`,
      eventId: agentTurn.id,
      projectId: agentTurn.projectId,
      ticketId: agentTurn.ticketId,
      title: sql<string>`'Agent work needs attention'`,
      preview: sql<string>`coalesce(${agentTurn.outcomeSummary},'Work stopped without a confirmed result. Inspect before retrying.')`,
      createdAt: agentTurn.updatedAt,
      target: sql<AttentionSource["target"]>`'conversation'`,
      contextId: sql<string | null>`(${agentTurn.input}->>'contextId')::uuid`,
      conversationSpace: sql<"project" | "system" | "agents" | null>`${agentTurn.input}->>'space'`,
      capability: sql<AttentionCapability>`case when ${agentTurn.authority}->>'mode'='build' or ${agentTurn.authority}->>'visibility'='developer'
      or ${agentTurn.input}->>'intent' in ('technical-planning','full-planning') then 'develop' else 'contribute' end`,
      addressedTo: sql<
        string | null
      >`case when ${agentTurn.ticketId} is null then ${agentTurn.createdBy} end`,
    })
    .from(agentTurn)
    .where(
      and(
        inArray(agentTurn.projectId, projectIDs),
        inArray(agentTurn.state, ["failed", "uncertain"]),
        or(isNotNull(agentTurn.ticketId), eq(agentTurn.createdBy, userID)),
        notExists(
          db
            .select({ id: change.id })
            .from(change)
            .where(and(eq(change.id, agentTurn.changeId), eq(change.state, "failed"))),
        ),
        notExists(
          db
            .select({ id: newerTurn.id })
            .from(newerTurn)
            .where(
              and(
                or(
                  and(isNotNull(agentTurn.changeId), eq(newerTurn.changeId, agentTurn.changeId)),
                  and(
                    isNull(agentTurn.changeId),
                    eq(newerTurn.conversationId, agentTurn.conversationId),
                    sql<boolean>`${newerTurn.input}->>'contextId' is not distinct from ${agentTurn.input}->>'contextId'`,
                  ),
                ),
                sql<boolean>`(${newerTurn.createdAt},${newerTurn.id})>(${agentTurn.createdAt},${agentTurn.id})`,
              ),
            ),
        ),
      ),
    );
  for (const row of failures) sources.push(plainPreview(row));

  return sources;
}

type AgentTurnState = typeof agentTurn.$inferSelect.state;

function currentCommitForChange(db: InboxTransactionDB) {
  return db
    .select({ commitSha: changeCommitOperation.commitSha })
    .from(changeCommitOperation)
    .where(
      and(
        eq(changeCommitOperation.changeId, change.id),
        eq(changeCommitOperation.state, "succeeded"),
      ),
    )
    .orderBy(desc(changeCommitOperation.sequence))
    .limit(1);
}

function latestReviewOrdinal(db: InboxTransactionDB, verificationIdCol: AnyColumn) {
  const newestReview = alias(candidateReview, "newest_review");
  return db
    .select({ ordinal: max(newestReview.ordinal) })
    .from(newestReview)
    .where(eq(newestReview.verificationId, verificationIdCol));
}

function noActiveChangeTurn(db: InboxTransactionDB, states: AgentTurnState[]) {
  return notExists(
    db
      .select({ id: agentTurn.id })
      .from(agentTurn)
      .where(and(eq(agentTurn.changeId, change.id), inArray(agentTurn.state, states))),
  );
}

export async function collectDeliverySources(
  context: InboxQueryContext,
): Promise<AttentionSource[]> {
  const { db, projectIDs } = context;
  const sources: AttentionSource[] = [];

  // Exact current verification/review, settled writer and no open Threads.
  // The destination command still rechecks its complete immutable-candidate gate.
  const delivery = await db
    .select({
      id: sql<string>`'delivery:'||${candidateReview.id}::text`,
      eventId: candidateReview.id,
      projectId: change.projectId,
      ticketId: change.ticketId,
      title: sql<string>`'Review and approve Delivery'`,
      preview: sql<string>`coalesce(${candidateReview.result}->>'summary','Verification and independent review passed. Inspect the exact candidate before Delivery.')`,
      createdAt: sql<Date | string>`${candidateReview.completedAt}`,
      target: sql<AttentionSource["target"]>`'ticket'`,
      capability: sql<AttentionCapability>`'develop'`,
    })
    .from(change)
    .innerJoin(
      verification,
      and(eq(verification.changeId, change.id), eq(verification.state, "succeeded")),
    )
    .innerJoin(
      candidateReview,
      and(eq(candidateReview.verificationId, verification.id), eq(candidateReview.state, "passed")),
    )
    .innerJoin(
      ticket,
      and(
        eq(ticket.id, change.ticketId),
        eq(ticket.requirementApprovalId, change.requirementApprovalId),
      ),
    )
    .where(
      and(
        inArray(change.projectId, projectIDs),
        eq(change.state, "active"),
        isNull(change.cancelRequestedAt),
        eq(change.sessionState, "committed"),
        eq(change.sessionStopPending, false),
        inArray(change.writerState, ["agent", "unassigned"]),
        eq(verification.commitSha, currentCommitForChange(db)),
        eq(candidateReview.ordinal, latestReviewOrdinal(db, verification.id)),
        eq(ticket.approvedRequirementRevisionId, latestRequirementRevisionId(db, change.ticketId)),
        notExists(
          db
            .select({ id: deliveryApproval.id })
            .from(deliveryApproval)
            .where(eq(deliveryApproval.verificationId, verification.id)),
        ),
        notExists(
          db
            .select({ id: reviewFeedback.id })
            .from(reviewFeedback)
            .where(
              and(
                eq(reviewFeedback.changeId, change.id),
                eq(reviewFeedback.kind, "thread"),
                ne(reviewFeedback.state, "resolved"),
              ),
            ),
        ),
        noActiveChangeTurn(db, ["pending", "dispatching", "running", "uncertain"]),
        notExists(
          db
            .select({ id: changeCommitOperation.id })
            .from(changeCommitOperation)
            .where(
              and(
                eq(changeCommitOperation.changeId, change.id),
                notInArray(changeCommitOperation.state, ["succeeded", "failed"]),
              ),
            ),
        ),
      ),
    );
  sources.push(...delivery);

  const reviewFailures = await db
    .select({
      id: sql<string>`'review:'||${candidateReview.id}::text`,
      eventId: candidateReview.id,
      projectId: change.projectId,
      ticketId: change.ticketId,
      title: sql<string>`'Independent review needs attention'`,
      preview: sql<string>`coalesce(${candidateReview.result}->>'summary','Independent review is incomplete. Inspect its evidence before retrying.')`,
      createdAt: sql<
        Date | string
      >`coalesce(${candidateReview.completedAt},${candidateReview.createdAt})`,
      target: sql<AttentionSource["target"]>`'ticket'`,
      capability: sql<AttentionCapability>`'contribute'`,
    })
    .from(candidateReview)
    .innerJoin(change, eq(change.id, candidateReview.changeId))
    .where(
      and(
        inArray(change.projectId, projectIDs),
        eq(change.state, "active"),
        eq(candidateReview.state, "incomplete"),
        eq(candidateReview.ordinal, latestReviewOrdinal(db, candidateReview.verificationId)),
        eq(candidateReview.commitSha, currentCommitForChange(db)),
        noActiveChangeTurn(db, ["pending", "dispatching", "running"]),
      ),
    );
  sources.push(...reviewFailures);

  const newerVerification = alias(verification, "newer_verification");
  const checks = await db
    .select({
      id: sql<string>`'verification:'||${verification.id}::text`,
      eventId: verification.id,
      projectId: change.projectId,
      ticketId: change.ticketId,
      title: sql<string>`'Verification needs attention'`,
      preview: sql<string>`coalesce(${verification.summary},'Verification failed after the correction attempt. Inspect the checks before continuing.')`,
      createdAt: verification.updatedAt,
      target: sql<AttentionSource["target"]>`'ticket'`,
      capability: sql<AttentionCapability>`'develop'`,
    })
    .from(verification)
    .innerJoin(change, eq(change.id, verification.changeId))
    .where(
      and(
        inArray(change.projectId, projectIDs),
        eq(change.state, "active"),
        eq(verification.state, "failed"),
        sql`(${verification.meta}->>'repairPromptedAt') IS NOT NULL`,
        eq(verification.commitSha, currentCommitForChange(db)),
        notExists(
          db
            .select({ id: newerVerification.id })
            .from(newerVerification)
            .where(
              and(
                eq(newerVerification.changeId, change.id),
                sql<boolean>`(${newerVerification.createdAt},${newerVerification.id})>(${verification.createdAt},${verification.id})`,
              ),
            ),
        ),
        noActiveChangeTurn(db, ["pending", "dispatching", "running"]),
      ),
    );
  sources.push(...checks);

  return sources;
}
