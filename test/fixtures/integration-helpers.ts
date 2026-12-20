import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type postgres from "postgres";
import type { DesktopBackgroundKey } from "#domain/interface";
import type { TicketState } from "#domain/ticket";
import type { createAttachmentStore } from "../../apps/kabiro/src/planning/attachments/store";
import type {
  createReadInvalidationHub,
  ReadInvalidationEvent,
} from "../../apps/kabiro/src/platform/server/invalidation-hub";
import { runProcess } from "../../scripts/kubernetes/command";
import type { kabiroProcess } from "./kabiro-process";
import type { createCompiledCaller } from "./server-functions";
import { fixtureValue } from "./value";

type Disposable = { dispose(): Promise<void> | void };
type OpenAIUsage = { prompt_tokens: number; completion_tokens: number; total_tokens: number };
type MemberOpts = {
  role?: "developer" | "product-contributor";
  manageProject?: boolean;
  updatedBy?: string;
};
type UserOpts = { id?: string; name?: string; email?: string; admin?: boolean; disabled?: boolean };
type ServeOpts = { hostname?: string; idleTimeout?: number };

export type SqlExecutor = postgres.Sql | postgres.TransactionSql | postgres.ReservedSql;
type TestHost = Awaited<ReturnType<typeof kabiroProcess>>;
export type TestDb = ReturnType<TestHost["connect"]>;
export type SeedTicketInput = {
  id?: string;
  title?: string;
  description?: string;
  state?: TicketState;
  epicId?: string | null;
  trashedAt?: Date | null;
};
export type SeedProjectGraphOptions = {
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
  membership?: false | MemberOpts;
  epic?: boolean | { id?: string; title?: string; description?: string };
  ticket?: boolean | SeedTicketInput;
  tickets?: readonly SeedTicketInput[];
};

const defaultUsage: OpenAIUsage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
const textEncoder = new TextEncoder();
const FIXTURE_CA_PEM =
  "-----BEGIN CERTIFICATE-----\nowned-controller-fixture\n-----END CERTIFICATE-----\n";

export const uid = (): string => crypto.randomUUID();
export const sha = (ch: string) => ch.repeat(40);
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export async function writeFixtureCa(dir: string, filename = "fixture-ca.pem") {
  const path = join(dir, filename);
  await writeFile(path, FIXTURE_CA_PEM, { mode: 0o600 });
  return path;
}

const serveLocal = (fetch: (req: Request) => Response | Promise<Response>, opts?: ServeOpts) =>
  Bun.serve({
    hostname: opts?.hostname ?? "127.0.0.1",
    port: 0,
    ...(opts?.idleTimeout !== undefined && { idleTimeout: opts.idleTimeout }),
    fetch,
  });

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

export function spawnText(
  cmd: string[],
  opts: {
    stdin?: string;
    env?: Record<string, string | undefined>;
    cwd?: string;
    stderr?: "pipe" | "ignore";
  } = {},
) {
  return runProcess(cmd, {
    ...(opts.stdin !== undefined && { input: opts.stdin }),
    ...(opts.env && { env: opts.env }),
    ...(opts.cwd && { cwd: opts.cwd }),
    ...(opts.stderr && { stderr: opts.stderr }),
  });
}

export async function dockerRun(
  args: string[],
  opts: { label?: string; suppressStderr?: boolean; mergeLogs?: boolean } = {},
) {
  const { stdout, stderr, exitCode } = await spawnText(["docker", ...args], {
    stderr: opts.suppressStderr ? "ignore" : "pipe",
  });
  if (exitCode !== 0) {
    const prefix = opts.label ?? "Docker command";
    throw new Error(
      opts.suppressStderr
        ? `${prefix} ${args[0]} failed. Sensitive output suppressed.`
        : `${prefix} ${args[0]} failed: ${stderr.slice(-1000)}`,
    );
  }
  return (opts.mergeLogs && args[0] === "logs" ? stdout + stderr : stdout).trim();
}

