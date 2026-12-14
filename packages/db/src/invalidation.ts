import { and, eq, isNotNull, type SQL, sql } from "drizzle-orm";
import type postgres from "postgres";
import { drizzleTransaction } from "./client";
import { accountAccess } from "./schema/access";
import { change } from "./schema/delivery";
import { project, projectMembership } from "./schema/projects";
import { runtimeAttempt } from "./schema/runtime";
import { developmentWorkspace } from "./schema/workspace";

export const INVALIDATION_CHANNEL = "kabiro_read_invalidation";
export const SYSTEM_PROJECT_ID = "00000000-0000-0000-0000-000000000000";

export const READ_INVALIDATION_SCOPES = [
  "lifecycle",
  "ticket",
  "conversation",
  "review",
  "inbox",
  "knowledge",
  "agents",
  "system",
  "releases",
  "inputs",
  "sources",
  "personal-coding",
  "planning",
  "projects",
  "usage",
] as const;

export type ReadInvalidationScope = (typeof READ_INVALIDATION_SCOPES)[number];

export type InvalidationEvent =
  | { readonly kind: "auth"; readonly userId: string }
  | {
      readonly projectId: string;
      readonly scope: ReadInvalidationScope;
      readonly resourceId?: string;
      readonly audience?: string;
    };

type DrizzleExecutor = Pick<ReturnType<typeof drizzleTransaction>, "select" | "execute">;

export type InvalidationTarget =
  | postgres.Sql
  | postgres.TransactionSql
  | postgres.ReservedSql
  | DrizzleExecutor;

function serializeEvent(event: InvalidationEvent): string | null {
  if ("kind" in event) {
    if (!event.userId) return null;
    return JSON.stringify({ kind: "auth", userId: event.userId });
  }
  const resourceId = event.resourceId ?? event.projectId;
  const audience = event.audience ?? "shared";
  if (!event.projectId || !resourceId || !audience) return null;
  return JSON.stringify({
    projectId: event.projectId,
    scope: event.scope,
    resourceId,
    audience,
  });
}

function asDrizzle(target: InvalidationTarget): DrizzleExecutor {
  return typeof target === "function" ? drizzleTransaction(target as postgres.Sql) : target;
}

/**
 * Emit deduplicated, transaction-scoped `pg_notify('kabiro_read_invalidation', ...)`
 * notifications. PostgreSQL buffers NOTIFY in memory and delivers only on COMMIT
 * (discarding automatically on ROLLBACK), preserving atomic read invalidation.
 */
export async function notifyInvalidation(
  target: InvalidationTarget | { readonly execute: (query: SQL) => Promise<unknown> },
  events: InvalidationEvent | readonly (InvalidationEvent | null | undefined | false)[],
): Promise<void> {
  const list = Array.isArray(events) ? events : [events];
  const unique = new Set<string>();
  for (const event of list) {
    if (!event) continue;
    const serialized = serializeEvent(event);
    if (serialized) unique.add(serialized);
  }
  if (unique.size === 0) return;
  const items = [...unique].map((payload) => sql`${payload}`);
  const query = sql`SELECT pg_notify(${INVALIDATION_CHANNEL}, p) FROM unnest(ARRAY[${sql.join(items, sql`, `)}]::text[]) AS p`;
  await (typeof target === "function"
    ? drizzleTransaction(target as postgres.Sql).execute(query)
    : target.execute(query));
}

/**
 * Notify auth refresh (optional) and `inbox` invalidation for every project
 * currently accessible to `userId` (either by membership or administrator access).
 */
export async function notifyUserInboxInvalidation(
  target: InvalidationTarget,
  userId: string,
  options?: { readonly includeAuth?: boolean; readonly includeShared?: boolean },
): Promise<void> {
  if (!userId) return;
  const db = asDrizzle(target);
  const [access] = await db
    .select({ admin: accountAccess.administratorSince })
    .from(accountAccess)
    .where(eq(accountAccess.userId, userId))
    .limit(1);
  const projectIds = access?.admin
    ? (await db.select({ id: project.id }).from(project)).map((row) => row.id)
    : (
        await db
          .select({ id: projectMembership.projectId })
          .from(projectMembership)
          .where(eq(projectMembership.userId, userId))
      ).map((row) => row.id);
  const audiences = options?.includeShared ? [userId, "shared"] : [userId];
  await notifyInvalidation(db, [
    options?.includeAuth ? { kind: "auth", userId } : null,
    ...projectIds.flatMap((projectId) =>
      audiences.map((audience) => ({ projectId, scope: "inbox" as const, audience })),
    ),
  ]);
}

/**
 * Notify personal-coding invalidation for a personal `development_workspace`
 * (resolved by `workspaceId` or `runtime_attempt.id`).
 */
