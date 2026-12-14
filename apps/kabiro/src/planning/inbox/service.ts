import { eq, sql } from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyUserInboxInvalidation } from "#db/invalidation";
import { inboxReceipt } from "#db/schema";
import { receivesAttention } from "#domain/ticket";
import { projectAuthorityIn, requireActiveAccountIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  type AttentionSource,
  collectActionSources,
  collectActivitySources,
  collectSingleSource,
  discussionTicketId,
  type InboxDatabase,
  type InboxQueryContext,
  type InboxTransactionDB,
  type ProjectScope,
  parseInboxItemId,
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

async function loadViewerScopes(
  db: InboxTransactionDB,
  userID: string,
): Promise<{ scopes: Map<string, ProjectScope>; projectIDs: string[] }> {
  const rows = await db.execute<{
    disabled: boolean;
    projectId: string | null;
    projectName: string | null;
    develop: boolean | null;
    manage: boolean | null;
  }>(sql`
    WITH viewer AS (
      SELECT
        au.id,
        (aa.disabled_at IS NOT NULL OR aa.directory_disabled_at IS NOT NULL) AS disabled,
        (aa.administrator_since IS NOT NULL) AS is_admin
      FROM auth."user" au
      JOIN kabiro.account_access aa ON aa.user_id = au.id
      WHERE au.id = ${userID}::uuid
    )
    SELECT
      v.disabled,
      scoped.id AS "projectId",
      scoped.name AS "projectName",
      scoped.develop,
      scoped.manage
    FROM viewer v
    LEFT JOIN LATERAL (
      SELECT p.id, p.name, true AS develop, true AS manage
      FROM kabiro.project p
      WHERE NOT v.disabled AND v.is_admin
      UNION ALL
      SELECT p.id, p.name, (pm.role = 'developer') AS develop, pm.manage_project AS manage
      FROM kabiro.project_membership pm
      JOIN kabiro.project p ON p.id = pm.project_id
      WHERE NOT v.disabled AND NOT v.is_admin AND pm.user_id = v.id
    ) scoped ON true
  `);
  if (rows.length === 0 || rows[0]?.disabled) {
    throw new CommandError("forbidden", "Account access is disabled");
  }
  const scopes = new Map<string, ProjectScope>();
  const projectIDs: string[] = [];
  for (const row of rows) {
    if (!row.projectId || row.projectName === null) continue;
    scopes.set(row.projectId, {
      id: row.projectId,
      name: row.projectName,
      develop: Boolean(row.develop),
      manage: Boolean(row.manage),
    });
    projectIDs.push(row.projectId);
  }
  return { scopes, projectIDs };
}

// The Inbox projects retained source records. It cannot approve, retry, dispatch,
// or invent work. Resolved/superseded source state removes an obligation for all
// recipients, independently of their personal read receipts.
async function listPooled(database: InboxDatabase, userID: string): Promise<InboxView> {
  const db = database.db;
  const { scopes, projectIDs } = await loadViewerScopes(db, userID);
  if (!projectIDs.length) return { items: [], count: 0 };

  const baseCtx: InboxQueryContext = {
    db,
    userID,
    projectIDs,
    followedIDs: [],
    scopes,
    tickets: new Map(),
  };
  const [receiptRows, ticketStage, actionSources] = await Promise.all([
    db
      .select({
        itemId: inboxReceipt.itemId,
        seen: inboxReceipt.seenEventId,
        archived: inboxReceipt.archived,
      })
      .from(inboxReceipt)
      .where(eq(inboxReceipt.userId, userID)),
    ticketsIn(db, userID, projectIDs).then(async (ticketRows) => {
      const tickets = new Map(ticketRows.map((row) => [row.id, row]));
      const followedIDs = ticketRows.filter((row) => row.following).map((row) => row.id);
      const responsibleIDs = [
        ...new Set(
          ticketRows.flatMap((row) =>
            row.responsibleId && row.state !== "done" && row.state !== "cancelled"
              ? [row.responsibleId]
              : [],
          ),
        ),
      ];
      const [responsibleByScope, activitySources] = await Promise.all([
        responsibleIDs.length > 0
          ? responsibleMembersIn(db, projectIDs, responsibleIDs)
          : Promise.resolve(new Map<string, { id: string; develop: boolean; manage: boolean }>()),
        collectActivitySources({ ...baseCtx, followedIDs, tickets }),
      ]);
      return { tickets, responsibleByScope, activitySources };
    }),
    collectActionSources(baseCtx),
  ]);

  const receipts = new Map(receiptRows.map((row) => [row.itemId, row]));
  const { tickets, responsibleByScope, activitySources } = ticketStage;
  const items: InboxItem[] = [];

  function append(source: AttentionSource, needsAction: boolean) {
    const scope = scopes.get(source.projectId);
    const foundTicket = source.ticketId ? tickets.get(source.ticketId) : undefined;
    if (
      !scope ||
      (source.ticketId && !foundTicket) ||
      !sourceIsVisibleToViewer({
        source,
        scope,
        foundTicket,
        needsAction,
        userID,
        responsibleByScope,
      })
    ) {
      return;
    }
    const receipt = receipts.get(source.id);
    items.push({
      id: source.id,
      kind: source.kind,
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
      updates: source.updates ?? 1,
      target: source.target,
      targetId: source.targetId ?? null,
      contextId: source.contextId ?? null,
    });
  }

  for (const source of activitySources) append(source, false);
  for (const source of actionSources) append(source, true);
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));

  return inboxViewSchema.parse({
    items,
    count: items.filter((item) => item.needsAction || (!item.archived && item.unread)).length,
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
    .values({ userId: userID, itemId: input.itemId, seenEventId, archived })
    .onConflictDoUpdate({
      target: [inboxReceipt.userId, inboxReceipt.itemId],
      set: { seenEventId, archived, updatedAt: sql`now()` },
    });
  await notifyUserInboxInvalidation(transaction, userID);
}

async function validateReceiptItem(
  database: InboxDatabase,
  userID: string,
  input: z.output<typeof inboxReceiptInput>,
): Promise<void> {
  const db = database.db;
  const { scopes, projectIDs } = await loadViewerScopes(db, userID);
  const parsed = parseInboxItemId(input.itemId);
  if (!parsed || !projectIDs.length) throw new CommandError("conflict", ITEM_CHANGED_MESSAGE);

  const isDiscussion =
    parsed.prefix === "conversation" || parsed.prefix === "coding" || parsed.prefix === "feedback";
  const discussionTicket = isDiscussion
    ? await discussionTicketId(db, parsed).then((tid) =>
        tid ? ticketsIn(db, userID, projectIDs, tid).then((rows) => rows[0]) : undefined,
      )
    : undefined;
  if (isDiscussion && !discussionTicket) throw new CommandError("conflict", ITEM_CHANGED_MESSAGE);

  const source = await collectSingleSource(
    {
      db,
      userID,
      projectIDs,
      followedIDs: discussionTicket?.following ? [discussionTicket.id] : [],
      scopes,
      tickets: discussionTicket ? new Map([[discussionTicket.id, discussionTicket]]) : new Map(),
    },
    parsed,
  );
  const scope = source ? scopes.get(source.projectId) : undefined;
  if (!source || !scope || source.eventId !== input.eventId) {
    throw new CommandError("conflict", ITEM_CHANGED_MESSAGE);
  }

  const foundTicket =
    discussionTicket ??
    (source.ticketId
      ? (await ticketsIn(db, userID, [scope.id], source.ticketId, false))[0]
      : undefined);
  if (source.ticketId && !foundTicket) throw new CommandError("conflict", ITEM_CHANGED_MESSAGE);

  const responsibleByScope =
    parsed.needsAction && foundTicket?.responsibleId
      ? await responsibleMembersIn(db, [scope.id], [foundTicket.responsibleId])
      : new Map<string, { id: string; develop: boolean; manage: boolean }>();

  if (
    !sourceIsVisibleToViewer({
      source,
      scope,
      foundTicket,
      needsAction: parsed.needsAction,
      userID,
      responsibleByScope,
    })
  ) {
    throw new CommandError("conflict", ITEM_CHANGED_MESSAGE);
  }
  if (parsed.needsAction && input.action === "archive") {
    throw new CommandError("conflict", ACTION_ARCHIVE_MESSAGE);
  }
}

/** Stage 2: no-op compatibility export while wiring still imports invalidateInboxCache. */
export function invalidateInboxCache(_client: object | undefined, _userID?: string): void {}

export function createInboxService(database: InboxDatabase) {
  const inFlight = new Map<string, Promise<InboxView>>();

  return {
    async list(userID: string) {
      const pending = inFlight.get(userID);
      if (pending) return pending;
      let run!: Promise<InboxView>;
      run = (async () => {
        try {
          return await listPooled(database, userID);
        } finally {
          if (inFlight.get(userID) === run) inFlight.delete(userID);
        }
      })();
      inFlight.set(userID, run);
      return run;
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
      await validateReceiptItem(database, userID, input);
      return database.client.begin((transaction) => saveReceiptIn(transaction, userID, input));
    },
  };
}
