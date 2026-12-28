import { posix } from "node:path";
import { ClientError, OpenCode } from "@opencode/client";
import { z } from "zod";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { waitAbortable } from "../../shared/event-stream";
import { runBounded } from "../../shared/run-bounded";

type AgentTransport = (request: Request, path: string) => Promise<Response>;
type OpenCodeClient = ReturnType<typeof createOpenCodeClient>;
type OpenCodePermission = { action: string; resource: string; effect: "allow" | "deny" | "ask" };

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
const t = (ms = 5_000) => ({ signal: AbortSignal.timeout(ms) });
const activeSessionsSchema = z.record(z.string(), z.object({ type: z.literal("running") }));

export async function readOpenCodeWorkspace(
  client: OpenCodeClient,
  signal: AbortSignal = AbortSignal.timeout(5_000),
) {
  const ctx = await client.location.get(undefined, { signal });
  const [directory, checkoutDirectory] = [
    nativeDirectory.parse(ctx.directory),
    nativeDirectory.parse(ctx.project.directory),
  ];
  if (directory !== checkoutDirectory && !directory.startsWith(`${checkoutDirectory}/`))
    throw new Error("OpenCode workspace is outside its native checkout");
  return { location: { directory }, checkoutDirectory };
}

export const isOpenCodeObservationTransportError = (error: unknown) =>
  (error instanceof ClientError && error.reason === "Transport") ||
  (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError"));

export async function readOpenCodeInputMessages(
  client: OpenCodeClient,
  sessionID: string,
  promptID: string,
  signal = AbortSignal.timeout(5_000),
) {
  const data: Awaited<ReturnType<typeof client.message.list>>["data"][number][] = [];
  const [seen, cursors] = [new Set<string>(), new Set<string>()];
  for (let cursor: string | undefined; ; ) {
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

export async function listOpenCodeSessionTree(
  client: {
    session: {
      list(
        input: { parentID?: string; limit?: number; cursor?: string },
        options?: { signal?: AbortSignal },
      ): Promise<{ data: ReadonlyArray<{ id: string }>; cursor: { next?: string | null } }>;
    };
  },
  root: string,
): Promise<string[]> {
  const result = [root];
  const seen = new Set(result);
  for (let frontier = [root]; frontier.length > 0; ) {
    const levels: string[][] = Array.from({ length: frontier.length }, () => []);
    await runBounded(frontier, 4, async (parentID, index) => {
      for (let cursor: string | undefined; ; ) {
        const page = await client.session.list(
          { parentID, limit: 100, ...(cursor ? { cursor } : {}) },
          t(),
        );
        for (const child of page.data)
          if (!seen.has(child.id)) {
            seen.add(child.id);
            levels[index]?.push(child.id);
          }
        cursor = page.cursor.next ?? undefined;
        if (!cursor) break;
      }
    });
    frontier = levels.flat();
    result.push(...frontier);
  }
  return result;
}

export async function observeOpenCodeWork(client: OpenCodeClient, root: string) {
  const session = await client.session.get({ sessionID: root }, t());
  const location = { directory: nativeDirectory.parse(session.location.directory) };
  const [tree, rawShells, rawActive] = await Promise.all([
    listOpenCodeSessionTree(client, root),
    client.shell.list({ location }, t()),
    client.session.active(t()),
  ]);
  const sessionIDs = new Set(tree);
  const shells = rawShells.data.filter((s) => s.status === "running");
  const active = activeSessionsSchema.parse(rawActive);
  const shellSid = (s: (typeof shells)[number]) =>
    typeof s.metadata?.["sessionID"] === "string" && s.metadata["sessionID"]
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
    const result = await client.session.interrupt({ sessionID }, t());
    const work = await observeOpenCodeWork(client, sessionID);
    const children = work.sessionIDs.toReversed().filter((child) => child !== sessionID);
    await Promise.all([
      runBounded(children, 4, async (child) => {
        await client.session.interrupt({ sessionID: child }, t());
        const inbox = await client.session.inbox.list({ sessionID: child }, t());
        await Promise.all(
          inbox.map((i) => client.session.inbox.cancel({ sessionID: child, inboxID: i.id }, t())),
        );
      }),
      runBounded(work.shells, 4, (s) =>
        client.shell.remove({ id: s.id, location: work.location }, t()),
      ),
    ]);
    if (work.shells.length || work.sessionIDs.length > 1)
      await client.session.interrupt({ sessionID }, t());
    if (work.unknownShell) return "unconfirmed";
    return result.interrupted || !(await observeOpenCodeWork(client, sessionID)).running
      ? "interrupted"
      : "unconfirmed";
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

export async function ensureOpenCodeSession(
  client: OpenCodeClient,
  options: {
    hasSession?: boolean | undefined;
    sessionID: string;
    title: string;
    modelID: string;
    defaultModelID?: string | undefined;
    location?: { directory: string } | undefined;
    permissions: OpenCodePermission[];
    signal?: AbortSignal | undefined;
  },
): Promise<boolean> {
  const signal = options.signal ?? AbortSignal.timeout(30_000);
  const tryUpdate = () =>
    client.session
      .update({ sessionID: options.sessionID, permissions: options.permissions }, { signal })
      .then(
        () => true,
        () => false,
      );
  if (options.hasSession && (await tryUpdate())) return false;
  signal.throwIfAborted();
  let location = options.location ?? null;
  let modelID = options.modelID || options.defaultModelID || "kabiro-coding-model";
  if (!location) {
    const [resolvedLocation, resolvedModel] = await Promise.all([
      readOpenCodeWorkspace(client, signal).then(
        (w) => w.location,
        () => null,
      ),
      client.model.list(undefined, { signal }).then(
        (r) => {
          const m = r.data.filter((i) => i.providerID === "kabiro");
          return m.some((i) => i.id === options.modelID) ? options.modelID : (m[0]?.id ?? modelID);
        },
        () => modelID,
      ),
    ]);
    signal.throwIfAborted();
    if (!resolvedLocation)
      throw new CommandError(
        "unavailable",
        "Coding Agent is starting in your Personal Workspace. Retry in a moment.",
      );
    location = resolvedLocation;
    modelID = resolvedModel;
    if (!options.hasSession && (await tryUpdate())) return false;
    signal.throwIfAborted();
  }
  await client.session.create(
    {
      id: options.sessionID,
      title: options.title,
      location,
      model: { providerID: "kabiro", id: modelID },
      permissions: options.permissions,
    },
    { signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]) },
  );
  return true;
}

export const createOpenCodeClient = (transport: AgentTransport) =>
  OpenCode.make({
    baseUrl: "http://opencode.runtime",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request && !init ? input : new Request(input, init);
      const url = new URL(req.url);
      return transport(req, `${url.pathname}${url.search}`);
    }) as typeof fetch,
  });

