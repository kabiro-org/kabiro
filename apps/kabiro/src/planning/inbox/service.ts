import { eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyUserInboxInvalidation } from "#db/invalidation";
import { accountAccess, authUser, inboxReceipt, project, projectMembership } from "#db/schema";
import { receivesAttention } from "#domain/ticket";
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

async function saveReceiptIn(
  transaction: DatabaseTransaction,
  userID: string,
  input: z.output<typeof inboxReceiptInput>,
) {
  await requireActiveAccountIn(transaction, userID);
  const seenEventId = input.action === "unread" ? null : input.eventId;
  const archived = input.action === "archive";
  await drizzleTransaction(transaction)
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
  await notifyUserInboxInvalidation(transaction, userID);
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
      const { items } = await listPooled(database, userID);
      const current = items.find((item) => item.id === input.itemId);
      if (!current || current.eventId !== input.eventId) {
        throw new CommandError("conflict", ITEM_CHANGED_MESSAGE);
      }
      if (current.needsAction && input.action === "archive") {
        throw new CommandError("conflict", ACTION_ARCHIVE_MESSAGE);
      }
      return database.client.begin((transaction) => saveReceiptIn(transaction, userID, input));
    },
  };
}
