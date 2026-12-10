import { and, desc, eq, exists, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  accountAccess,
  agentTurn,
  auditEvent,
  authUser,
  candidateReview,
  change,
  conversationEntry,
  inboxReceipt,
  monitoringIncident,
  project,
  projectMembership,
  reviewFeedback,
  reviewMessage,
  ticket,
  ticketConversation,
  ticketFollower,
  ticketRevision,
  verification,
} from "#db/schema";
import { mentionedPeople, receivesAttention } from "#domain/ticket";
import { projectAuthorityIn, requireActiveAccountIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  type AttentionSource,
  collectActivitySources,
  collectChangeSources,
  collectDeliverySources,
  collectPlanningSources,
  type InboxDatabase,
  type InboxQueryContext,
  type InboxTransactionDB,
  type ProjectScope,
} from "./attention-sources";
import {
  type InboxItem,
  type InboxView,
  type inboxReceiptInput,
  inboxViewSchema,
  type responsibilityInput,
} from "./contracts";
import {
  peopleIn,
  readTicketAttentionIn,
  responsibleMembersIn,
  ticketsIn,
  updateFollowIn,
  updateResponsibilityIn,
} from "./ticket-attention";

const ITEM_CHANGED_MESSAGE = "This Inbox item changed. Refresh before marking it.";
const ACTION_ARCHIVE_MESSAGE = "Resolve this request in its source. Reading does not complete it.";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function defaultSourceTitle(source: AttentionSource): string {
  if (source.target === "inputs") return "Project inputs";
  if (source.conversationSpace === "system") return "System Studio thread";
  if (source.conversationSpace === "agents") return "Agents Studio thread";
  return "Personal Project chat";
}

function sourceIsVisibleToViewer(params: {
  source: Pick<AttentionSource, "capability" | "addressedTo" | "authorID">;
  scope: Pick<ProjectScope, "id" | "develop" | "manage">;
  foundTicket: { state: string; responsibleId: string | null } | undefined;
  needsAction: boolean;
  userID: string;
  responsibleByScope: Map<string, { id: string; develop: boolean; manage: boolean }>;
}): boolean {
  const { source, scope, foundTicket, needsAction, userID, responsibleByScope } = params;
  if (needsAction && foundTicket && ["done", "cancelled"].includes(foundTicket.state)) return false;
  if (source.capability === "develop" && !scope.develop && source.authorID !== userID) return false;
  if (source.capability === "manage" && !scope.manage) return false;
  if (!needsAction) return true;
  return receivesAttention({
    viewer: { id: userID, develop: scope.develop, manage: scope.manage },
    responsible: foundTicket?.responsibleId
      ? responsibleByScope.get(`${scope.id}:${foundTicket.responsibleId}`)
      : undefined,
    capability: source.capability,
    addressedTo: source.addressedTo,
    authorID: source.authorID,
  });
}

