import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  notifyInvalidation,
  notifyUserInboxInvalidation,
  ticketInvalidationEvents,
} from "#db/invalidation";
import { authUser, inboxReceipt, projectMembership, ticket } from "#db/schema";
import { type AttentionMember, receivesAttention } from "#domain/ticket";
import { projectAuthorityIn, requireActiveAccountIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  ACTION_PREFIX_SET,
  type AttentionSource,
  collectActionSources,
  collectActivitySources,
  type InboxDatabase,
  type InboxQueryContext,
  type InboxTicket,
  type InboxTransactionDB,
  type ProjectScope,
  uuidList,
} from "./attention-sources";
import type {
  AttentionPerson,
  InboxItem,
  InboxView,
  inboxReceiptInput,
  responsibilityInput,
} from "./contracts";

const memberCapabilities = {
  develop: sql<boolean>`${projectMembership.role}='developer' OR ${authUser.administratorSince} IS NOT NULL`,
  manage: sql<boolean>`${projectMembership.manageProject} OR ${authUser.administratorSince} IS NOT NULL`,
};

const peopleIn = (tx: DatabaseTransaction, projectID: string): Promise<AttentionPerson[]> =>
  drizzleTransaction(tx)
    .select({ id: authUser.id, name: authUser.name, ...memberCapabilities })
    .from(projectMembership)
    .innerJoin(authUser, eq(authUser.id, projectMembership.userId))
    .where(
      and(
        eq(projectMembership.projectId, projectID),
        isNull(authUser.disabledAt),
        isNull(authUser.directoryDisabledAt),
      ),
    )
    .orderBy(sql`lower(${authUser.name})`, authUser.id);

async function ticketsIn(
  db: InboxTransactionDB,
  userID: string,
  projects: string[],
  ticketID?: string,
): Promise<InboxTicket[]> {
  if (!projects.length) return [];
  const pArr = uuidList(projects);
  const cols = sql`tk.id, tk.project_id, tk.title, tk.state, tk.responsible_user_id, tk.created_by, tk.follower_overrides`;
  const live = sql`tk.project_id = ANY(${pArr}) AND tk.trashed_at IS NULL AND tk.converted_to_epic_id IS NULL`;
  const candidatesSql = ticketID
    ? sql`SELECT ${cols} FROM kabiro.ticket tk WHERE ${live} AND tk.id = ${ticketID}::uuid`
    : sql`(SELECT ${cols} FROM kabiro.ticket tk WHERE ${live} AND tk.state NOT IN ('done', 'cancelled'))
      UNION ALL
      (SELECT ${cols} FROM kabiro.ticket tk WHERE ${live} AND tk.state IN ('done', 'cancelled')
        AND tk.updated_at >= now() - interval '30 days' ORDER BY tk.updated_at DESC, tk.id DESC LIMIT 200)`;
  const scope = (tCol: SQL, pCol: SQL) =>
    ticketID ? sql`${tCol} = ${ticketID}::uuid` : sql`${pCol} = ANY(${pArr})`;
  return db.execute<InboxTicket>(sql`
    WITH candidate_tickets AS (${candidatesSql}),
    needs_participation AS (
      SELECT id FROM candidate_tickets
      WHERE (follower_overrides->>${userID}) IS NULL
        AND created_by <> ${userID}::uuid AND responsible_user_id IS DISTINCT FROM ${userID}::uuid
    ),
    participated AS (
      SELECT at.ticket_id FROM kabiro.agent_turn at JOIN needs_participation np ON np.id = at.ticket_id
      WHERE ${scope(sql`at.ticket_id`, sql`at.project_id`)} AND at.created_by = ${userID}::uuid AND at.ticket_id IS NOT NULL
      UNION
      SELECT tc.ticket_id FROM kabiro.conversation_entry ce
      JOIN kabiro.ticket_conversation tc ON tc.id = ce.conversation_id
      JOIN needs_participation np ON np.id = tc.ticket_id
      WHERE ${scope(sql`tc.ticket_id`, sql`tc.project_id`)} AND ce.created_by = ${userID}::uuid AND ce.actor = 'user' AND tc.ticket_id IS NOT NULL
      UNION
      SELECT ch.ticket_id FROM kabiro.review_feedback rf
      JOIN kabiro.change ch ON ch.id = rf.change_id
      JOIN needs_participation np ON np.id = ch.ticket_id
      WHERE ${scope(sql`ch.ticket_id`, sql`ch.project_id`)}
        AND rf.messages @> jsonb_build_array(jsonb_build_object('authorId', (${userID}::uuid)::text))
    )
    SELECT tk.id, tk.project_id AS "projectId", tk.title, tk.state, tk.responsible_user_id AS "responsibleId",
      COALESCE(
        (tk.follower_overrides->>${userID})::boolean,
        tk.created_by = ${userID}::uuid OR tk.responsible_user_id = ${userID}::uuid OR p.ticket_id IS NOT NULL,
        false
      ) AS following
    FROM candidate_tickets tk LEFT JOIN participated p ON p.ticket_id = tk.id`);
}

