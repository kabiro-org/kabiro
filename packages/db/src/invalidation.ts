import { type SQL, sql } from "drizzle-orm";
import type postgres from "postgres";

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

export type InvalidationTarget =
  | postgres.Sql
  | postgres.TransactionSql
  | postgres.ReservedSql
  | { readonly execute: (query: SQL) => Promise<unknown> };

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

/**
 * Emit deduplicated, transaction-scoped `pg_notify('kabiro_read_invalidation', ...)`
 * notifications. PostgreSQL buffers NOTIFY in memory and delivers only on COMMIT
 * (discarding automatically on ROLLBACK), preserving atomic read invalidation.
 */
export async function notifyInvalidation(
  target: InvalidationTarget,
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
  const payloads = [...unique];
  if (typeof target === "function") {
    await target`SELECT pg_notify(${INVALIDATION_CHANNEL}, p) FROM unnest(${payloads}::text[]) AS p`;
    return;
  }
  const items = payloads.map((payload) => sql`${payload}`);
  await target.execute(
    sql`SELECT pg_notify(${INVALIDATION_CHANNEL}, p) FROM unnest(ARRAY[${sql.join(items, sql`, `)}]::text[]) AS p`,
  );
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
  const includeAuth = options?.includeAuth === true;
  const audiences = options?.includeShared ? [userId, "shared"] : [userId];
  if (typeof target === "function") {
    await target`
      SELECT pg_notify(${INVALIDATION_CHANNEL}, payload)
      FROM (
        SELECT json_build_object('kind', 'auth', 'userId', ${userId}::uuid)::text AS payload
        WHERE ${includeAuth}::boolean
        UNION ALL
        SELECT json_build_object('projectId', p.id, 'scope', 'inbox', 'resourceId', p.id, 'audience', a)::text
        FROM kabiro.project p
        CROSS JOIN unnest(${audiences}::text[]) AS a
        WHERE EXISTS (
          SELECT 1 FROM kabiro.project_membership m
          WHERE m.project_id = p.id AND m.user_id = ${userId}::uuid
        ) OR EXISTS (
          SELECT 1 FROM kabiro.account_access aa
          WHERE aa.user_id = ${userId}::uuid AND aa.administrator_since IS NOT NULL
        )
      ) AS notifications
    `;
    return;
  }
  const audienceItems = audiences.map((audience) => sql`${audience}`);
  await target.execute(sql`
    SELECT pg_notify(${INVALIDATION_CHANNEL}, payload)
    FROM (
      SELECT json_build_object('kind', 'auth', 'userId', ${userId}::uuid)::text AS payload
      WHERE ${includeAuth}::boolean
      UNION ALL
      SELECT json_build_object('projectId', p.id, 'scope', 'inbox', 'resourceId', p.id, 'audience', a)::text
      FROM kabiro.project p
      CROSS JOIN unnest(ARRAY[${sql.join(audienceItems, sql`, `)}]::text[]) AS a
      WHERE EXISTS (
        SELECT 1 FROM kabiro.project_membership m
        WHERE m.project_id = p.id AND m.user_id = ${userId}::uuid
      ) OR EXISTS (
        SELECT 1 FROM kabiro.account_access aa
        WHERE aa.user_id = ${userId}::uuid AND aa.administrator_since IS NOT NULL
      )
    ) AS notifications
  `);
}

/**
 * Notify personal-coding invalidation for a personal `development_workspace`
 * (resolved by `workspaceId` or `runtime_attempt.id`).
 */