export async function approveTicketRequirement(
  sql: SqlExecutor,
  ticketId: string,
  userId: string,
  content: string,
  ordinal = 1,
  revisionId: string = uid(),
): Promise<string> {
  await sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
    VALUES(${revisionId},${ticketId},'requirement',${ordinal},${content},${sha256(content)},${userId})`;
  await sql`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionId},requirement_approved_by=${userId},requirement_approved_at=now() WHERE id=${ticketId}`;
  return revisionId;
}

export async function subscribeInvalidationSse(
  hub: ReturnType<typeof createReadInvalidationHub>,
  userID: string,
  onEvent: (event: ReadInvalidationEvent) => void,
  onClose?: () => void,
): Promise<() => void> {
  const ctrl = new AbortController();
  const res = await hub.handleRoute(
    new Request("http://localhost/api/events/invalidation", { signal: ctrl.signal }),
    userID,
  );
  if (res?.status !== 200 || !res.body) {
    onClose?.();
    return () => {};
  }
  const [reader, dec] = [res.body.getReader(), new TextDecoder()];
  let buf = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (let sep = buf.indexOf("\n\n"); sep >= 0; sep = buf.indexOf("\n\n")) {
          const lines = buf.slice(0, sep).split("\n");
          buf = buf.slice(sep + 2);
          const ev = lines.find((l) => l.startsWith("event: "))?.slice(7);
          const data = lines.find((l) => l.startsWith("data: "))?.slice(6);
          if (ev === "invalidate" && data) onEvent(JSON.parse(data) as ReadInvalidationEvent);
        }
      }
    } catch {
      /* Stream aborted on cleanup. */
    } finally {
      onClose?.();
    }
  })();
  return () => {
    ctrl.abort();
    void reader.cancel().catch(() => {});
  };
}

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

export async function seedChangePullRequest(
  sql: SqlExecutor,
  changeId: string,
  commitSha: string,
  opts: { repositoryName?: string; title?: string; url?: string } = {},
) {
  await sql`UPDATE kabiro.change SET meta = meta || jsonb_build_object(
    'pullRequest', jsonb_build_object(
      'id', ${uid()}::text, 'state', 'succeeded', 'repositoryOwner', 'owned', 'repositoryName', ${opts.repositoryName ?? "review"}::text,
      'baseBranch', 'main', 'headBranch', branch_name, 'commitSha', ${commitSha}::text,
      'title', ${opts.title ?? "Owned candidate"}::text, 'body', '', 'number', 1, 'url', ${opts.url ?? "https://forge.invalid/owned/review/pulls/1"}::text,
      'error', NULL::text, 'createdBy', created_by::text, 'createdAt', now()::text, 'updatedAt', now()::text, 'completedAt', now()::text
    )
  ) WHERE id=${changeId}`;
}

async function withDisposable<R extends Disposable, T>(
  resource: R,
  fn: (resource: R) => Promise<T> | T,
): Promise<T> {
  try {
    return await fn(resource);
  } finally {
    await resource.dispose();
  }
}

export const withOwnedResource = async <R extends Disposable, T>(
  create: () => Promise<R> | R,
  fn: (resource: R) => Promise<T> | T,
): Promise<T> => withDisposable(await create(), fn);

export const withMockHttpServer = <T>(
  handler: (request: Request) => Response | Promise<Response>,
  fn: (context: { url: string; server: ReturnType<typeof Bun.serve> }) => Promise<T> | T,
  options?: ServeOpts,
): Promise<T> => {
  const server = serveLocal(handler, options);
  return withDisposable({ url: server.url.origin, server, dispose: () => server.stop(true) }, fn);
};

const setEnv = (entries: Iterable<[string, string | undefined]>) => {
  for (const [k, v] of entries)
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
};

export const applyEnv = (vars: Record<string, string | undefined>) => {
  const prev = Object.keys(vars).map((k) => [k, process.env[k]] as [string, string | undefined]);
  setEnv(Object.entries(vars));
  return () => setEnv(prev);
};

export function withEnvSync<T>(vars: Record<string, string | undefined>, fn: () => T): T {
  const restore = applyEnv(vars);
  try {
    return fn();
  } finally {
    restore();
  }
}

export async function withEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const restore = applyEnv(vars);
  try {
    return await fn();
  } finally {
    restore();
  }
}

export async function openOwnedDatabase(maxConnections = 10, endTimeout?: number) {
  const [{ createDatabase }, { ownedTestDatabase, resolveTestPostgres }] = await Promise.all([
    import("#db/client"),
    import("./postgres-server"),
  ]);
  const pg = await resolveTestPostgres();
  const target = await ownedTestDatabase(pg.identity, uid()).catch(async (cause) => {
    await pg.dispose();
    throw cause;
  });
  const database = withEnvSync({ DATABASE_URL: target.url }, () => createDatabase(maxConnections));
  return {
    database,
    url: target.url,
    async dispose() {
      try {
        await database.client.end(endTimeout !== undefined ? { timeout: endTimeout } : undefined);
      } finally {
        try {
          await target.dispose();
        } finally {
          await pg.dispose();
        }
      }
    },
  };
}

export async function seedUser(sql: SqlExecutor, opts: UserOpts = {}): Promise<string> {
  const id = opts.id ?? uid();
  await sql`INSERT INTO auth."user"(id, name, email, email_verified, administrator_since, disabled_at)
    VALUES(${id}, ${opts.name ?? `Fixture User ${id.slice(0, 8)}`}, ${opts.email ?? `fixture-${id.slice(0, 8)}@kabiro.local`}, true, ${opts.admin ? sql`now()` : null}, ${opts.disabled ? sql`now()` : null})
    ON CONFLICT (id) DO UPDATE SET
      administrator_since = COALESCE(auth."user".administrator_since, EXCLUDED.administrator_since),
      disabled_at = COALESCE(auth."user".disabled_at, EXCLUDED.disabled_at)`;
  return id;
}

export async function seedMember(
  sql: SqlExecutor,
  projectId: string,
  userId: string,
  opts: MemberOpts = {},
): Promise<void> {
  await sql`INSERT INTO kabiro.project_membership(project_id, user_id, role, manage_project, updated_by)
    VALUES(${projectId}, ${userId}, ${opts.role ?? "developer"}, ${opts.manageProject ?? false}, ${opts.updatedBy ?? userId})
    ON CONFLICT (project_id, user_id) DO NOTHING`;
}

export async function seedDeveloper(
  sql: SqlExecutor,
  projectId: string,
  updatedBy: string,
  opts: Omit<UserOpts, "disabled"> & Omit<MemberOpts, "updatedBy"> = {},
): Promise<string> {
  const id = await seedUser(sql, opts);
  await seedMember(sql, projectId, id, { ...opts, updatedBy });
  return id;
}

export async function seedTicket(
  sql: SqlExecutor,
  projectId: string,
  createdBy: string,
  opts: SeedTicketInput = {},
): Promise<string> {
  const id = opts.id ?? uid();
  await sql`INSERT INTO kabiro.ticket(id, project_id, title, description, state, created_by, epic_id, trashed_at)
    VALUES(${id}, ${projectId}, ${opts.title ?? `Fixture Ticket ${id.slice(0, 8)}`}, ${opts.description ?? ""}, ${opts.state ?? "inbox"}, ${createdBy}, ${opts.epicId ?? null}, ${opts.trashedAt ?? null})`;
  return id;
}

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
  if (res.status !== 200)
    throw new Error(`Sign-in for ${email} failed (${res.status}): ${await res.text()}`);
  return res.headers
    .getSetCookie()
    .map((item) => item.split(";")[0])
    .join("; ");
}

const sseChunkStr = (
  id: string,
  delta: Record<string, unknown>,
  finish_reason: string | null = null,
  usage?: OpenAIUsage,
  model = "owned-stream",
  created = 1,
) =>
  `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason }], ...(usage && { usage }) })}\n\n`;

export const sseChunk = (
  id: string,
  delta: Record<string, unknown>,
  finish_reason: string | null = null,
  usage?: OpenAIUsage,
  model = "owned-stream",
  created = 1,
): Uint8Array => textEncoder.encode(sseChunkStr(id, delta, finish_reason, usage, model, created));

export const sseResponse = (
  write: (controller: ReadableStreamDefaultController<Uint8Array>) => Promise<void> | void,
): Response =>
  new Response(new ReadableStream({ start: write }), {
    headers: { "content-type": "text/event-stream" },
  });

export function chatCompletionResponse(
  stream: boolean | undefined,
  common: { id: string; created?: number; model: string },
  opts: { content?: string; toolCalls?: Array<Record<string, unknown>>; usage?: OpenAIUsage },
): Response {
  const finish = opts.toolCalls ? "tool_calls" : "stop";
  const usage = opts.usage ?? defaultUsage;
  const created = common.created ?? 1;
  const msg = opts.toolCalls
    ? { role: "assistant", content: null, tool_calls: opts.toolCalls }
    : { role: "assistant", content: opts.content ?? "" };
  if (!stream) {
    return Response.json({
      created,
      ...common,
      object: "chat.completion",
      choices: [{ index: 0, message: msg, finish_reason: finish }],
      usage,
    });
  }
  const delta = opts.toolCalls
    ? {
        role: "assistant",
        content: null,
        tool_calls: opts.toolCalls.map((c, index) => ({ index, ...c })),
      }
    : msg;
  return new Response(
    `${sseChunkStr(common.id, delta, null, undefined, common.model, created)}${sseChunkStr(common.id, {}, finish, usage, common.model, created)}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