export const createAttemptOpenCodeClient = (hub: Pick<RuntimeHub, "request">, attemptID: string) =>
  createOpenCodeClient((req, path) => hub.request(attemptID, "agent", req, path));

export async function awaitOpenCodeModel(
  client: OpenCodeClient,
  modelID: string,
  signal: AbortSignal,
  authorized: () => boolean,
) {
  const deadline = Date.now() + 60_000;
  for (let delay = 100; Date.now() < deadline; delay = Math.min(delay * 2, 500)) {
    signal.throwIfAborted();
    if (!authorized())
      throw new CommandError(
        "conflict",
        "Implementation startup was stopped or its authority changed",
      );
    try {
      const probe = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
      const [models, workspace] = await Promise.all([
        client.model.list(undefined, { signal: probe }),
        readOpenCodeWorkspace(client, probe),
        client.server.info({ signal: probe }),
      ]);
      if (models.data.some((m) => m.providerID === "kabiro" && m.id === modelID)) {
        if (!authorized())
          throw new CommandError("conflict", "Build authority changed during startup");
        return workspace;
      }
    } catch (cause) {
      if (cause instanceof CommandError) throw cause;
      signal.throwIfAborted();
    }
    await Bun.sleep(delay);
  }
  throw new CommandError(
    "unavailable",
    "OpenCode and the configured Kabiro model did not become ready. The IDE remains available.",
  );
}

export async function connectOpenCodeBrowser(
  client: OpenCodeClient,
  endpoint: string,
  bearer: string,
) {
  await client.experimental.mcp.add(
    {
      server: "kabiro_browser",
      config: {
        type: "remote",
        url: endpoint,
        headers: { Authorization: `Bearer ${bearer}` },
        oauth: false,
        codemode: false,
        protocol: "legacy",
        timeout: { startup: 10_000, catalog: 10_000, execution: 245_000 },
      },
    },
    t(30_000),
  );
  const servers = await client.mcp.list(undefined, t());
  if (!servers.data.some((e) => e.name === "kabiro_browser" && e.status.status === "connected"))
    throw new Error("The native Kabiro browser tools did not connect before Build dispatch");
}