// The Inbox projects retained source records. It cannot approve, retry, dispatch,
// or invent work. Resolved/superseded source state removes an obligation for all
// recipients, independently of their personal read receipts.
async function listPooled(database: InboxDatabase, userID: string): Promise<InboxView> {
  const db = database.db;
  const [[account], memberships, receiptRows] = await Promise.all([
    db
      .select({
        id: authUser.id,
        disabledAt: accountAccess.disabledAt,
        directoryDisabledAt: accountAccess.directoryDisabledAt,
        administratorSince: accountAccess.administratorSince,
      })
      .from(authUser)
      .innerJoin(accountAccess, eq(accountAccess.userId, authUser.id))
      .where(eq(authUser.id, userID)),
    db
      .select({
        projectId: projectMembership.projectId,
        role: projectMembership.role,
        manage: projectMembership.manageProject,
      })
      .from(projectMembership)
      .where(eq(projectMembership.userId, userID)),
    db
      .select({
        itemId: inboxReceipt.itemId,
        seen: inboxReceipt.seenEventId,
        archived: inboxReceipt.archived,
      })
      .from(inboxReceipt)
      .where(eq(inboxReceipt.userId, userID)),
  ]);
  if (!account || account.disabledAt || account.directoryDisabledAt)
    throw new CommandError("forbidden", "Account access is disabled");
  const isAdmin = Boolean(account.administratorSince);
  if (!isAdmin && memberships.length === 0) return { items: [], count: 0 };

  const projects = await db
    .select({ id: project.id, name: project.name })
    .from(project)
    .where(
      isAdmin
        ? undefined
        : inArray(
            project.id,
            memberships.map((row) => row.projectId),
          ),
    );
  if (!projects.length) return { items: [], count: 0 };

  const membershipByProject = new Map(memberships.map((row) => [row.projectId, row]));
  const scopes = new Map<string, ProjectScope>(
    projects.map((row) => {
      const membership = membershipByProject.get(row.id);
      return [
        row.id,
        {
          ...row,
          develop: Boolean(isAdmin || membership?.role === "developer"),
          manage: Boolean(isAdmin || membership?.manage),
        },
      ];
    }),
  );
  const projectIDs = projects.map((row) => row.id);
  const receipts = new Map(receiptRows.map((row) => [row.itemId, row]));
  const baseQueryContext: InboxQueryContext = {
    db,
    userID,
    projectIDs,
    followedIDs: [],
    scopes,
    tickets: new Map(),
  };

  const [ticketStage, planningSources, changeSources, deliverySources] = await Promise.all([
    database.client
      .begin((tx) => ticketsIn(tx, userID, projectIDs))
      .then(async (ticketRows) => {
        const tickets = new Map(ticketRows.map((row) => [row.id, row]));
        const followedIDs = ticketRows.filter((row) => row.following).map((row) => row.id);
        const responsibleIDs = [
          ...new Set(ticketRows.flatMap((row) => (row.responsibleId ? [row.responsibleId] : []))),
        ];
        const queryContext = { db, userID, projectIDs, followedIDs, scopes, tickets };
        const [responsibleByScope, activitySources] = await Promise.all([
          responsibleIDs.length > 0
            ? responsibleMembersIn(db, projectIDs, responsibleIDs)
            : Promise.resolve(new Map<string, { id: string; develop: boolean; manage: boolean }>()),
          collectActivitySources(queryContext),
        ]);
        return { tickets, responsibleByScope, activitySources };
      }),
    collectPlanningSources(baseQueryContext),
    collectChangeSources(baseQueryContext),
    collectDeliverySources(baseQueryContext),
  ]);

  const { tickets, responsibleByScope, activitySources } = ticketStage;
  const items = new Map<string, InboxItem>();
  function append(source: AttentionSource, needsAction: boolean) {
    const scope = scopes.get(source.projectId);
    const foundTicket = source.ticketId ? tickets.get(source.ticketId) : undefined;
    if (!scope || (source.ticketId && !foundTicket)) return;
    if (
      !sourceIsVisibleToViewer({
        source,
        scope,
        foundTicket,
        needsAction,
        userID,
        responsibleByScope,
      })
    )
      return;
    const receipt = receipts.get(source.id);
    const previous = items.get(source.id);
    items.set(source.id, {
      id: source.id,
      eventId: source.eventId,
      projectId: scope.id,
      projectName: scope.name,
      ticketId: source.ticketId,
      ticketTitle: foundTicket?.title ?? defaultSourceTitle(source),
      title: source.title,
      preview: source.preview,
      createdAt: (source.createdAt instanceof Date
        ? source.createdAt
        : new Date(source.createdAt)
      ).toISOString(),
      needsAction,
      unread: receipt?.seen !== source.eventId,
      archived: !needsAction && receipt?.archived === true && receipt.seen === source.eventId,
      updates: (previous?.updates ?? 0) + 1,
      target: source.target,
      targetId: source.targetId ?? null,
      contextId: source.contextId ?? null,
    });
  }

  for (const source of activitySources) append(source, false);
  for (const source of planningSources) append(source, true);
  for (const source of changeSources) append(source, true);
  for (const source of deliverySources) append(source, true);

  const values = [...items.values()].sort(
    (a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
  );
  return inboxViewSchema.parse({
    items: values,
    count: values.filter((item) => item.needsAction || (!item.archived && item.unread)).length,
  });
}

type ReceiptScope = { id: string; develop: boolean; manage: boolean };
type ReceiptTicket = { id: string; projectId: string; state: string; responsibleId: string | null };
type ReceiptCtx = {
  db: InboxTransactionDB;
  userID: string;
  systemManager: boolean;
  itemId: string;
  parts: string[];
  targetId: string;
  eventId: string;
};
type ReceiptValidator = (ctx: ReceiptCtx) => Promise<boolean>;

async function loadReceiptScope(
  db: InboxTransactionDB,
  userID: string,
  systemManager: boolean,
  projectId: string,
): Promise<ReceiptScope | null> {
  if (systemManager) return { id: projectId, develop: true, manage: true };
  const [member] = await db
    .select({ role: projectMembership.role, manage: projectMembership.manageProject })
    .from(projectMembership)
    .where(and(eq(projectMembership.projectId, projectId), eq(projectMembership.userId, userID)))
    .for("share");
  return member
    ? { id: projectId, develop: member.role === "developer", manage: member.manage }
    : null;
}

async function loadReceiptTicket(
  db: InboxTransactionDB,
  ticketId: string,
): Promise<ReceiptTicket | null> {
  const [row] = await db
    .select({
      id: ticket.id,
      projectId: ticket.projectId,
      state: ticket.state,
      responsibleId: ticket.responsibleUserId,
    })
    .from(ticket)
    .where(
      and(eq(ticket.id, ticketId), isNull(ticket.trashedAt), isNull(ticket.convertedToEpicId)),
    );
  return row ?? null;
}

async function isFollowingSingleTicket(
  db: InboxTransactionDB,
  userID: string,
  ticketId: string,
): Promise<boolean> {
  const participated = or(
    eq(ticket.createdBy, userID),
    eq(ticket.responsibleUserId, userID),
    exists(
      db
        .select({ id: agentTurn.id })
        .from(agentTurn)
        .where(and(eq(agentTurn.ticketId, ticket.id), eq(agentTurn.createdBy, userID))),
    ),
    exists(
      db
        .select({ id: conversationEntry.id })
        .from(conversationEntry)
        .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
        .where(
          and(
            eq(ticketConversation.ticketId, ticket.id),
            eq(conversationEntry.createdBy, userID),
            eq(conversationEntry.actor, "user"),
          ),
        ),
    ),
    exists(
      db
        .select({ id: reviewMessage.id })
        .from(reviewMessage)
        .innerJoin(reviewFeedback, eq(reviewFeedback.id, reviewMessage.feedbackId))
        .innerJoin(change, eq(change.id, reviewFeedback.changeId))
        .where(and(eq(change.ticketId, ticket.id), eq(reviewMessage.authorId, userID))),
    ),
  );
  const [row] = await db
    .select({
      following: sql<boolean>`coalesce(${ticketFollower.following}, ${participated}, false)`,
    })
    .from(ticket)
    .leftJoin(
      ticketFollower,
      and(eq(ticketFollower.ticketId, ticket.id), eq(ticketFollower.userId, userID)),
    )
    .where(eq(ticket.id, ticketId));
  return Boolean(row?.following);
}

async function loadScopedTicket(
  ctx: ReceiptCtx,
  projectId: string,
  ticketId: string | null,
  require?: "develop" | "manage",
): Promise<{ scope: ReceiptScope; foundTicket: ReceiptTicket | undefined } | null> {
  const scope = await loadReceiptScope(ctx.db, ctx.userID, ctx.systemManager, projectId);
  if (!scope) return null;
  if (require === "develop" && !scope.develop) return null;
  if (require === "manage" && !scope.manage) return null;
  if (!ticketId) return { scope, foundTicket: undefined };
  const foundTicket = await loadReceiptTicket(ctx.db, ticketId);
  return foundTicket ? { scope, foundTicket } : null;
}

function latestVisibleEventMatches(
  rows: ReadonlyArray<{ id: string; text: string }>,
  following: boolean,
  userID: string,
  eventId: string,
): boolean {
  const latest = following
    ? rows[0]
    : rows.find((row) => mentionedPeople(row.text).includes(userID));
  return latest?.id === eventId;
}

const validateConversationReceipt: ReceiptValidator = async (ctx) => {
  const ctxKey = ctx.parts[2];
  if (ctx.parts.length !== 3 || !ctxKey) return false;
  const [conv] = await ctx.db
    .select({ projectId: ticketConversation.projectId, ticketId: ticketConversation.ticketId })
    .from(ticketConversation)
    .where(and(eq(ticketConversation.id, ctx.targetId), isNotNull(ticketConversation.ticketId)));
  if (!conv?.ticketId) return false;
  const scoped = await loadScopedTicket(ctx, conv.projectId, conv.ticketId);
  if (!scoped?.foundTicket) return false;
  const following = await isFollowingSingleTicket(ctx.db, ctx.userID, scoped.foundTicket.id);
  const rows = await ctx.db
    .select({ id: conversationEntry.id, text: conversationEntry.body })
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, ctx.targetId),
        eq(conversationEntry.actor, "user"),
        inArray(conversationEntry.kind, ["user-message", "answer"]),
        ne(conversationEntry.createdBy, ctx.userID),
        sql<boolean>`coalesce(${conversationEntry.payload}->>'contextId','original') = ${ctxKey}`,
        ...(scoped.scope.develop
          ? []
          : [
              sql<boolean>`coalesce(${conversationEntry.payload}->>'visibility','') <> 'developer'`,
            ]),
        ...(following
          ? []
          : [sql<boolean>`position(${ctx.userID} IN ${conversationEntry.body}) > 0`]),
      ),
    )
    .orderBy(desc(conversationEntry.createdAt), desc(conversationEntry.ordinal))
    .limit(following ? 1 : 200);
  return latestVisibleEventMatches(rows, following, ctx.userID, ctx.eventId);
};

