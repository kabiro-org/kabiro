import { posix } from "node:path";
import { ClientError, OpenCode } from "@opencode/client";
import { z } from "zod";
import { type TurnUsage, unavailableTurnUsage } from "#domain/usage";
import type { RuntimeHub } from "../../coding/runtime/api";
import { listOpenCodeSessionTree } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { runBounded } from "../../shared/run-bounded";

type AgentTransport = (request: Request, path: string) => Promise<Response>;
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;

type RecordedInput = {
  readonly sessionID: string;
  readonly promptID: string;
  readonly text: string;
  readonly bootstrap: boolean;
  readonly skills?: readonly { id: string }[];
};

export type OpenCodeAdmission = {
  readonly id: string;
  readonly sessionID: string;
  readonly state: "queued" | "promoted";
};

const nativeDirectory = z
  .string()
  .refine(
    (v) =>
      posix.isAbsolute(v) &&
      posix.normalize(v) === v &&
      v !== "/" &&
      !v.endsWith("/") &&
      !/[\0\r\n]/.test(v),
    "OpenCode workspace directory is invalid",
  );

const timeout5s = () => ({ signal: AbortSignal.timeout(5_000) });

const admissionInput = z.object({
  id: z.string().min(1),
  sessionID: z.string().min(1),
  type: z.literal("user"),
  time: z.object({ created: z.number().int().nonnegative() }),
  delivery: z.literal("queue"),
  payload: z.object({
    text: z.string(),
    files: z.array(z.unknown()).max(0).optional(),
    agents: z.array(z.unknown()).max(0).optional(),
    skills: z
      .array(
        z
          .object({ id: z.string(), name: z.string().optional(), text: z.string().optional() })
          .strict(),
      )
      .max(16)
      .optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
});

const permissionsInput = (sessionID: string) =>
  z.object({
    id: z.literal(sessionID),
    permissions: z
      .array(
        z
          .object({
            action: z.string(),
            resource: z.string(),
            effect: z.enum(["allow", "deny", "ask"]),
          })
          .strict(),
      )
      .optional(),
  });

const isMissingSession = (cause: unknown, sessionID: string) => {
  const res = z
    .object({ _tag: z.literal("SessionNotFoundError"), sessionID: z.string() })
    .safeParse(cause);
  return res.success && res.data.sessionID === sessionID;
};

export async function readOpenCodeWorkspace(client: OpenCodeClient) {
  const context = await client.location.get(undefined, timeout5s());
  const directory = nativeDirectory.parse(context.directory);
  const checkoutDirectory = nativeDirectory.parse(context.project.directory);
  if (directory !== checkoutDirectory && !directory.startsWith(`${checkoutDirectory}/`)) {
    throw new Error("OpenCode workspace is outside its native checkout");
  }
  return { location: { directory }, checkoutDirectory };
}

export const isOpenCodeObservationTransportError = (error: unknown) =>
  (error instanceof ClientError && error.reason === "Transport") ||
  (error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name));

export const installedOpenCodeSkillIDs = (skills: readonly { id: string; path: string }[]) =>
  skills
    .filter((s) => s.path !== `skill://${s.id}/SKILL.md`)
    .map((s) => s.id)
    .sort();

export function decodeOpenCodeAdmission(
  value: unknown,
  expected: RecordedInput,
): OpenCodeAdmission {
  const result = admissionInput.safeParse(value);
  if (!result.success) throw new Error("OpenCode returned an invalid durable admission");
  const admitted = result.data;
  if (
    admitted.id !== expected.promptID ||
    admitted.sessionID !== expected.sessionID ||
    admitted.payload.text !== expected.text ||
    JSON.stringify((admitted.payload.skills ?? []).map((s) => ({ id: s.id }))) !==
      JSON.stringify(expected.skills ?? []) ||
    (expected.bootstrap && admitted.payload.metadata?.["kabiroBootstrap"] !== true)
  ) {
    throw new Error("OpenCode durable admission does not match its recorded input");
  }
  return { id: admitted.id, sessionID: admitted.sessionID, state: "queued" };
}

export async function readOpenCodeInputMessages(
  client: OpenCodeClient,
  sessionID: string,
  promptID: string,
  signal = AbortSignal.timeout(5_000),
) {
  const data: Awaited<ReturnType<typeof client.message.list>>["data"][number][] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    signal.throwIfAborted();
    const page = await client.message.list(
      { sessionID, limit: 100, ...(cursor ? { cursor } : { order: "desc" as const }) },
      { signal },
    );
    for (const msg of page.data) {
      if (seen.has(msg.id)) continue;
      seen.add(msg.id);
      data.push(msg);
      if (msg.id === promptID) return { data };
    }
    cursor = page.cursor?.next ?? undefined;
    if (!cursor) return { data };
    if (cursors.has(cursor)) throw new Error("OpenCode repeated a message cursor");
    cursors.add(cursor);
  }
}

