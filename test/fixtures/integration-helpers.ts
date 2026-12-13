import type postgres from "postgres";
import type { TicketState } from "#db/schema";
import type { DesktopBackgroundKey } from "#domain/interface";

export type DisposableResource = {
  dispose(): Promise<void> | void;
};

export type SqlExecutor = postgres.Sql | postgres.TransactionSql | postgres.ReservedSql;

export type SeedTicketInput = {
  id?: string;
  title?: string;
  description?: string;
  state?: TicketState;
  epicId?: string | null;
  trashedAt?: Date | null;
  trashedBy?: string | null;
};

export type SeedProjectGraphOptions = {
  /** Existing auth."user".id to reuse without inserting a new auth."user" row. */
  existingUserId?: string;
  userId?: string;
  userName?: string;
  email?: string;
  admin?: boolean;
  projectId?: string;
  projectSlug?: string;
  projectName?: string;
  repositoryUrl?: string;
  defaultBranch?: string;
  actorTemplatePath?: string;
  desktopBackgroundKey?: DesktopBackgroundKey;
  /** Set `false` to skip inserting `kabiro.project_membership`. Defaults to developer with manageProject=true. */
  membership?:
    | false
    | {
        role?: "developer" | "product-contributor";
        manageProject?: boolean;
        updatedBy?: string;
      };
  epic?: boolean | { id?: string; title?: string; description?: string };
  ticket?: boolean | SeedTicketInput;
  tickets?: readonly SeedTicketInput[];
};

export type SeededProjectGraph = {
  userId: string;
  email: string;
  projectId: string;
  projectSlug: string;
  epicId?: string;
  ticketId?: string;
  ticketIds: string[];
};

/** Run `fn` with an already-created disposable resource, always calling `dispose()` in `finally`. */
export async function withDisposable<R extends DisposableResource, T>(
  resource: R,
  fn: (resource: R) => Promise<T> | T,
): Promise<T> {
  try {
    return await fn(resource);
  } finally {
    await resource.dispose();
  }
}

/** Create a disposable resource, run `fn`, and guarantee `dispose()` in `finally`. */
export async function withOwnedResource<R extends DisposableResource, T>(
  create: () => Promise<R> | R,
  fn: (resource: R) => Promise<T> | T,
): Promise<T> {
  return withDisposable(await create(), fn);
}

/** Start an ephemeral local `Bun.serve` HTTP mock and guarantee `server.stop(true)` in `finally`. */
export async function withMockHttpServer<T>(
  handler: (request: Request) => Response | Promise<Response>,
  fn: (context: { url: string; server: ReturnType<typeof Bun.serve> }) => Promise<T> | T,
  options?: { hostname?: string; idleTimeout?: number },
): Promise<T> {
  const server = Bun.serve({
    hostname: options?.hostname ?? "127.0.0.1",
    port: 0,
    ...(options?.idleTimeout !== undefined ? { idleTimeout: options.idleTimeout } : {}),
    fetch: handler,
  });
  try {
    return await fn({ url: server.url.origin, server });
  } finally {
    await server.stop(true);
  }
}

/** Temporarily set/unset process.env variables for the duration of `fn`, always restoring them in `finally`. */
export async function withEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

/** Seed an auth."user" + kabiro.account_access row and return the user ID. */
export async function seedUser(
  sql: SqlExecutor,
  opts: {
    id?: string;
    name?: string;
    email?: string;
    admin?: boolean;
    disabled?: boolean;
  } = {},
): Promise<string> {
  const id = opts.id ?? crypto.randomUUID();
  const name = opts.name ?? `Fixture User ${id.slice(0, 8)}`;
  const email = opts.email ?? `fixture-${id.slice(0, 8)}@kabiro.local`;
  await sql`
    INSERT INTO auth."user"(id, name, email, email_verified)
    VALUES(${id}, ${name}, ${email}, true)
    ON CONFLICT (id) DO NOTHING
  `;
  if (opts.admin) {
    await sql`
      INSERT INTO kabiro.account_access(user_id, administrator_since)
      VALUES(${id}, now())
      ON CONFLICT (user_id) DO UPDATE
      SET administrator_since = COALESCE(kabiro.account_access.administrator_since, now())
    `;
  } else {
    await sql`
      INSERT INTO kabiro.account_access(user_id)
      VALUES(${id})
      ON CONFLICT (user_id) DO NOTHING
    `;
  }
  if (opts.disabled) {
    await sql`UPDATE kabiro.account_access SET disabled_at = COALESCE(disabled_at, now()) WHERE user_id = ${id}`;
  }
  return id;
}

