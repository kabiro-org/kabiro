import { and, eq, isNotNull, sql } from "drizzle-orm";
import type { DbExecutor } from "./client";
import { ticket } from "./schema/tickets";
import { workspace } from "./schema/workspace";

export const INVALIDATION_CHANNEL = "kabiro_read_invalidation";
export const SYSTEM_PROJECT_ID = "00000000-0000-0000-0000-000000000000";

export type ReadInvalidationScope =
  | "lifecycle"
  | "ticket"
  | "conversation"
  | "review"
  | "inbox"
  | "knowledge"
  | "system"
  | "releases"
  | "inputs"
  | "sources"
  | "personal-coding"
  | "planning"
  | "projects"
  | "usage"
  | "environments";

export type InvalidationEvent =
  | { readonly kind: "auth"; readonly userId: string }
  | {
      readonly projectId: string;
      readonly scope: ReadInvalidationScope;
      readonly resourceId?: string;
      readonly audience?: string;
    };

type Target = Pick<DbExecutor, "select" | "execute">;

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

export async function notifyInvalidation(
  target: Pick<DbExecutor, "execute">,
  events: InvalidationEvent | readonly (InvalidationEvent | null | undefined | false)[],
): Promise<void> {
  const unique = new Set<string>();
  for (const e of Array.isArray(events) ? events : [events]) {
    if (!e) continue;
    const p =
      "kind" in e
        ? e.userId && JSON.stringify({ kind: "auth", userId: e.userId })
        : e.projectId &&
          JSON.stringify({
            projectId: e.projectId,
            scope: e.scope,
            resourceId: e.resourceId ?? e.projectId,
            audience: e.audience ?? "shared",
          });
    if (p) unique.add(p);
  }
  if (!unique.size) return;
  const items = [...unique].map((p) => sql`${p}`);
  await target.execute(
    sql`SELECT pg_notify(${INVALIDATION_CHANNEL}, p) FROM unnest(ARRAY[${sql.join(items, sql`, `)}]::text[]) AS p`,
  );
}

export async function notifyUserInboxInvalidation(
  target: Pick<DbExecutor, "execute">,
  userId: string,
  options?: { readonly includeAuth?: boolean; readonly includeShared?: boolean },
) {
  if (!userId) return;
  const audiences = options?.includeShared ? [userId, "shared"] : [userId];
  await notifyInvalidation(target, [
    options?.includeAuth ? { kind: "auth", userId } : null,
    ...audiences.map((a) => ev(SYSTEM_PROJECT_ID, "inbox", undefined, a)),
  ]);
}

export async function notifyPersonalWorkspaceInvalidation(
  target: Target,
  selector: { readonly workspaceId: string } | { readonly attemptId: string },
) {
  const id = "workspaceId" in selector ? selector.workspaceId : selector.attemptId;
  if (!id) return;
  const [r] = await target
    .select({ p: workspace.projectId, id: workspace.id, u: workspace.ownerUserId })
    .from(workspace)
    .where(
      and(eq(workspace.id, id), eq(workspace.kind, "personal"), isNotNull(workspace.ownerUserId)),
    )
    .limit(1);
  if (r?.u) await notifyInvalidation(target, ev(r.p, "personal-coding", r.id, r.u));
}

export async function notifyChangeById(
  target: Target,
  ticketId: string,
  options?: {
    readonly releases?: boolean;
    readonly audience?: string;
    readonly reviewOnly?: boolean;
  },
) {
  if (!ticketId) return;
  const [r] = await target
    .select({ p: ticket.projectId })
    .from(ticket)
    .where(eq(ticket.id, ticketId))
    .limit(1);
  if (!r) return;
  await notifyInvalidation(
    target,
    options?.reviewOnly
      ? ev(r.p, "review", ticketId, options.audience ?? "shared")
      : changeInvalidationEvents({ projectId: r.p, changeId: ticketId, ticketId, ...options }),
  );
}