const isMajorOpenCodeEvent = (type: string) =>
  !type.endsWith(".delta") && type !== "session.tool.progress";

export function createOpenCodeEvents(client: (attemptID: string) => OpenCodeClient) {
  let closed = false;
  const active = new Map<
    string,
    { controller: AbortController; listeners: Set<(t: string) => void> }
  >();
  const done = new Set<Promise<void>>();
  const stopSource = (
    attemptID: string,
    src: { controller: AbortController; listeners: Set<(t: string) => void> },
  ) => {
    if (active.get(attemptID) !== src) return;
    active.delete(attemptID);
    src.listeners.clear();
    src.controller.abort();
  };
  return {
    subscribe(attemptID: string, notify: (type: string) => void) {
      if (closed) return () => {};
      let src = active.get(attemptID);
      if (!src) {
        const controller = new AbortController();
        const listeners = new Set<(type: string) => void>();
        const emit = (type: string) => {
          for (const l of listeners) if (!closed && !controller.signal.aborted) l(type);
        };
        const loop = (async () => {
          for (let failures = 0; !controller.signal.aborted; ) {
            try {
              for await (const ev of client(attemptID).event.subscribe({
                signal: controller.signal,
              })) {
                if (controller.signal.aborted) break;
                failures = 0;
                emit(ev.type);
              }
            } catch {}
            if (controller.signal.aborted) break;
            emit("kabiro.disconnected");
            await waitAbortable(controller.signal, Math.min(5_000, 250 * 2 ** failures++));
          }
        })().finally(() => done.delete(loop));
        done.add(loop);
        src = { controller, listeners };
        active.set(attemptID, src);
      }
      const owned = src;
      owned.listeners.add(notify);
      return () => {
        owned.listeners.delete(notify);
        if (!owned.listeners.size) stopSource(attemptID, owned);
      };
    },
    async shutdown() {
      closed = true;
      for (const [id, src] of active) stopSource(id, src);
      await Promise.all([...done]);
    },
  };
}

function subscribeDebouncedOpenCodeEvents(
  events: ReturnType<typeof createOpenCodeEvents>,
  attemptID: string,
  options: {
    debounceMs: number;
    ignoreDisconnect?: boolean | undefined;
    wake: ReturnType<typeof createActivityWake>;
    onNotify: () => void;
    active?: (() => boolean) | undefined;
  },
) {
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;
  const isActive = () => options.active?.() ?? true;
  const emit = () => {
    if (isActive()) options.onNotify();
  };
  const detach = events.subscribe(attemptID, (type) => {
    if (options.ignoreDisconnect && type === "kabiro.disconnected") return;
    if (isMajorOpenCodeEvent(type)) {
      clearTimeout(notifyTimer);
      notifyTimer = undefined;
      emit();
      options.wake.notify();
    } else if (!notifyTimer && isActive()) {
      notifyTimer = setTimeout(() => {
        notifyTimer = undefined;
        emit();
      }, options.debounceMs);
      notifyTimer.unref?.();
    }
  });
  return {
    notifyNow() {
      clearTimeout(notifyTimer);
      notifyTimer = undefined;
      emit();
    },
    dispose() {
      clearTimeout(notifyTimer);
      notifyTimer = undefined;
      detach();
    },
  };
}

export async function watchOpenCodeAttempt<T>(
  events: ReturnType<typeof createOpenCodeEvents>,
  attemptID: string,
  options: {
    signal: AbortSignal;
    debounceMs: number;
    ignoreDisconnect?: boolean | undefined;
    active?: (() => boolean) | undefined;
    onNotify: () => void;
  },
  run: (ctx: { wake: ReturnType<typeof createActivityWake>; notifyNow: () => void }) => Promise<T>,
): Promise<T> {
  const wake = createActivityWake(options.signal);
  const subscription = subscribeDebouncedOpenCodeEvents(events, attemptID, {
    debounceMs: options.debounceMs,
    ignoreDisconnect: options.ignoreDisconnect,
    wake,
    active: options.active,
    onNotify: options.onNotify,
  });
  try {
    return await run({ wake, notifyNow: subscription.notifyNow });
  } finally {
    subscription.dispose();
    wake.dispose();
  }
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