/** Seed a kabiro.project_membership row. */
export async function seedMember(
  sql: SqlExecutor,
  projectId: string,
  userId: string,
  opts: {
    role?: "developer" | "product-contributor";
    manageProject?: boolean;
    updatedBy?: string;
  } = {},
): Promise<void> {
  const role = opts.role ?? "developer";
  const manageProject = opts.manageProject ?? false;
  const updatedBy = opts.updatedBy ?? userId;
  await sql`
    INSERT INTO kabiro.project_membership(project_id, user_id, role, manage_project, updated_by)
    VALUES(${projectId}, ${userId}, ${role}, ${manageProject}, ${updatedBy})
    ON CONFLICT (project_id, user_id) DO NOTHING
  `;
}

/**
 * Seed a coherent user + account_access + project + project_membership (+ optional epic/tickets)
 * graph in a single call for integration and browser tests.
 */
export async function seedProjectGraph(
  sql: SqlExecutor,
  opts: SeedProjectGraphOptions = {},
): Promise<SeededProjectGraph> {
  const projectId = opts.projectId ?? crypto.randomUUID();
  const suffix = projectId.slice(0, 8);
  const userId = opts.existingUserId ?? opts.userId ?? crypto.randomUUID();
  const email = opts.email ?? `fixture-${userId.slice(0, 8)}@kabiro.local`;
  const projectSlug = opts.projectSlug ?? `project-${suffix}`;
  const projectName = opts.projectName ?? `Fixture Project ${suffix}`;
  const repositoryUrl = opts.repositoryUrl ?? `https://example.invalid/${projectSlug}.git`;
  const defaultBranch = opts.defaultBranch ?? "main";
  const actorTemplatePath = opts.actorTemplatePath ?? ".kabiro/actor-template.json";
  const desktopBackgroundKey = opts.desktopBackgroundKey ?? "seaport-at-sunrise";

  if (!opts.existingUserId) {
    await seedUser(sql, {
      id: userId,
      email,
      ...(opts.userName !== undefined ? { name: opts.userName } : {}),
      ...(opts.admin ? { admin: true } : {}),
    });
  }

  await sql`
    INSERT INTO kabiro.project(
      id, slug, name, repository_url, default_branch, actor_template_path, created_by, desktop_background_key
    )
    VALUES(
      ${projectId}, ${projectSlug}, ${projectName}, ${repositoryUrl},
      ${defaultBranch}, ${actorTemplatePath}, ${userId}, ${desktopBackgroundKey}
    )
  `;

  if (opts.membership !== false) {
    await seedMember(sql, projectId, userId, {
      role: opts.membership?.role ?? "developer",
      manageProject: opts.membership?.manageProject ?? true,
      updatedBy: opts.membership?.updatedBy ?? userId,
    });
  }

  let epicId: string | undefined;
  if (opts.epic) {
    const epicSpec = opts.epic === true ? {} : opts.epic;
    epicId = epicSpec.id ?? crypto.randomUUID();
    await sql`
      INSERT INTO kabiro.epic(id, project_id, title, description, created_by)
      VALUES(${epicId}, ${projectId}, ${epicSpec.title ?? "Fixture Epic"}, ${epicSpec.description ?? ""}, ${userId})
    `;
  }

  const ticketSpecs: SeedTicketInput[] = [];
  if (opts.ticket) ticketSpecs.push(opts.ticket === true ? {} : opts.ticket);
  if (opts.tickets) ticketSpecs.push(...opts.tickets);

  const ticketIds: string[] = [];
  for (const spec of ticketSpecs) {
    const id = spec.id ?? crypto.randomUUID();
    ticketIds.push(id);
    const title = spec.title ?? `Fixture Ticket ${id.slice(0, 8)}`;
    const description = spec.description ?? "";
    const state = spec.state ?? "inbox";
    const ticketEpicId = spec.epicId === undefined ? (epicId ?? null) : spec.epicId;
    await sql`
      INSERT INTO kabiro.ticket(
        id, project_id, title, description, state, created_by, epic_id, trashed_at, trashed_by
      )
      VALUES(
        ${id}, ${projectId}, ${title}, ${description}, ${state}, ${userId},
        ${ticketEpicId}, ${spec.trashedAt ?? null}, ${spec.trashedBy ?? null}
      )
    `;
  }

  return {
    userId,
    email,
    projectId,
    projectSlug,
    ...(epicId ? { epicId } : {}),
    ...(ticketIds[0] ? { ticketId: ticketIds[0] } : {}),
    ticketIds,
  };
}