async function readTicketAttentionIn(tx: DatabaseTransaction, userID: string, ticketID: string) {
  const db = drizzleTransaction(tx);
  const [found] = await db
    .select({
      id: ticket.id,
      projectId: ticket.projectId,
      responsibleUserId: ticket.responsibleUserId,
      version: ticket.version,
    })
    .from(ticket)
    .where(
      and(eq(ticket.id, ticketID), isNull(ticket.trashedAt), isNull(ticket.convertedToEpicId)),
    );
  if (!found) throw new CommandError("not-found", "Ticket not found");
  await projectAuthorityIn(tx, userID, found.projectId);
  const [[followRow], people] = await Promise.all([
    ticketsIn(db, userID, [found.projectId], ticketID),
    peopleIn(tx, found.projectId),
  ]);
  return {
    projectID: found.projectId,
    view: {
      responsibleId: found.responsibleUserId,
      version: found.version,
      following: followRow?.following ?? false,
      people,
    },
  };
}

const setTicketFollowIn = (
  db: InboxTransactionDB,
  ticketID: string,
  userID: string,
  following: boolean,
) =>
  db
    .update(ticket)
    .set({
      followerOverrides: sql`jsonb_set(${ticket.followerOverrides}, ARRAY[${userID}::text], to_jsonb(${following}::boolean), true)`,
    })
    .where(and(eq(ticket.id, ticketID), isNull(ticket.trashedAt), isNull(ticket.convertedToEpicId)))
    .returning({ id: ticket.id });

function defaultSourceTitle(source: AttentionSource): string {
  if (source.target === "inputs") return "Project inputs";
  if (source.conversationSpace === "system") return "System Studio thread";
  if (source.conversationSpace === "agents") return "Agents Studio thread";
  return "Personal Project chat";
}

function mapVisibleInboxItem(
  source: AttentionSource,
  needsAction: boolean,
  userID: string,
  scopes: Map<string, ProjectScope>,
  tickets: Map<string, InboxTicket>,
  responsibleByScope: Map<string, AttentionMember>,
  receipts: Map<string, { seen: string | null; archived: boolean }>,
): InboxItem | null {
  const scope = scopes.get(source.projectId);
  const foundTicket = source.ticketId ? tickets.get(source.ticketId) : undefined;
  if (!scope || (source.ticketId && !foundTicket)) return null;
  if (needsAction && foundTicket && ["done", "cancelled"].includes(foundTicket.state)) return null;
  if (source.capability === "develop" && !scope.develop && source.authorID !== userID) return null;
  if (source.capability === "manage" && !scope.manage) return null;
  if (
    needsAction &&
    !receivesAttention({
      viewer: { id: userID, develop: scope.develop, manage: scope.manage },
      responsible: foundTicket?.responsibleId
        ? responsibleByScope.get(`${scope.id}:${foundTicket.responsibleId}`)
        : undefined,
      capability: source.capability,
      addressedTo: source.addressedTo,
      authorID: source.authorID,
    })
  )
    return null;
  const receipt = receipts.get(source.id);
  return {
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
  };
}