const validateCodingReceipt: ReceiptValidator = async (ctx) => {
  const ctxKey = ctx.parts[2];
  if (ctx.parts.length !== 3 || !ctxKey) return false;
  const [ch] = await ctx.db
    .select({ projectId: change.projectId, ticketId: change.ticketId })
    .from(change)
    .where(eq(change.id, ctx.targetId));
  if (!ch) return false;
  const scoped = await loadScopedTicket(ctx, ch.projectId, ch.ticketId, "develop");
  if (!scoped?.foundTicket) return false;
  const following = await isFollowingSingleTicket(ctx.db, ctx.userID, scoped.foundTicket.id);
  const rows = await ctx.db
    .select({ id: agentTurn.id, text: sql<string>`${agentTurn.input}->>'text'` })
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.changeId, ctx.targetId),
        isNotNull(agentTurn.codingPromptId),
        sql<boolean>`${agentTurn.input}->>'kind'='change-prompt'`,
        ne(agentTurn.createdBy, ctx.userID),
        sql<boolean>`coalesce(${agentTurn.input}->>'contextId','original') = ${ctxKey}`,
        ...(following
          ? []
          : [sql<boolean>`position(${ctx.userID} IN ${agentTurn.input}->>'text') > 0`]),
      ),
    )
    .orderBy(desc(agentTurn.createdAt), desc(agentTurn.id))
    .limit(following ? 1 : 200);
  return latestVisibleEventMatches(rows, following, ctx.userID, ctx.eventId);
};