export async function notifyPersonalWorkspaceInvalidation(
  target: InvalidationTarget,
  selector: { readonly workspaceId: string } | { readonly attemptId: string },
): Promise<void> {
  if ("workspaceId" in selector) {
    if (!selector.workspaceId) return;
    if (typeof target === "function") {
      await target`
        SELECT pg_notify(
          ${INVALIDATION_CHANNEL},
          json_build_object('projectId', w.project_id, 'scope', 'personal-coding', 'resourceId', w.id, 'audience', w.owner_user_id::text)::text
        )
        FROM kabiro.development_workspace w
        WHERE w.id = ${selector.workspaceId}::uuid
          AND w.kind = 'personal'
          AND w.owner_user_id IS NOT NULL
      `;
      return;
    }
    await target.execute(sql`
      SELECT pg_notify(
        ${INVALIDATION_CHANNEL},
        json_build_object('projectId', w.project_id, 'scope', 'personal-coding', 'resourceId', w.id, 'audience', w.owner_user_id::text)::text
      )
      FROM kabiro.development_workspace w
      WHERE w.id = ${selector.workspaceId}::uuid
        AND w.kind = 'personal'
        AND w.owner_user_id IS NOT NULL
    `);
    return;
  }
  if (!selector.attemptId) return;
  if (typeof target === "function") {
    await target`
      SELECT pg_notify(
        ${INVALIDATION_CHANNEL},
        json_build_object('projectId', w.project_id, 'scope', 'personal-coding', 'resourceId', w.id, 'audience', w.owner_user_id::text)::text
      )
      FROM kabiro.runtime_attempt a
      JOIN kabiro.development_workspace w ON w.id = a.workspace_id
      WHERE a.id = ${selector.attemptId}::uuid
        AND w.kind = 'personal'
        AND w.owner_user_id IS NOT NULL
    `;
    return;
  }
  await target.execute(sql`
    SELECT pg_notify(
      ${INVALIDATION_CHANNEL},
      json_build_object('projectId', w.project_id, 'scope', 'personal-coding', 'resourceId', w.id, 'audience', w.owner_user_id::text)::text
    )
    FROM kabiro.runtime_attempt a
    JOIN kabiro.development_workspace w ON w.id = a.workspace_id
    WHERE a.id = ${selector.attemptId}::uuid
      AND w.kind = 'personal'
      AND w.owner_user_id IS NOT NULL
  `);
}

/**
 * Resolve `project_id` and `ticket_id` from `kabiro.change` and emit standard
 * change lifecycle invalidations (`inbox`, `lifecycle`, `review`, `ticket`,
 * and optionally `releases`) in a single transactional query.
 */
export async function notifyChangeById(
  target: InvalidationTarget,
  changeId: string,
  options?: { readonly releases?: boolean; readonly audience?: string },
): Promise<void> {
  if (!changeId) return;
  const audience = options?.audience ?? "shared";
  const includeReleases = options?.releases === true;
  if (typeof target === "function") {
    await target`
      SELECT pg_notify(${INVALIDATION_CHANNEL}, payload)
      FROM kabiro.change c
      CROSS JOIN LATERAL (
        VALUES
          (json_build_object('projectId', c.project_id, 'scope', 'inbox', 'resourceId', c.project_id, 'audience', ${audience}::text)::text),
          (json_build_object('projectId', c.project_id, 'scope', 'lifecycle', 'resourceId', c.project_id, 'audience', 'shared')::text),
          (json_build_object('projectId', c.project_id, 'scope', 'review', 'resourceId', c.id, 'audience', ${audience}::text)::text),
          (CASE WHEN c.ticket_id IS NOT NULL THEN json_build_object('projectId', c.project_id, 'scope', 'ticket', 'resourceId', c.ticket_id, 'audience', ${audience}::text)::text END),
          (CASE WHEN ${includeReleases}::boolean THEN json_build_object('projectId', c.project_id, 'scope', 'releases', 'resourceId', c.project_id, 'audience', 'shared')::text END)
      ) AS v(payload)
      WHERE c.id = ${changeId}::uuid AND v.payload IS NOT NULL
    `;
    return;
  }
  await target.execute(sql`
    SELECT pg_notify(${INVALIDATION_CHANNEL}, payload)
    FROM kabiro.change c
    CROSS JOIN LATERAL (
      VALUES
        (json_build_object('projectId', c.project_id, 'scope', 'inbox', 'resourceId', c.project_id, 'audience', ${audience}::text)::text),
        (json_build_object('projectId', c.project_id, 'scope', 'lifecycle', 'resourceId', c.project_id, 'audience', 'shared')::text),
        (json_build_object('projectId', c.project_id, 'scope', 'review', 'resourceId', c.id, 'audience', ${audience}::text)::text),
        (CASE WHEN c.ticket_id IS NOT NULL THEN json_build_object('projectId', c.project_id, 'scope', 'ticket', 'resourceId', c.ticket_id, 'audience', ${audience}::text)::text END),
        (CASE WHEN ${includeReleases}::boolean THEN json_build_object('projectId', c.project_id, 'scope', 'releases', 'resourceId', c.project_id, 'audience', 'shared')::text END)
    ) AS v(payload)
    WHERE c.id = ${changeId}::uuid AND v.payload IS NOT NULL
  `);
}

