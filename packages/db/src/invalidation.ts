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

const ev = (
  projectId: string,
  scope: ReadInvalidationScope,
  resourceId?: string,
  audience?: string,
): InvalidationEvent => ({
  projectId,
  scope,
  ...(resourceId !== undefined ? { resourceId } : {}),
  ...(audience !== undefined ? { audience } : {}),
});

const compact = (list: readonly (InvalidationEvent | false | "" | null | undefined)[]) =>
  list.filter((item): item is InvalidationEvent => Boolean(item));

function serializeEvent(event: InvalidationEvent): string | null {
  if ("kind" in event) {
    return event.userId ? JSON.stringify({ kind: "auth", userId: event.userId }) : null;
  }
  const resourceId = event.resourceId ?? event.projectId;
  const audience = event.audience ?? "shared";
  if (!event.projectId || !resourceId || !audience) return null;
  return JSON.stringify({ projectId: event.projectId, scope: event.scope, resourceId, audience });
}

function asDrizzle(target: InvalidationTarget): DrizzleExecutor {
  return typeof target === "function" ? drizzleTransaction(target as postgres.Sql) : target;
}

/**
 * Emit deduplicated, transaction-scoped `pg_notify('kabiro_read_invalidation', ...)`
 * notifications (delivered on COMMIT, discarded on ROLLBACK).
 */
export async function notifyInvalidation(
  target: InvalidationTarget | { readonly execute: (query: SQL) => Promise<unknown> },
  events: InvalidationEvent | readonly (InvalidationEvent | null | undefined | false)[],
): Promise<void> {
  const unique = new Set<string>();
  for (const event of Array.isArray(events) ? events : [events]) {
    const serialized = event ? serializeEvent(event) : null;
    if (serialized) unique.add(serialized);
  }
  if (unique.size === 0) return;
  const items = [...unique].map((payload) => sql`${payload}`);
  const query = sql`SELECT pg_notify(${INVALIDATION_CHANNEL}, p) FROM unnest(ARRAY[${sql.join(items, sql`, `)}]::text[]) AS p`;
  await (typeof target === "function"
    ? drizzleTransaction(target as postgres.Sql).execute(query)
    : target.execute(query));
}

async function notifyResolved<Row>(
  target: InvalidationTarget,
  id: string,
  load: (db: DrizzleExecutor) => Promise<readonly Row[]>,
  toEvents: (
    row: Row,
  ) => InvalidationEvent | readonly (InvalidationEvent | false | null | undefined)[],
): Promise<void> {
  if (!id) return;
  const db = asDrizzle(target);
  const [row] = await load(db);
  if (row) await notifyInvalidation(db, toEvents(row));
}

/** Notify auth refresh (optional) and `inbox` invalidation for every project accessible to `userId`. */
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
  const rows = access?.admin
    ? await db.select({ id: project.id }).from(project)
    : await db
        .select({ id: projectMembership.projectId })
        .from(projectMembership)
        .where(eq(projectMembership.userId, userId));
  const audiences = options?.includeShared ? [userId, "shared"] : [userId];
  await notifyInvalidation(db, [
    options?.includeAuth ? { kind: "auth", userId } : null,
    ...rows.flatMap(({ id }) => audiences.map((audience) => ev(id, "inbox", undefined, audience))),
  ]);
}

/** Notify `personal-coding` invalidation for a personal `development_workspace` (by workspaceId or attemptId). */
export async function notifyPersonalWorkspaceInvalidation(
  target: InvalidationTarget,
  selector: { readonly workspaceId: string } | { readonly attemptId: string },
): Promise<void> {
  const fields = {
    projectId: developmentWorkspace.projectId,
    id: developmentWorkspace.id,
    ownerUserId: developmentWorkspace.ownerUserId,
  };
  const personal = and(
    eq(developmentWorkspace.kind, "personal"),
    isNotNull(developmentWorkspace.ownerUserId),
  );
  const id = "workspaceId" in selector ? selector.workspaceId : selector.attemptId;
  await notifyResolved(
    target,
    id,
    (db) =>
      "workspaceId" in selector
        ? db
            .select(fields)
            .from(developmentWorkspace)
            .where(and(eq(developmentWorkspace.id, id), personal))
            .limit(1)
        : db
            .select(fields)
            .from(runtimeAttempt)
            .innerJoin(
              developmentWorkspace,
              eq(developmentWorkspace.id, runtimeAttempt.workspaceId),
            )
            .where(and(eq(runtimeAttempt.id, id), personal))
            .limit(1),
    (row) =>
      row.ownerUserId ? [ev(row.projectId, "personal-coding", row.id, row.ownerUserId)] : [],
  );
}