export async function syncOpenCodeInputGuidance(
  client: OpenCodeClient,
  input: {
    sessionID: string;
    skills: readonly { id: string }[];
    skillManifest: { files: readonly { path: string; body: string }[] };
  },
) {
  const prefix = "kabiro-skill-";
  const expected = new Map<string, string>(
    input.skills.map((skill) => {
      const file = input.skillManifest.files.find((f) => f.path === `${skill.id}/SKILL.md`);
      if (!file) throw new Error("Admitted native guidance has no exact Skill package");
      return [`${prefix}${skill.id}`, Buffer.from(file.body, "base64").toString("utf8")] as const;
    }),
  );
  const entries = await client.session.instructions.entry.list(
    { sessionID: input.sessionID },
    timeout5s(),
  );
  const existing = new Map(entries.map((entry) => [entry.key, entry.value]));
  const operations: Promise<unknown>[] = [];
  for (const entry of entries) {
    if (!entry.key.startsWith(prefix) || expected.has(entry.key)) continue;
    operations.push(
      client.session.instructions.entry.remove(
        { sessionID: input.sessionID, key: entry.key },
        timeout5s(),
      ),
    );
  }
  for (const [key, value] of expected) {
    if (existing.get(key) === value) continue;
    operations.push(
      client.session.instructions.entry.put(
        { sessionID: input.sessionID, key, value },
        timeout5s(),
      ),
    );
  }
  if (operations.length) await Promise.all(operations);
}

export async function promptRecordedOpenCodeInput(
  client: OpenCodeClient,
  input: RecordedInput,
  resume: boolean,
) {
  const admitted = await client.session.prompt({
    sessionID: input.sessionID,
    id: input.promptID,
    text: input.text,
    ...(input.skills?.length ? { skills: input.skills } : {}),
    ...(input.bootstrap ? { metadata: { kabiroBootstrap: true } } : {}),
    delivery: "queue",
    resume,
  });
  const receipt = decodeOpenCodeAdmission(admitted, input);
  if (resume) return receipt;
  const inbox = await client.session.inbox.list({ sessionID: input.sessionID });
  return inbox.some((item) => item.id === input.promptID)
    ? receipt
    : { ...receipt, state: "promoted" };
}

const hasQuestionDenyTail = (
  permissions: readonly { action: string; resource: string; effect: "allow" | "deny" | "ask" }[],
) => {
  const last = permissions.at(-1);
  return last?.action === "question" && last.resource === "*" && last.effect === "deny";
};

