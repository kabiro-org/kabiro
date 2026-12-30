import { eq, sql } from "drizzle-orm";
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
  | "agent"
  | "personal-coding"
  | "planning"
  | "projects"
  | "usage"
  | "policy"
  | "environments";

export type InboxPushEvent = {
  readonly kind: "push";
  readonly userIds: readonly string[];
  readonly itemKey: string;
  readonly projectId: string;
  readonly ticketId: string | null;
  readonly title: string;
  readonly preview: string;
  readonly target: "ticket" | "conversation" | "review" | "coding";
};

export type InvalidationEvent =
  | { readonly kind: "auth"; readonly userId: string }
  | InboxPushEvent
  | {
      readonly projectId: string;
      readonly scope: ReadInvalidationScope;
      readonly resourceId?: string;
      readonly audience?: string;
    };

type Target = Pick<DbExecutor, "select" | "execute">;
type MaybeEvent = InvalidationEvent | false | "" | null | undefined;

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
const compact = (list: readonly MaybeEvent[]) =>
  list.filter((item): item is InvalidationEvent => Boolean(item));

const PUSH_BATCH_SIZE = 64;

function serializeInvalidationEvent(e: InvalidationEvent): string[] {
  if ("kind" in e) {
    if (e.kind === "auth")
      return e.userId ? [JSON.stringify({ kind: "auth", userId: e.userId })] : [];
    const payloads: string[] = [];
    for (let i = 0; i < e.userIds.length; i += PUSH_BATCH_SIZE) {
      const batch = e.userIds.slice(i, i + PUSH_BATCH_SIZE);
      if (batch.length)
        payloads.push(
          JSON.stringify({
            kind: "push",
            userIds: batch,
            itemKey: e.itemKey,
            projectId: e.projectId,
            ticketId: e.ticketId,
            title: e.title.slice(0, 180),
            preview: e.preview.slice(0, 240),
            target: e.target,
          }),
        );
    }
    return payloads;
  }
  return e.projectId
    ? [
        JSON.stringify({
          projectId: e.projectId,
          scope: e.scope,
          resourceId: e.resourceId ?? e.projectId,
          audience: e.audience ?? "shared",
        }),
      ]
    : [];
}

export async function notifyInvalidation(
  target: Pick<DbExecutor, "execute">,
  events: InvalidationEvent | readonly MaybeEvent[],
): Promise<void> {
  const unique = new Set<string>();
  for (const e of Array.isArray(events) ? events : [events]) {
    if (!e) continue;
    for (const payload of serializeInvalidationEvent(e)) unique.add(payload);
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
  await notifyInvalidation(target, [
    options?.includeAuth && { kind: "auth", userId },
    ev(SYSTEM_PROJECT_ID, "inbox", undefined, userId),
    options?.includeShared && ev(SYSTEM_PROJECT_ID, "inbox", undefined, "shared"),
  ]);
}

const loadWorkspace = async (target: Target, id: string) =>
  (
    await target
      .select({
        p: workspace.projectId,
        t: workspace.ticketId,
        k: workspace.kind,
        u: workspace.ownerUserId,
      })
      .from(workspace)
      .where(eq(workspace.id, id))
      .limit(1)
  )[0];

export async function notifyPersonalWorkspaceInvalidation(
  target: Target,
  { workspaceId }: { readonly workspaceId: string },
) {
  const r = workspaceId ? await loadWorkspace(target, workspaceId) : undefined;
  if (r?.k === "personal" && r.u)
    await notifyInvalidation(target, ev(r.p, "personal-coding", workspaceId, r.u));
}

export async function notifyAgentActivity(
  target: Pick<DbExecutor, "execute">,
  projectId: string,
  changeId: string,
) {
  if (!projectId || !changeId) return;
  await notifyInvalidation(target, ev(projectId, "agent", changeId));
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
  const r = workspaceId ? await loadWorkspace(target, workspaceId) : undefined;
  if (!r) return;
  await notifyInvalidation(target, [
    ...(r.k === "publication"
      ? [ev(r.p, "system"), ev(r.p, "releases")]
      : r.t
        ? changeInvalidationEvents({ projectId: r.p, changeId: r.t, ticketId: r.t })
        : [ev(r.p, "inbox"), ev(r.p, "lifecycle")]),
    r.k === "personal" && r.u && ev(r.p, "personal-coding", workspaceId, r.u),
  ]);
}

export const membershipInvalidationEvents = (projectId: string, userId: string) => [
  { kind: "auth" as const, userId },
  ev(SYSTEM_PROJECT_ID, "projects", projectId, userId),
  ...(["inbox", "system", "releases", "inputs"] as const).map((s) => ev(projectId, s)),
];

export const projectCreatedInvalidationEvents = (projectId: string, createdBy: string) => [
  ...(["inbox", "lifecycle", "projects"] as const).map((s) => ev(projectId, s)),
  ev(SYSTEM_PROJECT_ID, "projects", projectId, createdBy),
];

export const ticketInvalidationEvents = (i: {
  readonly projectId: string;
  readonly ticketId: string;
  readonly audience?: string;
  readonly planning?: boolean;
  readonly conversation?: boolean;
}) => {
  const aud = i.audience ?? "shared";
  return compact([
    ev(i.projectId, "inbox", undefined, aud),
    ev(i.projectId, "ticket", i.ticketId, aud),
    i.planning && ev(i.projectId, "planning"),
    i.conversation && ev(i.projectId, "conversation", i.ticketId, aud),
  ]);
};

export const changeInvalidationEvents = (i: {
  readonly projectId: string;
  readonly changeId: string;
  readonly ticketId?: string | null;
  readonly audience?: string;
  readonly releases?: boolean;
  readonly lifecycle?: boolean;
}) => {
  const aud = i.audience ?? "shared";
  return compact([
    ev(i.projectId, "inbox", undefined, aud),
    ev(i.projectId, "review", i.changeId, aud),
    ev(i.projectId, "agent", i.changeId, aud),
    i.ticketId && ev(i.projectId, "ticket", i.ticketId, aud),
    i.lifecycle !== false && ev(i.projectId, "lifecycle"),
    i.releases && ev(i.projectId, "releases"),
  ]);
};

export const conversationInvalidationEvents = (i: {
  readonly projectId: string;
  readonly ticketId?: string | null;
  readonly changeId?: string | null;
  readonly audience: string;
  readonly lifecycle?: boolean;
}) =>
  compact([
    ev(i.projectId, "inbox", undefined, i.audience),
    ev(i.projectId, "conversation", i.ticketId ?? i.projectId, i.audience),
    i.ticketId && ev(i.projectId, "ticket", i.ticketId, i.audience),
    i.changeId && ev(i.projectId, "review", i.changeId, i.audience),
    i.lifecycle && ev(i.projectId, "lifecycle"),
  ]);