const validateFeedbackReceipt: ReceiptValidator = async (ctx) => {
  if (ctx.parts.length !== 2) return false;
  const [fb] = await ctx.db
    .select({ projectId: change.projectId, ticketId: change.ticketId })
    .from(reviewFeedback)
    .innerJoin(change, eq(change.id, reviewFeedback.changeId))
    .where(eq(reviewFeedback.id, ctx.targetId));
  if (!fb) return false;
  const scoped = await loadScopedTicket(ctx, fb.projectId, fb.ticketId);
  if (!scoped?.foundTicket) return false;
  const following = await isFollowingSingleTicket(ctx.db, ctx.userID, scoped.foundTicket.id);
  const rows = await ctx.db
    .select({ id: reviewMessage.id, text: reviewMessage.body })
    .from(reviewMessage)
    .where(
      and(
        eq(reviewMessage.feedbackId, ctx.targetId),
        ne(reviewMessage.authorId, ctx.userID),
        ...(following ? [] : [sql<boolean>`position(${ctx.userID} IN ${reviewMessage.body}) > 0`]),
      ),
    )
    .orderBy(desc(reviewMessage.createdAt), desc(reviewMessage.id))
    .limit(following ? 1 : 200);
  return latestVisibleEventMatches(rows, following, ctx.userID, ctx.eventId);
};

const validateResponsibilityReceipt: ReceiptValidator = async (ctx) => {
  if (ctx.parts.length !== 2) return false;
  const foundTicket = await loadReceiptTicket(ctx.db, ctx.targetId);
  if (!foundTicket) return false;
  const scope = await loadReceiptScope(
    ctx.db,
    ctx.userID,
    ctx.systemManager,
    foundTicket.projectId,
  );
  if (!scope) return false;
  const [latest] = await ctx.db
    .select({ id: auditEvent.id })
    .from(auditEvent)
    .where(
      and(
        eq(auditEvent.kind, "tickets.responsibility_event"),
        eq(auditEvent.scopeType, "ticket"),
        eq(auditEvent.scopeId, ctx.targetId),
        sql`${auditEvent.payload}->>'userId' = ${ctx.userID}`,
        ne(auditEvent.actorId, ctx.userID),
      ),
    )
    .orderBy(desc(auditEvent.createdAt), desc(auditEvent.id))
    .limit(1);
  return latest?.id === ctx.eventId;
};