export async function ensureOpenCodeMessageBoundary(
  client: OpenCodeClient,
  sessionID: string,
  knownSession?: unknown,
) {
  const deadline = Date.now() + 30_000;
  let messages: Awaited<ReturnType<typeof client.message.list>>;
  for (;;) {
    try {
      messages = await client.message.list({ sessionID, limit: 1 });
      break;
    } catch (error) {
      const unavailable = z
        .object({ cause: z.object({ status: z.literal(503) }) })
        .safeParse(error);
      if (!unavailable.success || Date.now() >= deadline) throw error;
      await Bun.sleep(100);
    }
  }
  if (messages.data.length === 0) await client.session.switchAgent({ sessionID, agent: "build" });
  const known =
    knownSession !== undefined ? permissionsInput(sessionID).safeParse(knownSession) : null;
  if (known?.success && hasQuestionDenyTail(known.data.permissions ?? [])) return;
  const result = permissionsInput(sessionID).safeParse(
    await client.session.get({ sessionID }, timeout5s()),
  );
  if (!result.success) throw new Error("OpenCode interaction boundary could not be confirmed");
  const current = result.data.permissions ?? [];
  if (hasQuestionDenyTail(current)) return;
  await client.session.update(
    {
      sessionID,
      permissions: [...current, { action: "question", resource: "*", effect: "deny" as const }],
    },
    timeout5s(),
  );
}

export const openCodeActiveSessionsSchema = z.record(
  z.string(),
  z.object({ type: z.literal("running") }),
);

export async function observeOpenCodeWork(client: OpenCodeClient, root: string) {
  const session = await client.session.get({ sessionID: root }, timeout5s());
  if (session.id !== root) throw new Error("OpenCode root Session has inconsistent ancestry");
  const location = { directory: nativeDirectory.parse(session.location.directory) };
  const [tree, rawShells, rawActive] = await Promise.all([
    listOpenCodeSessionTree(client, root, location.directory),
    client.shell.list({ location }, timeout5s()),
    client.session.active(timeout5s()),
  ]);
  const sessionIDs = new Set(tree);
  const shells = z
    .array(
      z.object({
        id: z.string().min(1),
        status: z.literal("running"),
        metadata: z.object({ sessionID: z.string().optional() }),
      }),
    )
    .parse(rawShells.data);
  const active = openCodeActiveSessionsSchema.parse(rawActive);
  const ownedShells = shells.filter(
    (s) => s.metadata.sessionID && sessionIDs.has(s.metadata.sessionID),
  );
  const unknownShell = shells.some((s) => !s.metadata.sessionID);
  const sessionsRunning = [...sessionIDs].some((id) => Object.hasOwn(active, id));
  return {
    location,
    sessionIDs: [...sessionIDs],
    shells: ownedShells,
    running: unknownShell || ownedShells.length > 0 || sessionsRunning,
    sessionsRunning,
    unknownShell,
  };
}

const OPENCODE_CHILD_CONCURRENCY = 4;

async function isEmptyQuiescentSession(client: OpenCodeClient, sessionID: string) {
  const [inbox, session] = await Promise.all([
    client.session.inbox.list({ sessionID }, timeout5s()),
    client.session.get({ sessionID }, timeout5s()),
  ]);
  return Array.isArray(inbox) && inbox.length === 0 && session.id === sessionID && !session.revert;
}

export async function confirmSettledOpenCodeInput(
  client: OpenCodeClient,
  sessionID: string,
  _promptID: string,
  options?: { requireEmpty?: boolean },
) {
  try {
    if (!(await isEmptyQuiescentSession(client, sessionID))) return false;
    if (options?.requireEmpty) {
      const messages = await client.message.list({ sessionID, limit: 1 }, timeout5s());
      if (messages.data.length !== 0) return false;
    }
    const work = await observeOpenCodeWork(client, sessionID);
    if (work.running) return false;
    let quiescent = true;
    await runBounded(
      work.sessionIDs,
      OPENCODE_CHILD_CONCURRENCY,
      async (child) => {
        if (!(await isEmptyQuiescentSession(client, child))) quiescent = false;
      },
      { shouldStop: () => !quiescent },
    );
    return quiescent;
  } catch (cause) {
    return isMissingSession(cause, sessionID);
  }
}