export function createMockOpenAIServer(
  onChatCompletion: (
    body: { stream?: boolean; model: string; [key: string]: unknown },
    request: Request,
    rawBody: string,
  ) => Response | Promise<Response>,
  options?: ServeOpts,
) {
  const server = serveLocal(async (request) => {
    if (new URL(request.url).pathname !== "/v1/chat/completions")
      return new Response("Not found", { status: 404 });
    const raw = await request.text();
    return onChatCompletion(JSON.parse(raw), request, raw);
  }, options);
  const origin = server.url.origin;
  return {
    server,
    port: server.port,
    origin,
    baseURL: `${origin}/v1`,
    dispose: () => server.stop(true),
  };
}

export async function withTestDb<T>(
  run: (db: TestDb, host: TestHost) => Promise<T>,
  opts: { maxConnections?: number; endTimeout?: number; env?: Record<string, string> } = {},
): Promise<T> {
  if (run.length <= 1 && !opts.env) {
    return withOwnedResource(
      () => openOwnedDatabase(opts.maxConnections ?? 10, opts.endTimeout),
      ({ database }) => (run as (db: TestDb) => Promise<T>)(database),
    );
  }
  const { kabiroProcess } = await import("./kabiro-process");
  return withOwnedResource(
    () => (opts.env ? kabiroProcess(opts.env) : kabiroProcess()),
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

export async function claimAndDispatchTurn(
  db: TestDb,
  turnId: string,
  opts: { onPrep?: ((id: string) => Promise<void>) | undefined } = {},
) {
  const { createAgentTurnStore } = await import("../../apps/kabiro/src/agents/turn-authority/api");
  const turns = createAgentTurnStore(db);
  const owner = await turns.getPending(turnId);
  if (!owner) throw new Error("Owned turn missing");
  if (opts.onPrep) await opts.onPrep(owner.id);
  if (!(await turns.beginDispatch(owner.id))) throw new Error("Owned turn dispatch failed");
  return { id: owner.id, turns, record: owner };
}

export async function admitTestTurn(
  db: TestDb,
  opts: {
    projectId: string;
    userId: string;
    text: string;
    modelId: string;
    ticketId?: string | null;
    intent?: "requirements-interview";
    skillRevisionIds?: string[];
    resolveSkills?: (
      tx: Parameters<Parameters<TestDb["db"]["transaction"]>[0]>[0],
    ) => Promise<string[]>;
    recordUserMessage?: boolean;
    claimAndDispatch?: boolean;
  },
) {
  const [{ createAgentTurnStore }, { appendConversationEntry, ensureConversationIn }] =
    await Promise.all([
      import("../../apps/kabiro/src/agents/turn-authority/api"),
      import("../../apps/kabiro/src/agents/conversations/store"),
    ]);
  const ticketId = opts.ticketId ?? null;
  const conversation = await db.db.transaction((tx) =>
    ensureConversationIn(tx, opts.projectId, ticketId ?? undefined, opts.userId),
  );
  const command = {
    kind: "project-message" as const,
    commandId: uid(),
    projectId: opts.projectId,
    ticketId,
    conversationId: conversation.id,
    createdBy: opts.userId,
    text: opts.text,
    ...(opts.intent && { intent: opts.intent }),
  };
  const turns = createAgentTurnStore(db);
  const admitted = await db.db.transaction(async (tx) =>
    turns.admitIn(
      tx,
      command,
      {
        mode: "plan",
        conversationVersion: conversation.version,
        modelId: opts.modelId,
        ...(opts.resolveSkills
          ? { skillRevisionIds: await opts.resolveSkills(tx) }
          : opts.skillRevisionIds && { skillRevisionIds: opts.skillRevisionIds }),
      },
      opts.recordUserMessage === false
        ? async () => {}
        : async (sql, turn) => {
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
    ),
  );
  const owner = opts.claimAndDispatch
    ? (await claimAndDispatchTurn(db, admitted.turn.id)).record
    : undefined;
  return { ...admitted, command, conversation, turns, owner };
}

export async function seedProjectGraph(sql: SqlExecutor, opts: SeedProjectGraphOptions = {}) {
  const [projectId, userId] = [
    opts.projectId ?? uid(),
    opts.existingUserId ?? opts.userId ?? uid(),
  ];
  const [suffix, email] = [
    projectId.slice(0, 8),
    opts.email ?? `fixture-${userId.slice(0, 8)}@kabiro.local`,
  ];
  const projectSlug = opts.projectSlug ?? `project-${suffix}`;
  if (!opts.existingUserId) {
    await seedUser(sql, {
      id: userId,
      email,
      ...(opts.userName !== undefined && { name: opts.userName }),
      ...(opts.admin && { admin: true }),
    });
  }
  await sql`INSERT INTO kabiro.project(id, slug, name, repository_url, default_branch, actor_template_path, created_by, desktop_background_key)
    VALUES(${projectId}, ${projectSlug}, ${opts.projectName ?? `Fixture Project ${suffix}`}, ${opts.repositoryUrl ?? `https://example.invalid/${projectSlug}.git`},
      ${opts.defaultBranch ?? "main"}, ${opts.actorTemplatePath ?? ".kabiro/actor-template.json"}, ${userId}, ${opts.desktopBackgroundKey ?? "seaport-at-sunrise"})`;
  if (opts.membership !== false) {
    await seedMember(sql, projectId, userId, {
      role: opts.membership?.role ?? "developer",
      manageProject: opts.membership?.manageProject ?? true,
      updatedBy: opts.membership?.updatedBy ?? userId,
    });
  }
  let epicId: string | undefined;
  if (opts.epic) {
    const e = opts.epic === true ? {} : opts.epic;
    epicId = e.id ?? uid();
    await sql`INSERT INTO kabiro.epic(id, project_id, title, description, created_by)
      VALUES(${epicId}, ${projectId}, ${e.title ?? "Fixture Epic"}, ${e.description ?? ""}, ${userId})`;
  }
  const specs = [
    ...(opts.ticket ? [opts.ticket === true ? {} : opts.ticket] : []),
    ...(opts.tickets ?? []),
  ];
  const ticketIds: string[] = [];
  for (const s of specs) {
    ticketIds.push(
      await seedTicket(sql, projectId, userId, {
        ...s,
        epicId: s.epicId === undefined ? (epicId ?? null) : s.epicId,
      }),
    );
  }
  return {
    userId,
    email,
    projectId,
    projectSlug,
    ...(epicId && { epicId }),
    ...(ticketIds[0] && { ticketId: ticketIds[0] }),
    ticketIds,
  };
}

export async function seedKnowledgePage(
  sql: SqlExecutor,
  projectId: string,
  createdBy: string,
  slug: string,
  title: string,
  body: string,
  opts: {
    id?: string;
    generatedBody?: string;
    commitSha?: string;
    state?: "active" | "archived";
    parentId?: string | null;
    sortOrder?: number;
    icon?: string | null;
    version?: number;
    revisionId?: string | null;
  } = {},
): Promise<string> {
  const id = opts.id ?? uid();
  await sql`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,state,parent_id,sort_order,icon,current_revision_id,current_body,generated_body,version,source_commit_sha,created_by)
    VALUES(${id},${projectId},${slug},${title},${opts.state ?? "active"},${opts.parentId ?? null},${opts.sortOrder ?? 0},${opts.icon ?? "knowledge"},${opts.revisionId ?? null},${body},${opts.generatedBody ?? body},${opts.version ?? 1},${opts.commitSha ?? sha("a")},${createdBy})`;
  return id;
}

export const seedSetupReadinessTask = (
  sql: SqlExecutor,
  projectId: string,
  _createdBy: string,
  task: string,
  state: string,
  operationId?: string | null,
) =>
  sql`UPDATE kabiro.project SET setup_readiness = jsonb_set(setup_readiness, ${`{${task}}`}::text[], ${JSON.stringify({ state, ...(operationId ? { operationId } : {}) })}::text::jsonb) WHERE id=${projectId}`;

export async function seedVerification(
  sql: SqlExecutor,
  changeId: string,
  commitSha: string,
  createdBy: string,
  opts: {
    id?: string;
    state?: "pending" | "running" | "succeeded" | "failed";
    pullRequestNumber?: number;
    actionRunId?: number;
    summary?: string | null;
    meta?: Record<string, unknown>;
  } = {},
): Promise<string> {
  const [id, state] = [opts.id ?? uid(), opts.state ?? "succeeded"];
  const done = state === "succeeded" || state === "failed";
  await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,summary,created_by,completed_at,meta)
    VALUES(${id},${changeId},${commitSha},${opts.pullRequestNumber ?? 1},${opts.actionRunId ?? 1},${state},${opts.summary ?? null},${createdBy},${done ? sql`now()` : null},${JSON.stringify(opts.meta ?? {})}::text::jsonb)`;
  return id;
}

export const deliveryPromotionJson = (spec: {
  id: string;
  changeID: string;
  commitSha: string;
  userID: string | null;
  state: "pending" | "succeeded" | "failed";
  previousRuntimeAttemptId?: string | null;
}): string => {
  const now = new Date().toISOString();
  return JSON.stringify({
    id: spec.id,
    ordinal: 1,
    commitSha: spec.commitSha,
    state: spec.state,
    lastError: null,
    createdBy: spec.userID,
    previousRuntimeAttemptId: spec.previousRuntimeAttemptId ?? null,
    replacementRuntimeAttemptId: null,
    requestedAt: now,
    updatedAt: now,
    completedAt: spec.state === "pending" ? null : now,
  });
};

export async function seedApprovalAndMerge(
  sql: SqlExecutor,
  opts: {
    changeID: string;
    verificationID: string;
    commitSha: string;
    baseSha?: string;
    userID: string;
    candidateReviewID?: string | null;
    mergeState: "pending" | "succeeded";
    changeState?: "delivering" | "delivered";
    stagingPromotion?: string;
  },
): Promise<string> {
  const approvalID = uid();
  const approval = JSON.stringify({
    id: approvalID,
    verificationId: opts.verificationID,
    commitSha: opts.commitSha,
    approvedBy: opts.userID,
    approvedAt: new Date().toISOString(),
    candidateReviewId: opts.candidateReviewID ?? null,
  });
  await sql`UPDATE kabiro.change
    SET delivery_approval = ${approval}::text::jsonb,
      state = COALESCE(${opts.changeState ?? null}::text, state),
      staging_promotion = COALESCE(${opts.stagingPromotion ?? null}::text::jsonb, staging_promotion),
      meta = meta || jsonb_build_object('merge', jsonb_build_object(
        'id', ${uid()}::text, 'state', ${opts.mergeState}::text, 'approvalId', ${approvalID}::text,
        'commitSha', ${opts.commitSha}::text, 'baseSha', ${opts.baseSha ?? sha("a")}::text, 'pullRequestNumber', 1,
        'mergeSha', CASE WHEN ${opts.mergeState}='succeeded' THEN ${opts.commitSha}::text ELSE NULL::text END,
        'error', NULL::text, 'createdBy', ${opts.userID}::text, 'createdAt', now()::text, 'updatedAt', now()::text,
        'completedAt', CASE WHEN ${opts.mergeState}='succeeded' THEN now()::text ELSE NULL::text END
      ))
    WHERE id=${opts.changeID}`;
  return approvalID;
}

export async function createNativeServerCaller(
  options: Parameters<typeof createCompiledCaller>[0],
  defaultActor?: string,
  resultLabel = "Server function result",
) {
  const { createCompiledCaller: makeCaller, serverCall: unwrap } = await import(
    "./server-functions"
  );
  const invoke = await makeCaller(options);
  return async (name: string, data?: unknown, actor = defaultActor) => {
    const hdr = actor !== undefined ? { "x-owned-actor": actor } : undefined;
    return unwrap(
      Promise.resolve(fixtureValue(await invoke<unknown>(name, data, hdr), resultLabel)),
    );
  };
}

export function createMemorySecrets<T>(
  stored: Map<string, T> = new Map(),
  hooks: { onRead?: () => void; onCreate?: () => Promise<void> | void } = {},
) {
  const write = async (k: string, v: T) => {
    stored.set(k, v);
    await hooks.onCreate?.();
  };
  return {
    configured: true as const,
    read: async (k: string) => {
      hooks.onRead?.();
      return stored.get(k);
    },
    create: write,
    put: write,
    delete: async (k: string) => {
      stored.delete(k);
    },
  };
}

export async function signInWithAdminPassword(
  sql: SqlExecutor,
  base: string,
  userId: string,
  email: string,
  adminId = "01994a7d-0000-7000-8000-000000000001",
): Promise<string> {
  await sql`INSERT INTO auth.account(id, account_id, provider_id, user_id, password)
    SELECT ${uid()}, ${userId}, 'credential', ${userId}, password FROM auth.account WHERE user_id = ${adminId} AND provider_id = 'credential'`;
  return signInCookie(base, email, "owned-process-password-not-a-secret");
}

export const reservedAttachmentBytes = async (
  sql: SqlExecutor,
  projectID: string,
): Promise<number> => {
  const rows =
    await sql`SELECT COALESCE(sum(byte_length),0)::float8 AS used FROM kabiro.attachment WHERE project_id=${projectID} AND state<>'deleted'`;
  return Number(rows[0]?.["used"] ?? 0);
};

export const makeAttachmentInput = (
  projectId: string,
  name: string,
  bytes: Uint8Array,
  mediaType: "text/plain" | "image/jpeg" = "text/plain",
  extra: { id?: string; draftId?: string } = {},
) => ({
  id: extra.id ?? uid(),
  projectId,
  name,
  mediaType,
  bytes: bytes.byteLength,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  ...(extra.draftId && { draftId: extra.draftId }),
});

export const mockForge = (over: Record<string, unknown> = {}) =>
  ({
    getDefaultBranch: async () => ({ name: "main", headSha: sha("a") }),
    getPullRequest: async () => ({
      number: 1,
      url: "https://forge.invalid/owned/repo/pulls/1",
      headSha: sha("d"),
      merged: false,
    }),
    getFile: async () => "name: verify\n",
    listFiles: async () => [],
    listActionRuns: async () => [],
    deleteRunner: async () => {},
    ...over,
  }) as unknown as ReturnType<typeof import("#forge/forge").createForgejoClient>;

export async function mockDelivery(
  database: TestDb,
  forge: Record<string, unknown>,
  opts: {
    runtime?: Partial<
      Parameters<
        typeof import("../../apps/kabiro/src/coding/delivery/controller").createDeliveryController
      >[1]
    >;
    agent?: Parameters<
      typeof import("../../apps/kabiro/src/coding/delivery/controller").createDeliveryController
    >[2];
    retireBranch?: (changeID: string) => Promise<void>;
    integration?: Parameters<
      typeof import("../../apps/kabiro/src/coding/delivery/controller").createDeliveryController
    >[5];
  } = {},
) {
  const { createDeliveryController } = await import(
    "../../apps/kabiro/src/coding/delivery/controller"
  );
  return createDeliveryController(
    database,
    {
      startVerification: async () => null,
      startStagingReplacement: async () => null,
      pause: async () => null,
      stop: async () => null,
      ...opts.runtime,
    },
    opts.agent ?? { prompt: async () => {} },
    opts.retireBranch ?? (async () => {}),
    { owner: "owned", client: mockForge(forge) },
    opts.integration,
  );
}

export async function createMockMcpToolHandler(
  name: string,
  opts: {
    toolName?: string;
    description?: string;
    withIdArg?: boolean;
    withWrite?: boolean;
    respond?: (args: Record<string, unknown>) => string;
  } = {},
) {
  const [{ createMcpHandler, McpServer }, { z }] = await Promise.all([
    import("@modelcontextprotocol/server"),
    import("zod"),
  ]);
  return createMcpHandler(() => {
    const server = new McpServer({ name, version: "1" });
    server.registerTool(
      opts.toolName ?? (opts.withWrite ? "read_issue" : "read"),
      {
        ...(opts.description && { description: opts.description }),
        inputSchema: opts.withIdArg || opts.withWrite ? z.object({ id: z.string() }) : z.object({}),
        annotations: { readOnlyHint: true },
      },
      async (args: Record<string, unknown>) => ({
        content: [
          {
            type: "text",
            text: opts.respond?.(args) ?? (opts.withWrite ? `Issue ${args["id"]}` : "Owned read"),
          },
        ],
      }),
    );
    if (opts.withWrite)
      server.registerTool(
        "delete_issue",
        { inputSchema: z.object({ id: z.string() }) },
        async () => {
          throw new Error("Write tool must never run");
        },
      );
    return server;
  });
}

export async function seedMcpSource(
  database: TestDb,
  conns: ReturnType<
    typeof import("../../apps/kabiro/src/integrations/mcp/connections").createMCPConnections
  >,
  userId: string,
  opts: {
    scope: "system" | "project" | "personal";
    projectId?: string;
    name?: string;
    endpoint?: string;
    roles?: Array<"planning" | "build">;
    authentication?: "none" | "bearer" | "oauth";
    token?: string;
    reviewFirst?: boolean;
  },
) {
  const { normalizeMCPTools } = await import(
    "../../apps/kabiro/src/integrations/mcp/library-service"
  );
  const [id, revisionId] = [uid(), uid()];
  await conns.library.save(
    {
      libraryId: id,
      revisionId,
      expectedRevision: 0,
      scope: opts.scope,
      ...(opts.projectId && { projectId: opts.projectId }),
      content: {
        name: opts.name ?? `Owned ${opts.scope} source`,
        description: "Owned fixture",
        endpoint: opts.endpoint ?? "https://source.example/mcp",
        provider: "custom",
        authentication: opts.authentication ?? "none",
        roles: opts.roles ?? ["planning", "build"],
      },
    },
    userId,
  );
  await conns.connect(id, userId, {
    commandId: uid(),
    revisionId,
    expectedVersion: 0,
    ...(opts.token && { token: opts.token }),
  });
  const full = await database.db.transaction((tx) => conns.library.connectionIn(tx, id));
  const tool = normalizeMCPTools(full.tools)[0];
  if (opts.reviewFirst !== false && tool) await conns.library.review(id, userId, [tool.name]);
  return { id, revisionId, full, tool };
}

export async function uploadAttachment(
  store: ReturnType<typeof createAttachmentStore>,
  projectId: string,
  userId: string,
  name: string,
  bytes: Uint8Array,
  mediaType: "text/plain" | "image/jpeg" = "text/plain",
) {
  const input = makeAttachmentInput(projectId, name, bytes, mediaType);
  await store.begin(userId, input);
  await store.upload(userId, input.id, bytes);
  return input;
}