const validateInputReceipt: ReceiptValidator = async (ctx) => {
  if (ctx.parts.length !== 2) return false;
  const [incident] = await ctx.db
    .select({
      id: monitoringIncident.id,
      projectId: monitoringIncident.projectId,
      ticketId: monitoringIncident.ticketId,
      state: monitoringIncident.state,
    })
    .from(monitoringIncident)
    .where(
      and(
        eq(monitoringIncident.id, ctx.targetId),
        inArray(monitoringIncident.state, ["blocked", "uncertain"]),
      ),
    );
  if (!incident || `${incident.id}:${incident.state}` !== ctx.eventId) return false;
  return Boolean(await loadScopedTicket(ctx, incident.projectId, incident.ticketId, "manage"));
};

function createActionReceiptValidator(
  resolveProjectId: (db: InboxTransactionDB, targetId: string) => Promise<string | undefined>,
  collect: (context: InboxQueryContext) => Promise<AttentionSource[]>,
): ReceiptValidator {
  return async (ctx) => {
    if (ctx.parts.length !== 2) return false;
    const projectId = await resolveProjectId(ctx.db, ctx.targetId);
    if (!projectId) return false;
    const scope = await loadReceiptScope(ctx.db, ctx.userID, ctx.systemManager, projectId);
    if (!scope) return false;
    const sources = await collect({
      db: ctx.db,
      userID: ctx.userID,
      projectIDs: [projectId],
      followedIDs: [],
      scopes: new Map([[projectId, { ...scope, name: "" }]]),
      tickets: new Map(),
    });
    const source = sources.find((row) => row.id === ctx.itemId && row.eventId === ctx.eventId);
    if (!source) return false;
    const foundTicket = source.ticketId ? await loadReceiptTicket(ctx.db, source.ticketId) : null;
    if (source.ticketId && !foundTicket) return false;
    const responsibleByScope = foundTicket?.responsibleId
      ? await responsibleMembersIn(ctx.db, [projectId], [foundTicket.responsibleId])
      : new Map<string, { id: string; develop: boolean; manage: boolean }>();
    return sourceIsVisibleToViewer({
      source,
      scope,
      foundTicket: foundTicket ?? undefined,
      needsAction: true,
      userID: ctx.userID,
      responsibleByScope,
    });
  };
}

const projectIdOfPromptEntry = async (db: InboxTransactionDB, id: string) =>
  (
    await db
      .select({ projectId: ticketConversation.projectId })
      .from(conversationEntry)
      .innerJoin(ticketConversation, eq(ticketConversation.id, conversationEntry.conversationId))
      .where(eq(conversationEntry.id, id))
  )[0]?.projectId;

const projectIdOfDesign = async (db: InboxTransactionDB, id: string) =>
  (
    await db
      .select({ projectId: ticket.projectId })
      .from(ticketRevision)
      .innerJoin(ticket, eq(ticket.id, ticketRevision.ticketId))
      .where(eq(ticketRevision.id, id))
  )[0]?.projectId;

const projectIdOfTurn = async (db: InboxTransactionDB, id: string) =>
  (
    await db.select({ projectId: agentTurn.projectId }).from(agentTurn).where(eq(agentTurn.id, id))
  )[0]?.projectId;

const projectIdOfChange = async (db: InboxTransactionDB, id: string) =>
  (await db.select({ projectId: change.projectId }).from(change).where(eq(change.id, id)))[0]
    ?.projectId;

const projectIdOfFeedback = async (db: InboxTransactionDB, id: string) =>
  (
    await db
      .select({ projectId: change.projectId })
      .from(reviewFeedback)
      .innerJoin(change, eq(change.id, reviewFeedback.changeId))
      .where(eq(reviewFeedback.id, id))
  )[0]?.projectId;

const projectIdOfReview = async (db: InboxTransactionDB, id: string) =>
  (
    await db
      .select({ projectId: change.projectId })
      .from(candidateReview)
      .innerJoin(change, eq(change.id, candidateReview.changeId))
      .where(eq(candidateReview.id, id))
  )[0]?.projectId;