export async function interruptOpenCodeSession(client: OpenCodeClient, sessionID: string) {
  try {
    const result = await client.session.interrupt({ sessionID }, timeout5s());
    const work = await observeOpenCodeWork(client, sessionID);
    const children = work.sessionIDs.toReversed().filter((child) => child !== sessionID);
    await Promise.all([
      runBounded(children, OPENCODE_CHILD_CONCURRENCY, async (child) => {
        await client.session.interrupt({ sessionID: child }, timeout5s());
        const inbox = await client.session.inbox.list({ sessionID: child }, timeout5s());
        await Promise.all(
          inbox.map((input) =>
            client.session.inbox.cancel({ sessionID: child, inboxID: input.id }, timeout5s()),
          ),
        );
      }),
      runBounded(work.shells, OPENCODE_CHILD_CONCURRENCY, async (shell) => {
        await client.shell.remove({ id: shell.id, location: work.location }, timeout5s());
      }),
    ]);
    if (work.shells.length || work.sessionIDs.length > 1) {
      await client.session.interrupt({ sessionID }, timeout5s());
    }
    if (work.unknownShell) return "unconfirmed";
    if (result.interrupted) return "interrupted";
    return (await observeOpenCodeWork(client, sessionID)).running ? "unconfirmed" : "interrupted";
  } catch (cause) {
    if (isMissingSession(cause, sessionID)) return "absent";
    throw cause;
  }
}

export async function cancelQueuedOpenCodeInput(
  client: OpenCodeClient,
  sessionID: string,
  promptID: string,
) {
  const inbox = await client.session.inbox.list({ sessionID });
  if (inbox.some((item) => item.id === promptID)) {
    await client.session.inbox.cancel({ sessionID, inboxID: promptID });
  }
  return confirmSettledOpenCodeInput(client, sessionID, promptID);
}

export async function ensureOpenCodeSession(
  client: OpenCodeClient,
  options: {
    sessionID: string;
    title: string;
    location: { directory: string };
    modelID: string;
    permissions: Array<{ action: string; resource: string; effect: "allow" | "deny" | "ask" }>;
  },
) {
  try {
    await client.session.get(
      { sessionID: options.sessionID },
      { signal: AbortSignal.timeout(4_000) },
    );
    await client.session.update(
      { sessionID: options.sessionID, permissions: options.permissions },
      { signal: AbortSignal.timeout(4_000) },
    );
  } catch {
    await client.session.create(
      {
        id: options.sessionID,
        title: options.title,
        location: options.location,
        model: { providerID: "kabiro", id: options.modelID },
        permissions: options.permissions,
      },
      { signal: AbortSignal.timeout(8_000) },
    );
  }
}

export function createOpenCodeClient(transport: AgentTransport) {
  const runtimeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request && !init ? input : new Request(input, init);
    const url = new URL(request.url);
    return transport(request, `${url.pathname}${url.search}`);
  }) as typeof fetch;
  return OpenCode.make({ baseUrl: "http://opencode.runtime", fetch: runtimeFetch });
}

export function createAttemptOpenCodeClient(hub: Pick<RuntimeHub, "request">, attemptID: string) {
  return createOpenCodeClient((request, path) => hub.request(attemptID, "agent", request, path));
}

export async function awaitOpenCodeModel(
  client: OpenCodeClient,
  options: {
    modelID: string;
    timeoutMS?: number | undefined;
    probeTimeoutMS?: number | undefined;
    checkServerInfo?: boolean | undefined;
    providerID?: string | undefined;
    signal?: AbortSignal | undefined;
    authorized?: (() => Promise<boolean>) | undefined;
    unauthorizedMessage?: string | undefined;
    timeoutMessage?: string | undefined;
  },
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMS ?? 60_000);
  const probeTimeoutMS = options.probeTimeoutMS ?? 2_000;
  let delayMS = 100;
  while (Date.now() < deadline) {
    options.signal?.throwIfAborted();
    if (options.authorized && !(await options.authorized())) {
      throw new CommandError(
        "conflict",
        options.unauthorizedMessage ??
          "Implementation startup was stopped or its authority changed",
      );
    }
    try {
      const probeSignal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(probeTimeoutMS)])
        : AbortSignal.timeout(probeTimeoutMS);
      const models = options.checkServerInfo
        ? (
            await Promise.all([
              client.server.info({ signal: probeSignal }),
              client.model.list(undefined, { signal: probeSignal }),
            ])
          )[1]
        : await client.model.list(undefined, { signal: probeSignal });
      if (
        models.data.some(
          (m) =>
            (!options.providerID || m.providerID === options.providerID) &&
            m.id === options.modelID,
        )
      ) {
        if (options.authorized && !(await options.authorized())) {
          throw new CommandError("conflict", "Build authority changed during startup");
        }
        return;
      }
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      options.signal?.throwIfAborted();
      // Only read-only readiness probes retry. No Session or prompt has been dispatched.
    }
    await Bun.sleep(delayMS);
    delayMS = Math.min(delayMS * 2, 500);
  }
  throw new CommandError(
    "unavailable",
    options.timeoutMessage ??
      "OpenCode and the configured Kabiro model did not become ready. The IDE remains available.",
  );
}

