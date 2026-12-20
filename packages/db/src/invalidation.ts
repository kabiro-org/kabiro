import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { DbExecutor } from "./client";
import { ticket } from "./schema/tickets";
import { workspace } from "./schema/workspace";

export const INVALIDATION_CHANNEL = "kabiro_read_invalidation";
export const SYSTEM_PROJECT_ID = "00000000-0000-0000-0000-000000000000";

const READ_INVALIDATION_SCOPES = [
  "lifecycle",
  "ticket",
  "conversation",
  "review",
  "inbox",
  "knowledge",
  "system",
  "releases",
  "inputs",
  "sources",
  "personal-coding",
  "planning",
  "projects",
  "usage",
  "environments",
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

type InvalidationTarget = Pick<DbExecutor, "select" | "execute">;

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
  return event.projectId && resourceId && audience
    ? JSON.stringify({ projectId: event.projectId, scope: event.scope, resourceId, audience })
    : null;
}

/**
 * Emit deduplicated, transaction-scoped `pg_notify('kabiro_read_invalidation', ...)`
 * notifications (delivered on COMMIT, discarded on ROLLBACK).
 */
export async function notifyInvalidation(
  target: Pick<DbExecutor, "execute">,
  events: InvalidationEvent | readonly (InvalidationEvent | null | undefined | false)[],
): Promise<void> {
  const unique = new Set<string>();
  for (const event of Array.isArray(events) ? events : [events]) {
    const serialized = event ? serializeEvent(event) : null;
    if (serialized) unique.add(serialized);
  }
  if (unique.size === 0) return;
  const items = [...unique].map((payload) => sql`${payload}`);
  await target.execute(
    sql`SELECT pg_notify(${INVALIDATION_CHANNEL}, p) FROM unnest(ARRAY[${sql.join(items, sql`, `)}]::text[]) AS p`,
  );
}

async function notifyResolved<Row>(
  target: InvalidationTarget,
  id: string,
  load: (db: InvalidationTarget) => Promise<readonly Row[]>,
  toEvents: (
    row: Row,
  ) => InvalidationEvent | readonly (InvalidationEvent | false | null | undefined)[],
): Promise<void> {
  if (!id) return;
  const [row] = await load(target);
  if (row) await notifyInvalidation(target, toEvents(row));
}

/** Notify auth refresh (optional) and a single system-scoped `inbox` invalidation for `userId`. */
export async function notifyUserInboxInvalidation(
  target: Pick<DbExecutor, "execute">,
  userId: string,
  options?: { readonly includeAuth?: boolean; readonly includeShared?: boolean },
): Promise<void> {
  if (!userId) return;
  const audiences = options?.includeShared ? [userId, "shared"] : [userId];
  await notifyInvalidation(target, [
    options?.includeAuth ? { kind: "auth", userId } : null,
    ...audiences.map((audience) => ev(SYSTEM_PROJECT_ID, "inbox", undefined, audience)),
  ]);
}

/** Notify `personal-coding` invalidation for a personal workspace. */
export async function notifyPersonalWorkspaceInvalidation(
  target: InvalidationTarget,
  selector: { readonly workspaceId: string } | { readonly attemptId: string },
): Promise<void> {
  const id = "workspaceId" in selector ? selector.workspaceId : selector.attemptId;
  await notifyResolved(
    target,
    id,
    (db) =>
      db
        .select({
          projectId: workspace.projectId,
          id: workspace.id,
          ownerUserId: workspace.ownerUserId,
        })
        .from(workspace)
        .where(
          and(
            eq(workspace.id, id),
            eq(workspace.kind, "personal"),
            isNotNull(workspace.ownerUserId),
          ),
        )
        .limit(1),
    (row) =>
      row.ownerUserId ? [ev(row.projectId, "personal-coding", row.id, row.ownerUserId)] : [],
  );
}

/** Resolve `project_id` from `kabiro.ticket` and emit ticket delivery invalidations. */
export async function notifyChangeById(
  target: InvalidationTarget,
  ticketId: string,
  options?: {
    readonly releases?: boolean;
    readonly audience?: string;
    readonly reviewOnly?: boolean;
  },
): Promise<void> {
  await notifyResolved(
    target,
    ticketId,
    (db) =>
      db
        .select({ projectId: ticket.projectId, ticketId: ticket.id })
        .from(ticket)
        .where(eq(ticket.id, ticketId))
        .limit(1),
    (row) =>
      options?.reviewOnly
        ? [ev(row.projectId, "review", ticketId, options.audience ?? "shared")]
        : changeInvalidationEvents({
            projectId: row.projectId,
            changeId: ticketId,
            ticketId: row.ticketId,
            ...options,
          }),
  );
}

/** Resolve a `workspace` row and emit lifecycle/personal-coding invalidations. */
export async function notifyRuntimeAttemptById(
  target: InvalidationTarget,
  workspaceId: string,
): Promise<void> {
  await notifyResolved(
    target,
    workspaceId,
    (db) =>
      db
        .select({
          projectId: workspace.projectId,
          ticketId: workspace.ticketId,
          kind: workspace.kind,
          ownerUserId: workspace.ownerUserId,
        })
        .from(workspace)
        .where(eq(workspace.id, workspaceId))
        .limit(1),
    (row) => [
      ...(row.ticketId
        ? changeInvalidationEvents({
            projectId: row.projectId,
            changeId: row.ticketId,
            ticketId: row.ticketId,
          })
        : [ev(row.projectId, "inbox"), ev(row.projectId, "lifecycle")]),
      row.kind === "personal" && row.ownerUserId
        ? ev(row.projectId, "personal-coding", workspaceId, row.ownerUserId)
        : null,
    ],
  );
}

const MEMBERSHIP_SCOPES = ["inbox", "system", "releases", "inputs", "sources"] as const;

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
