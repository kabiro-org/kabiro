import { posix } from "node:path";
import { ClientError, OpenCode } from "@opencode/client";
import { z } from "zod";
import type { RuntimeHub } from "../../coding/runtime/api";
import { listOpenCodeSessionTree } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { waitAbortable } from "../../shared/event-stream";
import { runBounded } from "../../shared/run-bounded";

type AgentTransport = (request: Request, path: string) => Promise<Response>;
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type OpenCodePermission = { action: string; resource: string; effect: "allow" | "deny" | "ask" };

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
const activeSessionsSchema = z.record(z.string(), z.object({ type: z.literal("running") }));

export async function readOpenCodeWorkspace(
  client: OpenCodeClient,
  signal: AbortSignal = AbortSignal.timeout(5_000),
) {
  const context = await client.location.get(undefined, { signal });
  const directory = nativeDirectory.parse(context.directory);
  const checkoutDirectory = nativeDirectory.parse(context.project.directory);
  if (directory !== checkoutDirectory && !directory.startsWith(`${checkoutDirectory}/`))
    throw new Error("OpenCode workspace is outside its native checkout");
  return { location: { directory }, checkoutDirectory };
}

export const isOpenCodeObservationTransportError = (error: unknown) =>
  (error instanceof ClientError && error.reason === "Transport") ||
  (error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name));

export async function readOpenCodeInputMessages(
  client: OpenCodeClient,
  sessionID: string,
  promptID: string,
  signal = AbortSignal.timeout(5_000),
) {
  const data: Awaited<ReturnType<typeof client.message.list>>["data"][number][] = [];
  const [seen, cursors] = [new Set<string>(), new Set<string>()];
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
  const ops: Promise<unknown>[] = [
    ...entries
      .filter((e) => e.key.startsWith(prefix) && !expected.has(e.key))
      .map((e) =>
        client.session.instructions.entry.remove(
          { sessionID: input.sessionID, key: e.key },
          timeout5s(),
        ),
      ),
    ...[...expected]
      .filter(([key, value]) => existing.get(key) !== value)
      .map(([key, value]) =>
        client.session.instructions.entry.put(
          { sessionID: input.sessionID, key, value },
          timeout5s(),
        ),
      ),
  ];
  if (ops.length) await Promise.all(ops);
}

export async function promptRecordedOpenCodeInput(
  client: OpenCodeClient,
  input: {
    readonly sessionID: string;
    readonly promptID: string;
    readonly text: string;
    readonly bootstrap: boolean;
    readonly skills?: readonly { id: string }[];
  },
  resume: boolean,
): Promise<OpenCodeAdmission> {
  const admitted = await client.session.prompt({
    sessionID: input.sessionID,
    id: input.promptID,
    text: input.text,
    ...(input.skills?.length ? { skills: input.skills } : {}),
    ...(input.bootstrap ? { metadata: { kabiroBootstrap: true } } : {}),
    delivery: "queue",
    resume,
  });
  if (!admitted?.id) throw new Error("OpenCode returned an invalid durable admission");
  const receipt: OpenCodeAdmission = {
    id: admitted.id,
    sessionID: input.sessionID,
    state: "queued",
  };
  if (resume) return receipt;
  const inbox = await client.session.inbox.list({ sessionID: input.sessionID });
  return inbox.some((item) => item.id === input.promptID)
    ? receipt
    : { ...receipt, state: "promoted" };
}