export async function drainOpenCodeActive(
  client: Pick<OpenCodeClient, "session">,
  signal?: AbortSignal,
  timeoutMS = 8_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMS;
  while (Date.now() < deadline && !signal?.aborted) {
    const probeSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(2_000)])
      : AbortSignal.timeout(2_000);
    const parsed = openCodeActiveSessionsSchema.safeParse(
      await client.session.active({ signal: probeSignal }).catch(() => null),
    );
    if (parsed.success && Object.keys(parsed.data).length === 0) break;
    await Bun.sleep(400);
  }
}

const facades = {
  kabiro_browser: {
    timeout: { startup: 10_000, catalog: 10_000, execution: 245_000 },
    failure: "The native Kabiro browser tools did not connect before Build dispatch",
  },
  kabiro_sources: {
    timeout: { startup: 10_000, catalog: 15_000, execution: 35_000 },
    failure: "The admitted MCP source tools did not connect before Build dispatch",
  },
};

export async function connectOpenCodeRemoteMcp(
  client: OpenCodeClient,
  options: {
    server: string;
    url: string;
    bearer: string;
    timeout: { startup: number; catalog: number; execution: number };
    signal?: AbortSignal;
  },
): Promise<boolean> {
  const addSignal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000);
  const listSignal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(5_000)])
    : AbortSignal.timeout(5_000);
  await client.experimental.mcp.add(
    {
      server: options.server,
      config: {
        type: "remote",
        url: options.url,
        headers: { Authorization: `Bearer ${options.bearer}` },
        oauth: false,
        codemode: false,
        protocol: "legacy",
        timeout: options.timeout,
      },
    },
    { signal: addSignal },
  );
  const servers = await client.mcp.list(undefined, { signal: listSignal });
  return servers.data.some(
    (entry) => entry.name === options.server && entry.status.status === "connected",
  );
}

async function registerOpenCodeFacade(
  client: OpenCodeClient,
  server: keyof typeof facades,
  endpoint: string,
  bearer: string,
) {
  const facade = facades[server];
  const connected = await connectOpenCodeRemoteMcp(client, {
    server,
    url: endpoint,
    bearer,
    timeout: facade.timeout,
  });
  if (!connected) throw new Error(facade.failure);
}

export const connectOpenCodeBrowser = (client: OpenCodeClient, endpoint: string, bearer: string) =>
  registerOpenCodeFacade(client, "kabiro_browser", endpoint, bearer);

export const connectOpenCodeSources = (client: OpenCodeClient, endpoint: string, bearer: string) =>
  registerOpenCodeFacade(
    client,
    "kabiro_sources",
    endpoint.replace("/internal/build-browser/", "/internal/mcp/"),
    bearer,
  );

const tokenCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const tokensInput = z.object({
  input: tokenCount,
  output: tokenCount,
  reasoning: tokenCount,
  cache: z.object({ read: tokenCount, write: tokenCount }),
});