export async function notifyPersonalWorkspaceInvalidation(
  target: InvalidationTarget,
  selector: { readonly workspaceId: string } | { readonly attemptId: string },
): Promise<void> {
  const db = asDrizzle(target);
  const fields = {
    projectId: developmentWorkspace.projectId,
    id: developmentWorkspace.id,
    ownerUserId: developmentWorkspace.ownerUserId,
  };
  const personal = and(
    eq(developmentWorkspace.kind, "personal"),
    isNotNull(developmentWorkspace.ownerUserId),
  );
  let row: { projectId: string; id: string; ownerUserId: string | null } | undefined;
  if ("workspaceId" in selector) {
    if (!selector.workspaceId) return;
    [row] = await db
      .select(fields)
      .from(developmentWorkspace)
      .where(and(eq(developmentWorkspace.id, selector.workspaceId), personal))
      .limit(1);
  } else {
    if (!selector.attemptId) return;
    [row] = await db
      .select(fields)
      .from(runtimeAttempt)
      .innerJoin(developmentWorkspace, eq(developmentWorkspace.id, runtimeAttempt.workspaceId))
      .where(and(eq(runtimeAttempt.id, selector.attemptId), personal))
      .limit(1);
  }
  if (!row?.ownerUserId) return;
  await notifyInvalidation(db, {
    projectId: row.projectId,
    scope: "personal-coding",
    resourceId: row.id,
    audience: row.ownerUserId,
  });
}

/**
 * Resolve `project_id` and `ticket_id` from `kabiro.change` and emit standard
 * change lifecycle invalidations (`inbox`, `lifecycle`, `review`, `ticket`,
 * and optionally `releases`).
 */
export async function notifyChangeById(
  target: InvalidationTarget,
  changeId: string,
  options?: { readonly releases?: boolean; readonly audience?: string },
): Promise<void> {
  if (!changeId) return;
  const db = asDrizzle(target);
  const [row] = await db
    .select({ projectId: change.projectId, ticketId: change.ticketId })
    .from(change)
    .where(eq(change.id, changeId))
    .limit(1);
  if (!row) return;
  await notifyInvalidation(
    db,
    changeInvalidationEvents({
      projectId: row.projectId,
      changeId,
      ticketId: row.ticketId,
      ...options,
    }),
  );
}

/**
 * Resolve `project_id`, `ticket_id`, `change_id`, and `workspace_id` from a
 * `runtime_attempt` row and emit `inbox`, `lifecycle`, optional `ticket`,
 * optional `review`, and optional `personal-coding`.
 */
export async function notifyRuntimeAttemptById(
  target: InvalidationTarget,
  attemptId: string,
): Promise<void> {
  if (!attemptId) return;
  const db = asDrizzle(target);
  const [row] = await db
    .select({
      projectId: runtimeAttempt.projectId,
      changeId: runtimeAttempt.changeId,
      changeProjectId: change.projectId,
      ticketId: change.ticketId,
      workspaceId: developmentWorkspace.id,
      workspaceProjectId: developmentWorkspace.projectId,
      workspaceOwnerId: developmentWorkspace.ownerUserId,
    })
    .from(runtimeAttempt)
    .leftJoin(change, eq(change.id, runtimeAttempt.changeId))
    .leftJoin(
      developmentWorkspace,
      and(
        eq(developmentWorkspace.id, runtimeAttempt.workspaceId),
        eq(developmentWorkspace.kind, "personal"),
        isNotNull(developmentWorkspace.ownerUserId),
      ),
    )
    .where(eq(runtimeAttempt.id, attemptId))
    .limit(1);
  if (!row) return;
  const projectId = row.changeProjectId ?? row.projectId;
  await notifyInvalidation(db, [
    ...(row.changeId
      ? changeInvalidationEvents({ projectId, changeId: row.changeId, ticketId: row.ticketId })
      : [
          { projectId, scope: "inbox" as const },
          { projectId, scope: "lifecycle" as const },
        ]),
    row.workspaceId && row.workspaceProjectId && row.workspaceOwnerId
      ? {
          projectId: row.workspaceProjectId,
          scope: "personal-coding" as const,
          resourceId: row.workspaceId,
          audience: row.workspaceOwnerId,
        }
      : null,
  ]);
}

export function membershipInvalidationEvents(
  projectId: string,
  userId: string,
): InvalidationEvent[] {
  return [
    { kind: "auth", userId },
    { projectId: SYSTEM_PROJECT_ID, scope: "projects", resourceId: projectId, audience: userId },
    { projectId, scope: "inbox" },
    { projectId, scope: "agents" },
    { projectId, scope: "system" },
    { projectId, scope: "releases" },
    { projectId, scope: "inputs" },
    { projectId, scope: "sources" },
  ];
}

export function projectCreatedInvalidationEvents(
  projectId: string,
  createdBy: string,
): InvalidationEvent[] {
  return [
    { projectId, scope: "inbox" },
    { projectId, scope: "lifecycle" },
    { projectId, scope: "projects" },
    { projectId: SYSTEM_PROJECT_ID, scope: "projects", resourceId: projectId, audience: createdBy },
  ];
}