async function listPooled(database: InboxDatabase, userID: string): Promise<InboxView> {
  const db = database.db;
  const scopeRows = await db.execute<{
    disabled: boolean;
    projectId: string | null;
    projectName: string | null;
    develop: boolean | null;
    manage: boolean | null;
  }>(sql`
    WITH viewer AS (
      SELECT au.id, (au.disabled_at IS NOT NULL OR au.directory_disabled_at IS NOT NULL) AS disabled,
        (au.administrator_since IS NOT NULL) AS is_admin
      FROM auth."user" au WHERE au.id = ${userID}::uuid
    )
    SELECT v.disabled, scoped.id AS "projectId", scoped.name AS "projectName", scoped.develop, scoped.manage
    FROM viewer v
    LEFT JOIN LATERAL (
      SELECT p.id, p.name, true AS develop, true AS manage FROM kabiro.project p WHERE NOT v.disabled AND v.is_admin
      UNION ALL
      SELECT p.id, p.name, (pm.role = 'developer') AS develop, pm.manage_project AS manage
      FROM kabiro.project_membership pm JOIN kabiro.project p ON p.id = pm.project_id
      WHERE NOT v.disabled AND NOT v.is_admin AND pm.user_id = v.id
    ) scoped ON true`);
  if (!scopeRows.length || scopeRows[0]?.disabled)
    throw new CommandError("forbidden", "Account access is disabled");
  const scopes = new Map<string, ProjectScope>();
  const projectIDs: string[] = [];
  for (const row of scopeRows) {
    if (!row.projectId || row.projectName === null) continue;
    scopes.set(row.projectId, {
      id: row.projectId,
      name: row.projectName,
      develop: Boolean(row.develop),
      manage: Boolean(row.manage),
    });
    projectIDs.push(row.projectId);
  }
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
      const [responsibleRows, activitySources] = await Promise.all([
        responsibleIDs.length > 0
          ? db
              .select({
                id: projectMembership.userId,
                projectId: projectMembership.projectId,
                ...memberCapabilities,
              })
              .from(projectMembership)
              .innerJoin(authUser, eq(authUser.id, projectMembership.userId))
              .where(
                and(
                  inArray(projectMembership.userId, responsibleIDs),
                  inArray(projectMembership.projectId, projectIDs),
                  isNull(authUser.disabledAt),
                  isNull(authUser.directoryDisabledAt),
                ),
              )
          : [],
        collectActivitySources({ ...baseCtx, followedIDs, tickets }),
      ]);
      const responsibleByScope = new Map<string, AttentionMember>(
        responsibleRows.map((r) => [`${r.projectId}:${r.id}`, r]),
      );
      return { tickets, responsibleByScope, activitySources };
    }),
    collectActionSources(baseCtx),
  ]);

  const receipts = new Map(receiptRows.map((row) => [row.itemId, row]));
  const { tickets, responsibleByScope, activitySources } = ticketStage;
  const items = [
    ...activitySources.map((s) =>
      mapVisibleInboxItem(s, false, userID, scopes, tickets, responsibleByScope, receipts),
    ),
    ...actionSources.map((s) =>
      mapVisibleInboxItem(s, true, userID, scopes, tickets, responsibleByScope, receipts),
    ),
  ].filter((item): item is InboxItem => item !== null);

  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  return {
    items,
    count: items.filter((item) => item.needsAction || (!item.archived && item.unread)).length,
  };
}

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
    people: (userID: string, projectID: string) =>
      database.client.begin(async (tx) => {
        await projectAuthorityIn(tx, userID, projectID);
        return peopleIn(tx, projectID);
      }),
    ticket: (userID: string, ticketID: string) =>
      database.client.begin(async (tx) => (await readTicketAttentionIn(tx, userID, ticketID)).view),
    responsibility: (
      userID: string,
      ticketID: string,
      input: z.output<typeof responsibilityInput>,
    ) =>
      database.client.begin(async (tx) => {
        const db = drizzleTransaction(tx);
        const current = await readTicketAttentionIn(tx, userID, ticketID);
        if (input.responsibleId && !current.view.people.some((p) => p.id === input.responsibleId))
          throw new CommandError("conflict", "Choose an active member of this Project.");
        const [updated] = await db
          .update(ticket)
          .set({
            responsibleUserId: input.responsibleId,
            version: sql<number>`${ticket.version} + 1`,
            updatedAt: sql`now()`,
          })
          .where(
            and(
              eq(ticket.id, ticketID),
              isNull(ticket.trashedAt),
              isNull(ticket.convertedToEpicId),
            ),
          )
          .returning({ id: ticket.id });
        if (!updated) throw new CommandError("not-found", "Ticket not found");
        if (input.responsibleId && input.responsibleId !== current.view.responsibleId)
          await setTicketFollowIn(db, ticketID, input.responsibleId, true);
        await notifyInvalidation(
          tx,
          ticketInvalidationEvents({
            projectId: current.projectID,
            ticketId: ticketID,
            planning: true,
            conversation: true,
          }),
        );
        return (await readTicketAttentionIn(tx, userID, ticketID)).view;
      }),
    follow: (userID: string, ticketID: string, following: boolean) =>
      database.client.begin(async (tx) => {
        const current = await readTicketAttentionIn(tx, userID, ticketID);
        const [updated] = await setTicketFollowIn(
          drizzleTransaction(tx),
          ticketID,
          userID,
          following,
        );
        if (!updated) throw new CommandError("not-found", "Ticket not found");
        await notifyInvalidation(
          tx,
          ticketInvalidationEvents({ projectId: current.projectID, ticketId: ticketID }),
        );
        return { ...current.view, following };
      }),
    receipt: (userID: string, input: z.output<typeof inboxReceiptInput>) => {
      const prefix = input.itemId.split(":")[0] ?? "";
      if (!prefix)
        throw new CommandError("conflict", "This Inbox item changed. Refresh before marking it.");
      if (ACTION_PREFIX_SET.has(prefix) && input.action === "archive")
        throw new CommandError(
          "conflict",
          "Resolve this request in its source. Reading does not complete it.",
        );
      return database.client.begin(async (tx) => {
        await requireActiveAccountIn(tx, userID);
        const seenEventId = input.action === "unread" ? null : input.eventId;
        const archived = input.action === "archive";
        await drizzleTransaction(tx)
          .insert(inboxReceipt)
          .values({ userId: userID, itemId: input.itemId, seenEventId, archived })
          .onConflictDoUpdate({
            target: [inboxReceipt.userId, inboxReceipt.itemId],
            set: { seenEventId, archived, updatedAt: sql`now()` },
          });
        await notifyUserInboxInvalidation(tx, userID);
      });
    },
  };
}