export async function observeOpenCodeWork(client: OpenCodeClient, root: string) {
  const session = await client.session.get({ sessionID: root }, timeout5s());
  const location = { directory: nativeDirectory.parse(session.location.directory) };
  const [tree, rawShells, rawActive] = await Promise.all([
    listOpenCodeSessionTree(client, root),
    client.shell.list({ location }, timeout5s()),
    client.session.active(timeout5s()),
  ]);
  const sessionIDs = new Set(tree);
  const shells = rawShells.data.filter((s) => s.status === "running");
  const active = activeSessionsSchema.parse(rawActive);
  const shellSid = (s: (typeof shells)[number]) =>
    typeof s.metadata?.["sessionID"] === "string" && s.metadata["sessionID"].length > 0
      ? s.metadata["sessionID"]
      : null;
  const ownedShells = shells.filter((s) => {
    const sid = shellSid(s);
    return sid !== null && sessionIDs.has(sid);
  });
  const unknownShell = shells.some((s) => shellSid(s) === null);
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

export async function interruptOpenCodeSession(client: OpenCodeClient, sessionID: string) {
  try {
    const result = await client.session.interrupt({ sessionID }, timeout5s());
    const work = await observeOpenCodeWork(client, sessionID);
    const children = work.sessionIDs.toReversed().filter((child) => child !== sessionID);
    await Promise.all([
      runBounded(children, 4, async (child) => {
        await client.session.interrupt({ sessionID: child }, timeout5s());
        const inbox = await client.session.inbox.list({ sessionID: child }, timeout5s());
        await Promise.all(
          inbox.map((input) =>
            client.session.inbox.cancel({ sessionID: child, inboxID: input.id }, timeout5s()),
          ),
        );
      }),
      runBounded(work.shells, 4, (shell) =>
        client.shell.remove({ id: shell.id, location: work.location }, timeout5s()),
      ),
    ]);
    if (work.shells.length || work.sessionIDs.length > 1)
      await client.session.interrupt({ sessionID }, timeout5s());
    if (work.unknownShell) return "unconfirmed";
    if (result.interrupted) return "interrupted";
    return (await observeOpenCodeWork(client, sessionID)).running ? "unconfirmed" : "interrupted";
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "_tag" in cause &&
      cause._tag === "SessionNotFoundError" &&
      "sessionID" in cause &&
      cause.sessionID === sessionID
    )
      return "absent";
    throw cause;
  }
}

export async function cancelQueuedOpenCodeInput(
  client: OpenCodeClient,
  sessionID: string,
  promptID: string,
) {
  const inbox = await client.session.inbox.list({ sessionID });
  if (inbox.some((item) => item.id === promptID))
    await client.session.inbox.cancel({ sessionID, inboxID: promptID });
}

export async function ensureOpenCodeSession(
  client: OpenCodeClient,
  options: {
    sessionID: string;
    title: string;
    location: { directory: string };
    modelID: string;
    permissions: OpenCodePermission[];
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
  return OpenCode.make({
    baseUrl: "http://opencode.runtime",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request && !init ? input : new Request(input, init);
      const url = new URL(request.url);
      return transport(request, `${url.pathname}${url.search}`);
    }) as typeof fetch,
  });
}

export const createAttemptOpenCodeClient = (hub: Pick<RuntimeHub, "request">, attemptID: string) =>
  createOpenCodeClient((request, path) => hub.request(attemptID, "agent", request, path));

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
): Promise<{ location: { directory: string }; checkoutDirectory: string }> {
  const deadline = Date.now() + (options.timeoutMS ?? 60_000);
  const probeTimeoutMS = options.probeTimeoutMS ?? 2_000;
  let delayMS = 100;
  while (Date.now() < deadline) {
    options.signal?.throwIfAborted();
    if (options.authorized && !(await options.authorized()))
      throw new CommandError(
        "conflict",
        options.unauthorizedMessage ??
          "Implementation startup was stopped or its authority changed",
      );
    try {
      const probeSignal = options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(probeTimeoutMS)])
        : AbortSignal.timeout(probeTimeoutMS);
      const [models, workspace] = await Promise.all([
        client.model.list(undefined, { signal: probeSignal }),
        readOpenCodeWorkspace(client, probeSignal),
        ...(options.checkServerInfo ? [client.server.info({ signal: probeSignal })] : []),
      ]);
      if (
        models.data.some(
          (m) =>
            (!options.providerID || m.providerID === options.providerID) &&
            m.id === options.modelID,
        )
      ) {
        if (options.authorized && !(await options.authorized()))
          throw new CommandError("conflict", "Build authority changed during startup");
        return workspace;
      }
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      options.signal?.throwIfAborted();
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

async function registerOpenCodeFacade(
  client: OpenCodeClient,
  server: keyof typeof facades,
  url: string,
  bearer: string,
) {
  const facade = facades[server];
  await client.experimental.mcp.add(
    {
      server,
      config: {
        type: "remote",
        url,
        headers: { Authorization: `Bearer ${bearer}` },
        oauth: false,
        codemode: false,
        protocol: "legacy",
        timeout: facade.timeout,
      },
    },
    { signal: AbortSignal.timeout(30_000) },
  );
  const servers = await client.mcp.list(undefined, timeout5s());
  if (!servers.data.some((entry) => entry.name === server && entry.status.status === "connected"))
    throw new Error(facade.failure);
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

type EventSource = {
  controller: AbortController;
  listeners: Set<(type: string) => void>;
  done: Promise<void>;
};

export function createOpenCodeEvents(client: (attemptID: string) => OpenCodeClient) {
  let closed = false;
  const [active, draining] = [new Map<string, EventSource>(), new Set<EventSource>()];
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
            await waitAbortable(controller.signal, Math.min(5_000, 250 * 2 ** failures++));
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