const projectIdOfVerification = async (db: InboxTransactionDB, id: string) =>
  (
    await db
      .select({ projectId: change.projectId })
      .from(verification)
      .innerJoin(change, eq(change.id, verification.changeId))
      .where(eq(verification.id, id))
  )[0]?.projectId;

const validatePromptAction = createActionReceiptValidator(
  projectIdOfPromptEntry,
  collectPlanningSources,
);
const validateReviewAction = createActionReceiptValidator(
  projectIdOfReview,
  collectDeliverySources,
);

const RECEIPT_VALIDATORS: Record<string, { needsAction: boolean; validate: ReceiptValidator }> = {
  conversation: { needsAction: false, validate: validateConversationReceipt },
  coding: { needsAction: false, validate: validateCodingReceipt },
  feedback: { needsAction: false, validate: validateFeedbackReceipt },
  responsibility: { needsAction: false, validate: validateResponsibilityReceipt },
  input: { needsAction: false, validate: validateInputReceipt },
  question: { needsAction: true, validate: validatePromptAction },
  requirement: { needsAction: true, validate: validatePromptAction },
  design: {
    needsAction: true,
    validate: createActionReceiptValidator(projectIdOfDesign, collectPlanningSources),
  },
  turn: {
    needsAction: true,
    validate: createActionReceiptValidator(projectIdOfTurn, collectPlanningSources),
  },
  change: {
    needsAction: true,
    validate: createActionReceiptValidator(projectIdOfChange, collectChangeSources),
  },
  recheck: {
    needsAction: true,
    validate: createActionReceiptValidator(projectIdOfFeedback, collectChangeSources),
  },
  delivery: { needsAction: true, validate: validateReviewAction },
  review: { needsAction: true, validate: validateReviewAction },
  verification: {
    needsAction: true,
    validate: createActionReceiptValidator(projectIdOfVerification, collectDeliverySources),
  },
};

async function saveReceiptIn(
  transaction: DatabaseTransaction,
  userID: string,
  input: z.output<typeof inboxReceiptInput>,
) {
  const { systemManager } = await requireActiveAccountIn(transaction, userID);
  const parts = input.itemId.split(":");
  const kind = parts[0] ?? "";
  const targetId = parts[1] ?? "";
  const entry = RECEIPT_VALIDATORS[kind];
  if (!entry || !UUID_RE.test(targetId)) throw new CommandError("conflict", ITEM_CHANGED_MESSAGE);

  const db = drizzleTransaction(transaction);
  const valid = await entry.validate({
    db,
    userID,
    systemManager,
    itemId: input.itemId,
    parts,
    targetId,
    eventId: input.eventId,
  });
  if (!valid) throw new CommandError("conflict", ITEM_CHANGED_MESSAGE);
  if (entry.needsAction && input.action === "archive")
    throw new CommandError("conflict", ACTION_ARCHIVE_MESSAGE);

  const seenEventId = input.action === "unread" ? null : input.eventId;
  const archived = input.action === "archive";
  await db
    .insert(inboxReceipt)
    .values({
      userId: userID,
      itemId: input.itemId,
      seenEventId,
      archived,
    })
    .onConflictDoUpdate({
      target: [inboxReceipt.userId, inboxReceipt.itemId],
      set: {
        seenEventId,
        archived,
        updatedAt: sql`now()`,
      },
    });
}

export function createInboxService(database: InboxDatabase) {
  return {
    async list(userID: string) {
      return listPooled(database, userID);
    },
    async people(userID: string, projectID: string) {
      return database.client.begin(async (transaction) => {
        await projectAuthorityIn(transaction, userID, projectID);
        return peopleIn(transaction, projectID);
      });
    },
    async ticket(userID: string, ticketID: string) {
      return database.client.begin(
        async (transaction) => (await readTicketAttentionIn(transaction, userID, ticketID)).view,
      );
    },
    async responsibility(
      userID: string,
      ticketID: string,
      input: z.output<typeof responsibilityInput>,
    ) {
      return database.client.begin((transaction) =>
        updateResponsibilityIn(transaction, userID, ticketID, input),
      );
    },
    async follow(userID: string, ticketID: string, following: boolean) {
      return database.client.begin((transaction) =>
        updateFollowIn(transaction, userID, ticketID, following),
      );
    },
    async receipt(userID: string, input: z.output<typeof inboxReceiptInput>) {
      return database.client.begin((transaction) => saveReceiptIn(transaction, userID, input));
    },
  };
}
