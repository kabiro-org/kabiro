import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type postgres from "postgres";
import type { TicketState } from "#db/schema";
import type { DesktopBackgroundKey } from "#domain/interface";
import type { AgentTurnRecord } from "../../apps/kabiro/src/agents/agent/turn-record";
import type {
  createReadInvalidationHub,
  ReadInvalidationEvent,
} from "../../apps/kabiro/src/platform/server/invalidation-hub";
import type { kabiroProcess } from "./kabiro-process";

type DisposableResource = {
  dispose(): Promise<void> | void;
};

export type SqlExecutor = postgres.Sql | postgres.TransactionSql | postgres.ReservedSql;
export type TestHost = Awaited<ReturnType<typeof kabiroProcess>>;
export type TestDb = ReturnType<TestHost["connect"]>;

export const uid = (): string => crypto.randomUUID();
export const sha = (ch: string) => ch.repeat(40);
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** Run `fn` with an ephemeral temporary directory and guaranteed cleanup. */
export async function withTempDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T>,
  parent = tmpdir(),
): Promise<T> {
  const dir = await mkdtemp(join(parent, prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Initialize a single-commit local Git repository on `main` and return its HEAD SHA. */
export async function initGitRepo(repo: string, files: Record<string, string>): Promise<string> {
  await Bun.$`git init -b main ${repo}`.quiet();
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(repo, rel)), { recursive: true });
    await writeFile(join(repo, rel), content);
  }
  await Bun.$`git -C ${repo} add .`.quiet();
  await Bun.$`git -C ${repo} -c user.name=Owned -c user.email=owned@example.invalid commit -m initial`.quiet();
  return (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
}

/** Spawn a subprocess and capture its stdout, stderr, and exitCode. */
export async function spawnText(
  cmd: string[],
  opts: { stdin?: string; env?: Record<string, string | undefined>; cwd?: string } = {},
) {
  const child = Bun.spawn(cmd, {
    ...(opts.stdin !== undefined ? { stdin: new Response(opts.stdin) } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** Wait until PostgreSQL `pg_stat_activity` reports a query blocked by `holderPID`. */
export async function waitBlockedBy(
  sql: SqlExecutor,
  holderPID: number,
  label = "Expected PostgreSQL lock waiter",
  opts: { currentDbOnly?: boolean; timeoutMs?: number } = {},
) {
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  while (Date.now() < deadline) {
    const rows = opts.currentDbOnly
      ? await sql`SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND ${holderPID}=ANY(pg_blocking_pids(pid))`
      : await sql`SELECT pid FROM pg_stat_activity WHERE ${holderPID}=ANY(pg_blocking_pids(pid))`;
    if (rows.length > 0) return;
    await Bun.sleep(50);
  }
  throw new Error(label);
}

/** Open a PostgreSQL transaction, execute `lockWork`, and hold the lock until `release()`/`abort()`. */
export async function holdTxLock(
  db: Pick<TestDb, "client">,
  lockWork: (sql: SqlExecutor) => Promise<void>,
) {
  const [held, release] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()];
  const writer = db.client
    .begin(async (sql) => {
      await lockWork(sql);
      held.resolve(
        (await sql<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]?.pid ?? 0,
      );
      await release.promise;
    })
    .catch((cause: unknown) => {
      held.reject(cause);
      throw cause;
    });
  void writer.catch(() => {});
  const pid = await held.promise;
  return {
    pid,
    waitBlocked: (label?: string, timeoutMs?: number) =>
      waitBlockedBy(db.client, pid, label, timeoutMs ? { timeoutMs } : undefined),
    release: async () => {
      release.resolve();
      await writer;
    },
    abort: () => {
      release.resolve();
      return writer.catch(() => {});
    },
  };
}

/** Insert a kabiro.ticket_revision requirement row and return its ID. */
export async function seedRequirement(
  sql: SqlExecutor,
  ticketId: string,
  userId: string,
  content: string,
  ordinal = 1,
  revisionId: string = uid(),
): Promise<string> {
  await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
    VALUES(${revisionId},${ticketId},'requirement',${ordinal},${content},${sha256(content)},${userId})`;
  return revisionId;
}

/** Insert a requirement revision and mark it approved on kabiro.ticket. */
export async function approveTicketRequirement(
  sql: SqlExecutor,
  ticketId: string,
  userId: string,
  content: string,
  ordinal = 1,
  revisionId: string = uid(),
): Promise<string> {
  await seedRequirement(sql, ticketId, userId, content, ordinal, revisionId);
  await sql`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionId},requirement_approved_by=${userId},requirement_approved_at=now() WHERE id=${ticketId}`;
  return revisionId;
}

/** Subscribe to `/api/events/invalidation` SSE frames from a `ReadInvalidationHub`. */
export async function subscribeInvalidationSse(
  hub: ReturnType<typeof createReadInvalidationHub>,
  userID: string,
  onEvent: (event: ReadInvalidationEvent) => void,
): Promise<() => void> {
  const controller = new AbortController();
  const response = await hub.handleRoute(
    new Request("http://localhost/api/events/invalidation", {
      method: "GET",
      signal: controller.signal,
    }),
    userID,
  );
  if (response?.status !== 200 || !response.body) return () => {};
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (let sep = buffer.indexOf("\n\n"); sep >= 0; sep = buffer.indexOf("\n\n")) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          let eventName = "",
            data = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event: ")) eventName = line.slice(7);
            else if (line.startsWith("data: ")) data = line.slice(6);
          }
          if (eventName === "invalidate" && data)
            onEvent(JSON.parse(data) as ReadInvalidationEvent);
        }
      }
    } catch {
      /* Stream aborted on cleanup. */
    }
  })();
  return () => {
    controller.abort();
    void reader.cancel().catch(() => {});
  };
}

/** Poll an accumulated `ReadInvalidationEvent[]` array until `predicate` matches. */
export async function waitForInvalidation(
  events: ReadInvalidationEvent[],
  predicate: (event: ReadInvalidationEvent) => boolean,
  timeoutMs = 3_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = events.find(predicate);
    if (found) return found;
    await Bun.sleep(20);
  }
  return undefined;
}

/** Stamp a succeeded pullRequest metadata block onto kabiro.change. */
export async function seedChangePullRequest(
  sql: SqlExecutor,
  changeId: string,
  commitSha: string,
  opts: { repositoryName?: string; title?: string; url?: string } = {},
) {
  await sql`UPDATE kabiro.change SET meta = meta || jsonb_build_object(
    'pullRequest', jsonb_build_object(
      'id', ${uid()}::text, 'state', 'succeeded', 'repositoryOwner', 'owned', 'repositoryName', ${opts.repositoryName ?? "review"}::text,
      'baseBranch', 'main', 'headBranch', branch_name, 'commitSha', ${commitSha}::text, 'firstHeadSha', ${commitSha}::text,
      'title', ${opts.title ?? "Owned candidate"}::text, 'body', '', 'number', 1, 'url', ${opts.url ?? "https://forge.invalid/owned/review/pulls/1"}::text,
      'error', NULL::text, 'createdBy', created_by::text, 'createdAt', now()::text, 'updatedAt', now()::text, 'completedAt', now()::text
    )
  ) WHERE id=${changeId}`;
}

export type OpenAIUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

const defaultOpenAIUsage: OpenAIUsage = {
  prompt_tokens: 1,
  completion_tokens: 1,
  total_tokens: 2,
};

const textEncoder = new TextEncoder();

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

type SeededProjectGraph = {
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

/** Synchronously set/unset process.env variables for the duration of `fn`, restoring them in `finally`. */
export function withEnvSync<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(prev))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

/** Temporarily set/unset process.env variables for the duration of `fn`, always restoring them in `finally`. */
export function withEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  const restore = () => {
    for (const [k, v] of Object.entries(prev))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  };
  for (const [k, v] of Object.entries(vars))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  try {
    const result = fn();
    if (result && typeof (result as PromiseLike<T>).then === "function") {
      return Promise.resolve(result).finally(restore);
    }
    restore();
    return Promise.resolve(result);
  } catch (error) {
    restore();
    return Promise.reject(error);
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

/** Seed a user and add them as a member of `projectId` in one step. */
export async function seedDeveloper(
  sql: SqlExecutor,
  projectId: string,
  updatedBy: string,
  opts: {
    id?: string;
    name?: string;
    email?: string;
    role?: "developer" | "product-contributor";
    manageProject?: boolean;
    admin?: boolean;
  } = {},
): Promise<string> {
  const id = await seedUser(sql, {
    ...(opts.id ? { id: opts.id } : {}),
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.email ? { email: opts.email } : {}),
    ...(opts.admin ? { admin: true } : {}),
  });
  await seedMember(sql, projectId, id, {
    role: opts.role ?? "developer",
    manageProject: opts.manageProject ?? false,
    updatedBy,
  });
  return id;
}

/** Seed a kabiro.ticket row and return the ticket ID. */
export async function seedTicket(
  sql: SqlExecutor,
  projectId: string,
  createdBy: string,
  opts: SeedTicketInput = {},
): Promise<string> {
  const id = opts.id ?? uid();
  const title = opts.title ?? `Fixture Ticket ${id.slice(0, 8)}`;
  const description = opts.description ?? "";
  const state = opts.state ?? "inbox";
  await sql`
    INSERT INTO kabiro.ticket(
      id, project_id, title, description, state, created_by, epic_id, trashed_at, trashed_by
    )
    VALUES(
      ${id}, ${projectId}, ${title}, ${description}, ${state}, ${createdBy},
      ${opts.epicId ?? null}, ${opts.trashedAt ?? null}, ${opts.trashedBy ?? null}
    )
  `;
  return id;
}

/** Sign in via `/api/auth/sign-in/email` and return the Cookie header string. */
export async function signInCookie(
  baseURL: string,
  email: string,
  password: string,
): Promise<string> {
  const res = await fetch(`${baseURL}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: baseURL, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200) {
    throw new Error(`Sign-in for ${email} failed (${res.status}): ${await res.text()}`);
  }
  return res.headers
    .getSetCookie()
    .map((item) => item.split(";")[0])
    .join("; ");
}

/** Encode one OpenAI SSE `chat.completion.chunk` frame. */
export function sseChunk(
  id: string,
  delta: Record<string, unknown>,
  finish_reason: string | null = null,
  usage?: OpenAIUsage,
  model = "owned-stream",
  created = 1,
): Uint8Array {
  return textEncoder.encode(
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason }],
      ...(usage ? { usage } : {}),
    })}\n\n`,
  );
}

/** Create an SSE `Response` driven by a `ReadableStream` callback. */
export function sseResponse(
  write: (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void> | void,
): Response {
  return new Response(new ReadableStream({ start: write }), {
    headers: { "content-type": "text/event-stream" },
  });
}

/** Build either a JSON `chat.completion` or SSE `chat.completion.chunk` response. */
export function chatCompletionResponse(
  stream: boolean | undefined,
  common: { id: string; created?: number; model: string },
  opts: {
    content?: string;
    toolCalls?: Array<Record<string, unknown>>;
    usage?: OpenAIUsage;
  },
): Response {
  const finish_reason = opts.toolCalls ? "tool_calls" : "stop";
  const usage = opts.usage ?? defaultOpenAIUsage;
  const meta = { created: 1, ...common };
  if (!stream) {
    return Response.json({
      ...meta,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: opts.toolCalls
            ? { role: "assistant", content: null, tool_calls: opts.toolCalls }
            : { role: "assistant", content: opts.content ?? "" },
          finish_reason,
        },
      ],
      usage,
    });
  }
  const sse = (chunk: object) =>
    `data: ${JSON.stringify({ ...meta, object: "chat.completion.chunk", ...chunk })}\n\n`;
  const delta = opts.toolCalls
    ? {
        role: "assistant",
        content: null,
        tool_calls: opts.toolCalls.map((c, index) => ({ index, ...c })),
      }
    : { role: "assistant", content: opts.content ?? "" };
  return new Response(
    `${sse({ choices: [{ index: 0, delta, finish_reason: null }] })}${sse({ choices: [{ index: 0, delta: {}, finish_reason }], usage })}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** Start an ephemeral local mock OpenAI `/v1/chat/completions` server. */