/** Resolve `project_id` and `ticket_id` from `kabiro.change` and emit change lifecycle invalidations. */
export async function notifyChangeById(
  target: InvalidationTarget,
  changeId: string,
  options?: { readonly releases?: boolean; readonly audience?: string },
): Promise<void> {
  await notifyResolved(
    target,
    changeId,
    (db) =>
      db
        .select({ projectId: change.projectId, ticketId: change.ticketId })
        .from(change)
        .where(eq(change.id, changeId))
        .limit(1),
    (row) =>
      changeInvalidationEvents({
        projectId: row.projectId,
        changeId,
        ticketId: row.ticketId,
        ...options,
      }),
  );
}

/** Resolve a `runtime_attempt` row and emit change/lifecycle/personal-coding invalidations. */
export async function notifyRuntimeAttemptById(
  target: InvalidationTarget,
  attemptId: string,
): Promise<void> {
  await notifyResolved(
    target,
    attemptId,
    (db) =>
      db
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
        .limit(1),
    (row) => {
      const projectId = row.changeProjectId ?? row.projectId;
      return [
        ...(row.changeId
          ? changeInvalidationEvents({ projectId, changeId: row.changeId, ticketId: row.ticketId })
          : [ev(projectId, "inbox"), ev(projectId, "lifecycle")]),
        row.workspaceId && row.workspaceProjectId && row.workspaceOwnerId
          ? ev(row.workspaceProjectId, "personal-coding", row.workspaceId, row.workspaceOwnerId)
          : null,
      ];
    },
  );
}

const MEMBERSHIP_SCOPES = ["inbox", "agents", "system", "releases", "inputs", "sources"] as const;

export function membershipInvalidationEvents(
  projectId: string,
  userId: string,
): InvalidationEvent[] {
  return [
    { kind: "auth", userId },
    ev(SYSTEM_PROJECT_ID, "projects", projectId, userId),
    ...MEMBERSHIP_SCOPES.map((scope) => ev(projectId, scope)),
  ];
}

export function projectCreatedInvalidationEvents(
  projectId: string,
  createdBy: string,
): InvalidationEvent[] {
  return [
    ev(projectId, "inbox"),
    ev(projectId, "lifecycle"),
    ev(projectId, "projects"),
    ev(SYSTEM_PROJECT_ID, "projects", projectId, createdBy),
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
  return compact([
    ev(input.projectId, "inbox", undefined, audience),
    ev(input.projectId, "ticket", input.ticketId, audience),
    input.planning && ev(input.projectId, "planning"),
    input.conversation && ev(input.projectId, "conversation", input.ticketId, audience),
  ]);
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
  return compact([
    ev(input.projectId, "inbox", undefined, audience),
    ev(input.projectId, "review", input.changeId, audience),
    input.ticketId && ev(input.projectId, "ticket", input.ticketId, audience),
    input.lifecycle !== false && ev(input.projectId, "lifecycle"),
    input.releases && ev(input.projectId, "releases"),
  ]);
}

export function conversationInvalidationEvents(input: {
  readonly projectId: string;
  readonly ticketId?: string | null;
  readonly changeId?: string | null;
  readonly audience: string;
  readonly lifecycle?: boolean;
}): InvalidationEvent[] {
  return compact([
    ev(input.projectId, "inbox", undefined, input.audience),
    ev(input.projectId, "conversation", input.ticketId ?? input.projectId, input.audience),
    input.ticketId && ev(input.projectId, "ticket", input.ticketId, input.audience),
    input.changeId && ev(input.projectId, "review", input.changeId, input.audience),
    input.lifecycle && ev(input.projectId, "lifecycle"),
  ]);
}

export function mcpSourceInvalidationEvents(input: {
  readonly scope: "system" | "project" | "personal";
  readonly projectId?: string | null;
  readonly ownerId?: string | null;
  readonly grantedProjectIds?: Iterable<string>;
}): InvalidationEvent[] {
  if (input.scope === "system") return [ev(SYSTEM_PROJECT_ID, "sources", SYSTEM_PROJECT_ID)];
  if (input.scope === "project") return input.projectId ? [ev(input.projectId, "sources")] : [];
  if (!input.ownerId) return [];
  const grants = input.grantedProjectIds ? [...input.grantedProjectIds].filter(Boolean) : [];
  return [
    ev(SYSTEM_PROJECT_ID, "sources", SYSTEM_PROJECT_ID, input.ownerId),
    ...grants.flatMap((id) => [ev(id, "sources"), ev(id, "inputs")]),
  ];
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
  const intent = asRecord(input.input)?.["intent"];
  return authority?.["visibility"] === "developer" ||
    authority?.["mode"] === "build" ||
    intent === "technical-planning" ||
    intent === "full-planning"
    ? "developer"
    : "shared";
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