/**
 * Resolve `project_id`, `ticket_id`, `change_id`, and `workspace_id` from a
 * `runtime_attempt` row and emit `inbox`, `lifecycle`, optional `ticket`,
 * optional `review`, and optional `personal-coding` in one query.
 */
export async function notifyRuntimeAttemptById(
  target: InvalidationTarget,
  attemptId: string,
): Promise<void> {
  if (!attemptId) return;
  const query = sql`
    SELECT pg_notify(${INVALIDATION_CHANNEL}, payload)
    FROM kabiro.runtime_attempt a
    LEFT JOIN kabiro.change c ON c.id = a.change_id
    LEFT JOIN kabiro.development_workspace w
      ON w.id = a.workspace_id AND w.kind = 'personal' AND w.owner_user_id IS NOT NULL
    CROSS JOIN LATERAL (
      VALUES
        (json_build_object('projectId', COALESCE(c.project_id, a.project_id), 'scope', 'inbox', 'resourceId', COALESCE(c.project_id, a.project_id), 'audience', 'shared')::text),
        (json_build_object('projectId', COALESCE(c.project_id, a.project_id), 'scope', 'lifecycle', 'resourceId', COALESCE(c.project_id, a.project_id), 'audience', 'shared')::text),
        (CASE WHEN c.ticket_id IS NOT NULL THEN json_build_object('projectId', COALESCE(c.project_id, a.project_id), 'scope', 'ticket', 'resourceId', c.ticket_id, 'audience', 'shared')::text END),
        (CASE WHEN a.change_id IS NOT NULL THEN json_build_object('projectId', COALESCE(c.project_id, a.project_id), 'scope', 'review', 'resourceId', a.change_id, 'audience', 'shared')::text END),
        (CASE WHEN w.id IS NOT NULL THEN json_build_object('projectId', w.project_id, 'scope', 'personal-coding', 'resourceId', w.id, 'audience', w.owner_user_id::text)::text END)
    ) AS v(payload)
    WHERE a.id = ${attemptId}::uuid AND v.payload IS NOT NULL
  `;
  if (typeof target === "function") {
    await target`
      SELECT pg_notify(${INVALIDATION_CHANNEL}, payload)
      FROM kabiro.runtime_attempt a
      LEFT JOIN kabiro.change c ON c.id = a.change_id
      LEFT JOIN kabiro.development_workspace w
        ON w.id = a.workspace_id AND w.kind = 'personal' AND w.owner_user_id IS NOT NULL
      CROSS JOIN LATERAL (
        VALUES
          (json_build_object('projectId', COALESCE(c.project_id, a.project_id), 'scope', 'inbox', 'resourceId', COALESCE(c.project_id, a.project_id), 'audience', 'shared')::text),
          (json_build_object('projectId', COALESCE(c.project_id, a.project_id), 'scope', 'lifecycle', 'resourceId', COALESCE(c.project_id, a.project_id), 'audience', 'shared')::text),
          (CASE WHEN c.ticket_id IS NOT NULL THEN json_build_object('projectId', COALESCE(c.project_id, a.project_id), 'scope', 'ticket', 'resourceId', c.ticket_id, 'audience', 'shared')::text END),
          (CASE WHEN a.change_id IS NOT NULL THEN json_build_object('projectId', COALESCE(c.project_id, a.project_id), 'scope', 'review', 'resourceId', a.change_id, 'audience', 'shared')::text END),
          (CASE WHEN w.id IS NOT NULL THEN json_build_object('projectId', w.project_id, 'scope', 'personal-coding', 'resourceId', w.id, 'audience', w.owner_user_id::text)::text END)
      ) AS v(payload)
      WHERE a.id = ${attemptId}::uuid AND v.payload IS NOT NULL
    `;
    return;
  }
  await target.execute(query);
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