export function ticketInvalidationEvents(input: {
  readonly projectId: string;
  readonly ticketId: string;
  readonly audience?: string;
  readonly planning?: boolean;
  readonly conversation?: boolean;
}): InvalidationEvent[] {
  const audience = input.audience ?? "shared";
  const events: InvalidationEvent[] = [
    { projectId: input.projectId, scope: "inbox", audience },
    { projectId: input.projectId, scope: "ticket", resourceId: input.ticketId, audience },
  ];
  if (input.planning) {
    events.push({ projectId: input.projectId, scope: "planning" });
  }
  if (input.conversation) {
    events.push({
      projectId: input.projectId,
      scope: "conversation",
      resourceId: input.ticketId,
      audience,
    });
  }
  return events;
}

export function changeInvalidationEvents(input: {
  readonly projectId: string;
  readonly changeId: string;
  readonly ticketId?: string | null;
  readonly audience?: string;
  readonly releases?: boolean;
  readonly lifecycle?: boolean;
}): InvalidationEvent[] {
  const audience = input.audience ?? "shared";
  const events: InvalidationEvent[] = [
    { projectId: input.projectId, scope: "inbox", audience },
    { projectId: input.projectId, scope: "review", resourceId: input.changeId, audience },
  ];
  if (input.ticketId) {
    events.push({
      projectId: input.projectId,
      scope: "ticket",
      resourceId: input.ticketId,
      audience,
    });
  }
  if (input.lifecycle !== false) {
    events.push({ projectId: input.projectId, scope: "lifecycle" });
  }
  if (input.releases) {
    events.push({ projectId: input.projectId, scope: "releases" });
  }
  return events;
}

export function conversationInvalidationEvents(input: {
  readonly projectId: string;
  readonly ticketId?: string | null;
  readonly changeId?: string | null;
  readonly audience: string;
  readonly lifecycle?: boolean;
}): InvalidationEvent[] {
  const events: InvalidationEvent[] = [
    { projectId: input.projectId, scope: "inbox", audience: input.audience },
    {
      projectId: input.projectId,
      scope: "conversation",
      resourceId: input.ticketId ?? input.projectId,
      audience: input.audience,
    },
  ];
  if (input.ticketId) {
    events.push({
      projectId: input.projectId,
      scope: "ticket",
      resourceId: input.ticketId,
      audience: input.audience,
    });
  }
  if (input.changeId) {
    events.push({
      projectId: input.projectId,
      scope: "review",
      resourceId: input.changeId,
      audience: input.audience,
    });
  }
  if (input.lifecycle) {
    events.push({ projectId: input.projectId, scope: "lifecycle" });
  }
  return events;
}

export function mcpSourceInvalidationEvents(input: {
  readonly scope: "system" | "project" | "personal";
  readonly projectId?: string | null;
  readonly ownerId?: string | null;
  readonly grantedProjectIds?: Iterable<string>;
}): InvalidationEvent[] {
  if (input.scope === "system") {
    return [{ projectId: SYSTEM_PROJECT_ID, scope: "sources", resourceId: SYSTEM_PROJECT_ID }];
  }
  if (input.scope === "project") {
    return input.projectId ? [{ projectId: input.projectId, scope: "sources" }] : [];
  }
  if (!input.ownerId) return [];
  const events: InvalidationEvent[] = [
    {
      projectId: SYSTEM_PROJECT_ID,
      scope: "sources",
      resourceId: SYSTEM_PROJECT_ID,
      audience: input.ownerId,
    },
  ];
  if (input.grantedProjectIds) {
    for (const grantProjectId of input.grantedProjectIds) {
      if (!grantProjectId) continue;
      events.push(
        { projectId: grantProjectId, scope: "sources" },
        { projectId: grantProjectId, scope: "inputs" },
      );
    }
  }
  return events;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function agentTurnAudience(input: {
  readonly ticketId?: string | null;
  readonly createdBy?: string | null;
  readonly authority?: unknown;
  readonly input?: unknown;
}): string | null {
  if (!input.ticketId) return input.createdBy ?? null;
  const authority = asRecord(input.authority);
  const turnInput = asRecord(input.input);
  const visibility = authority?.["visibility"];
  const mode = authority?.["mode"];
  const intent = turnInput?.["intent"];
  if (
    visibility === "developer" ||
    mode === "build" ||
    intent === "technical-planning" ||
    intent === "full-planning"
  ) {
    return "developer";
  }
  return "shared";
}

export function agentTurnInvalidationEvents(row: {
  readonly projectId: string;
  readonly ticketId?: string | null;
  readonly changeId?: string | null;
  readonly createdBy?: string | null;
  readonly authority?: unknown;
  readonly input?: unknown;
}): InvalidationEvent[] {
  const audience = agentTurnAudience(row);
  if (!row.projectId || !audience) return [];
  return conversationInvalidationEvents({
    projectId: row.projectId,
    ticketId: row.ticketId ?? null,
    changeId: row.changeId ?? null,
    audience,
    lifecycle: Boolean(row.changeId),
  });
}