export function observeOpenCodeUsage(
  messages: readonly {
    id: string;
    type: string;
    time: { created: number; completed?: number };
    tokens?: unknown;
  }[],
  promptID: string,
): TurnUsage {
  const boundary = messages.findIndex((m) => m.id === promptID && m.type === "user");
  if (boundary < 0) return unavailableTurnUsage();
  const newerInput = messages.slice(0, boundary).findLastIndex((m) => m.type === "user");
  const assistants = messages.slice(newerInput + 1, boundary).filter((m) => m.type === "assistant");
  const counts = assistants.flatMap((message) => {
    if (!message.time.completed) return [];
    const parsed = tokensInput.safeParse(message.tokens);
    if (
      !parsed.success ||
      !Object.values(parsed.data.cache)
        .concat(parsed.data.input, parsed.data.output, parsed.data.reasoning)
        .some((v) => v > 0)
    ) {
      return [];
    }
    return [parsed.data];
  });
  if (!counts.length) return unavailableTurnUsage();
  const sum = (read: (t: z.infer<typeof tokensInput>) => number) => {
    const total = counts.reduce((acc, t) => acc + read(t), 0);
    return Number.isSafeInteger(total) ? total : null;
  };
  return {
    source: "opencode-provider",
    coverage: counts.length === assistants.length ? "complete" : "partial",
    inputTokens: sum((t) => t.input),
    outputTokens: sum((t) => t.output),
    reasoningTokens: sum((t) => t.reasoning),
    cacheReadTokens: sum((t) => t.cache.read),
    cacheWriteTokens: sum((t) => t.cache.write),
    observedAt: new Date().toISOString(),
  };
}

type EventSource = {
  controller: AbortController;
  listeners: Set<(type: string) => void>;
  done: Promise<void>;
};

export function createOpenCodeEvents(client: (attemptID: string) => OpenCodeClient) {
  let closed = false;
  const active = new Map<string, EventSource>();
  const draining = new Set<EventSource>();
  const drain = (attemptID: string, source: EventSource) => {
    if (active.get(attemptID) !== source) return;
    active.delete(attemptID);
    draining.add(source);
    source.listeners.clear();
    source.controller.abort();
  };
  return {
    subscribe(attemptID: string, notify: (type: string) => void) {
      if (closed) return () => {};
      let source = active.get(attemptID);
      if (!source) {
        const controller = new AbortController();
        const listeners = new Set<(type: string) => void>();
        const emit = (type: string) => {
          for (const listener of listeners) {
            if (closed || controller.signal.aborted) break;
            listener(type);
          }
        };
        const done = (async () => {
          let failures = 0;
          while (!controller.signal.aborted) {
            try {
              for await (const event of client(attemptID).event.subscribe({
                signal: controller.signal,
              })) {
                if (controller.signal.aborted) break;
                failures = 0;
                emit(event.type);
              }
            } catch {
              /* reconnect on live stream drop */
            }
            if (controller.signal.aborted) break;
            emit("kabiro.disconnected");
            await new Promise<void>((resolve) => {
              const finish = () => {
                clearTimeout(timer);
                controller.signal.removeEventListener("abort", finish);
                resolve();
              };
              const timer = setTimeout(finish, Math.min(5_000, 250 * 2 ** failures++));
              controller.signal.addEventListener("abort", finish, { once: true });
            });
          }
        })();
        const owned: EventSource = {
          controller,
          listeners,
          done: done.finally(() => draining.delete(owned)),
        };
        source = owned;
        active.set(attemptID, source);
      }
      source.listeners.add(notify);
      const owned = source;
      return () => {
        owned.listeners.delete(notify);
        if (!owned.listeners.size) drain(attemptID, owned);
      };
    },
    async shutdown() {
      closed = true;
      for (const [attemptID, source] of active) drain(attemptID, source);
      await Promise.all([...draining].map((source) => source.done));
    },
  };
}

export function createActivityWake(signal: AbortSignal) {
  let revision = 0;
  let release: (() => void) | undefined;
  const notify = () => {
    revision++;
    release?.();
  };
  signal.addEventListener("abort", notify, { once: true });
  return {
    notify,
    revision: () => revision,
    wait(after: number, timeout: number) {
      if (signal.aborted || after !== revision) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          release = undefined;
          resolve();
        };
        const timer = setTimeout(finish, timeout);
        release = finish;
      });
    },
    dispose() {
      signal.removeEventListener("abort", notify);
      release?.();
    },
  };
}