export function createMockOpenAIServer(
  onChatCompletion: (
    body: { stream?: boolean; model: string; [key: string]: unknown },
    request: Request,
    rawBody: string,
  ) => Response | Promise<Response>,
  options?: { hostname?: string; idleTimeout?: number },
) {
  const server = Bun.serve({
    hostname: options?.hostname ?? "127.0.0.1",
    port: 0,
    ...(options?.idleTimeout !== undefined ? { idleTimeout: options.idleTimeout } : {}),
    async fetch(request) {
      if (new URL(request.url).pathname !== "/v1/chat/completions") {
        return new Response("Not found", { status: 404 });
      }
      const raw = await request.text();
      const body = JSON.parse(raw) as { stream?: boolean; model: string; [key: string]: unknown };
      return onChatCompletion(body, request, raw);
    },
  });
  return {
    server,
    port: server.port,
    origin: server.url.origin,
    baseURL: `${server.url.origin}/v1`,
    dispose: () => server.stop(true),
  };
}

/** Run `run` with an isolated `kabiroProcess` database connection and guaranteed teardown. */
export async function withTestDb<T>(
  run: (db: TestDb, host: TestHost) => Promise<T>,
  opts: {
    maxConnections?: number;
    endTimeout?: number;
    env?: Record<string, string>;
  } = {},
): Promise<T> {
  const { kabiroProcess } = await import("./kabiro-process");
  return withOwnedResource(
    () => (opts.env ? kabiroProcess(undefined, opts.env) : kabiroProcess()),
    async (host) => {
      const db = host.connect(opts.maxConnections);
      try {
        return await run(db, host);
      } finally {
        await db.client.end(
          opts.endTimeout !== undefined ? { timeout: opts.endTimeout } : undefined,
        );
      }
    },
  );
}