export async function notifyRuntimeAttemptById(target: Target, workspaceId: string) {
  if (!workspaceId) return;
  const [r] = await target
    .select({
      p: workspace.projectId,
      t: workspace.ticketId,
      k: workspace.kind,
      u: workspace.ownerUserId,
    })
    .from(workspace)
    .where(eq(workspace.id, workspaceId))
    .limit(1);
  if (!r) return;
  await notifyInvalidation(target, [
    ...(r.k === "publication"
      ? [ev(r.p, "system"), ev(r.p, "releases")]
      : r.t
        ? changeInvalidationEvents({ projectId: r.p, changeId: r.t, ticketId: r.t })
        : [ev(r.p, "inbox"), ev(r.p, "lifecycle")]),
    r.k === "personal" && r.u ? ev(r.p, "personal-coding", workspaceId, r.u) : null,
  ]);
}

export const membershipInvalidationEvents = (
  projectId: string,
  userId: string,
): InvalidationEvent[] => [
  { kind: "auth", userId },
  ev(SYSTEM_PROJECT_ID, "projects", projectId, userId),
  ...(["inbox", "system", "releases", "inputs", "sources"] as const).map((s) => ev(projectId, s)),
];

export const projectCreatedInvalidationEvents = (
  projectId: string,
  createdBy: string,
): InvalidationEvent[] => [
  ev(projectId, "inbox"),
  ev(projectId, "lifecycle"),
  ev(projectId, "projects"),
  ev(SYSTEM_PROJECT_ID, "projects", projectId, createdBy),
];

export const ticketInvalidationEvents = (i: {
  readonly projectId: string;
  readonly ticketId: string;
  readonly audience?: string;
  readonly planning?: boolean;
  readonly conversation?: boolean;
}): InvalidationEvent[] =>
  compact([
    ev(i.projectId, "inbox", undefined, i.audience ?? "shared"),
    ev(i.projectId, "ticket", i.ticketId, i.audience ?? "shared"),
    i.planning && ev(i.projectId, "planning"),
    i.conversation && ev(i.projectId, "conversation", i.ticketId, i.audience ?? "shared"),
  ]);

export const changeInvalidationEvents = (i: {
  readonly projectId: string;
  readonly changeId: string;
  readonly ticketId?: string | null;
  readonly audience?: string;
  readonly releases?: boolean;
  readonly lifecycle?: boolean;
}): InvalidationEvent[] =>
  compact([
    ev(i.projectId, "inbox", undefined, i.audience ?? "shared"),
    ev(i.projectId, "review", i.changeId, i.audience ?? "shared"),
    i.ticketId && ev(i.projectId, "ticket", i.ticketId, i.audience ?? "shared"),
    i.lifecycle !== false && ev(i.projectId, "lifecycle"),
    i.releases && ev(i.projectId, "releases"),
  ]);

export const conversationInvalidationEvents = (i: {
  readonly projectId: string;
  readonly ticketId?: string | null;
  readonly changeId?: string | null;
  readonly audience: string;
  readonly lifecycle?: boolean;
}): InvalidationEvent[] =>
  compact([
    ev(i.projectId, "inbox", undefined, i.audience),
    ev(i.projectId, "conversation", i.ticketId ?? i.projectId, i.audience),
    i.ticketId && ev(i.projectId, "ticket", i.ticketId, i.audience),
    i.changeId && ev(i.projectId, "review", i.changeId, i.audience),
    i.lifecycle && ev(i.projectId, "lifecycle"),
  ]);

export function mcpSourceInvalidationEvents(i: {
  readonly scope: "system" | "project" | "personal";
  readonly projectId?: string | null;
  readonly ownerId?: string | null;
  readonly grantedProjectIds?: Iterable<string>;
}): InvalidationEvent[] {
  if (i.scope === "system") return [ev(SYSTEM_PROJECT_ID, "sources", SYSTEM_PROJECT_ID)];
  if (i.scope === "project") return i.projectId ? [ev(i.projectId, "sources")] : [];
  if (!i.ownerId) return [];
  return [
    ev(SYSTEM_PROJECT_ID, "sources", SYSTEM_PROJECT_ID, i.ownerId),
    ...[...(i.grantedProjectIds ?? [])]
      .filter(Boolean)
      .flatMap((id) => [ev(id, "sources"), ev(id, "inputs")]),
  ];
}