/** Admit a plan-mode `project-message` turn (and optionally claim + beginDispatch it). */
export async function admitTestTurn(
  db: TestDb,
  opts: {
    projectId: string;
    userId: string;
    text: string;
    modelId: string;
    ticketId?: string | null;
    intent?: "requirements-interview";
    claimAndDispatch?: boolean;
  },
) {
  const [{ createAgentTurnStore }, { appendConversationEntry, ensureConversationIn }] =
    await Promise.all([
      import("../../apps/kabiro/src/agents/agent/turn-store"),
      import("../../apps/kabiro/src/agents/conversations/store"),
    ]);
  const ticketId = opts.ticketId ?? null;
  const conversation = await db.client.begin((sql) =>
    ensureConversationIn(sql, opts.projectId, ticketId ?? undefined, opts.userId),
  );
  const command = {
    kind: "project-message" as const,
    commandId: uid(),
    projectId: opts.projectId,
    ticketId,
    conversationId: conversation.id,
    createdBy: opts.userId,
    text: opts.text,
    ...(opts.intent ? { intent: opts.intent } : {}),
  };
  const store = createAgentTurnStore(db);
  const admitted = await store.admit(
    command,
    { mode: "plan", conversationVersion: conversation.version, modelId: opts.modelId },
    async (sql, turn) => {
      await appendConversationEntry(sql, conversation.id, {
        kind: "user-message",
        actor: "user",
        mode: "plan",
        body: command.text,
        payload: { commandId: command.commandId, turnId: turn.id },
        citations: [],
        inReplyToEntryId: null,
        requirementRevisionId: null,
        createdBy: opts.userId,
      });
    },
  );
  let owner: (AgentTurnRecord & { ownerToken: string }) | undefined;
  if (opts.claimAndDispatch) {
    const claimed = await store.claimPending(admitted.turn.id);
    if (!claimed?.ownerToken) throw new Error("Owned turn missing");
    await store.beginDispatch(admitted.turn.id, claimed.ownerToken);
    owner = claimed as AgentTurnRecord & { ownerToken: string };
  }
  return { ...admitted, command, conversation, owner };
}

/**
 * Seed a coherent user + account_access + project + project_membership (+ optional epic/tickets)
 * graph in a single call for integration and browser tests.
 */
export async function seedProjectGraph(
  sql: SqlExecutor,
  opts: SeedProjectGraphOptions = {},
): Promise<SeededProjectGraph> {
  const projectId = opts.projectId ?? uid();
  const suffix = projectId.slice(0, 8);
  const userId = opts.existingUserId ?? opts.userId ?? uid();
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
    epicId = epicSpec.id ?? uid();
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
    const ticketEpicId = spec.epicId === undefined ? (epicId ?? null) : spec.epicId;
    ticketIds.push(await seedTicket(sql, projectId, userId, { ...spec, epicId: ticketEpicId }));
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
