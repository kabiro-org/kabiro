import { posix } from "node:path";
import { ClientError, OpenCode } from "@opencode/client";
import { z } from "zod";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { waitAbortable } from "../../shared/event-stream";
import { runBounded } from "../../shared/run-bounded";
import { createLiveTTLCache } from "../../shared/singleflight";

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
const sessionMissing = (cause: unknown, sessionID: string) =>
  typeof cause === "object" &&
  cause !== null &&
  "_tag" in cause &&
  cause._tag === "SessionNotFoundError" &&
  "sessionID" in cause &&
  cause.sessionID === sessionID;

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

const isOpenCodeObservationTransportError = (error: unknown) => {
  if (error instanceof ClientError) {
    if (error.reason === "Transport") return true;
    const cause = error.cause;
    return (
      error.reason === "UnexpectedStatus" &&
      typeof cause === "object" &&
      cause !== null &&
      "status" in cause &&
      [408, 429, 502, 503, 504].includes(Number(cause.status))
    );
  }
  return (
    error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")
  );
};

export function classifyOpenCodeInput(
  messages: readonly {
    id: string;
    type: string;
    error?: unknown;
    outcome?: string;
  }[],
  inputID: string | null,
  running: boolean,
) {
  if (!inputID || running) return { state: "pending" as const };
  const index = messages.findIndex(
    (m) => (m.type === "user" || m.type === "compaction") && m.id === inputID,
  );
  if (index < 0) return { state: "pending" as const };
  // Native idle messages delimit executions; assistant finishes do not.
  const terminal = messages.slice(0, index).findLast((m) => m.type === "idle");
  if (terminal?.outcome === "succeeded") return { state: "succeeded" as const };
  if (terminal?.outcome === "interrupted") return { state: "stopped" as const };
  if (terminal?.outcome === "failed")
    return { state: "failed" as const, error: terminal.error ?? "OpenCode execution failed" };
  return { state: "pending" as const };
}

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

async function observeOpenCodeWork(client: OpenCodeClient, root: string) {
  const [session, jobs, inbox, active] = await Promise.all([
    client.session.get({ sessionID: root }, t()),
    client.experimental.job.list({ sessionID: root, status: "running" }, t()),
    client.session.inbox.list({ sessionID: root }, t()),
    client.session.active(t()),
  ]);
  const agentRunning = Object.hasOwn(active, root);
  return {
    session,
    jobs,
    inbox,
    running: agentRunning || jobs.length > 0 || inbox.length > 0,
    activeSessionIDs: agentRunning ? [root] : [],
  };
}

async function interruptOpenCodeSession(client: OpenCodeClient, sessionID: string) {
  try {
    await client.session.interrupt({ sessionID }, t());
    const inbox = await client.session.inbox.list({ sessionID }, t());
    await runBounded(inbox, 4, (i) =>
      client.session.inbox.cancel({ sessionID, inboxID: i.id }, t()),
    );
    const jobs = await client.experimental.job.list({ sessionID, status: "running" }, t());
    await runBounded(jobs, 4, (job) => client.experimental.job.cancel({ id: job.id }, t()));
    return !(await observeOpenCodeWork(client, sessionID)).running ? "interrupted" : "unconfirmed";
  } catch (cause) {
    if (sessionMissing(cause, sessionID)) return "absent";
    throw cause;
  }
}

export async function admitOpenCodeInput(work: () => Promise<{ id: string }>) {
  try {
    const admitted = await work();
    if (!admitted?.id) throw new Error("OpenCode returned an invalid durable admission");
  } catch (cause) {
    if (!isOpenCodeObservationTransportError(cause)) throw cause;
    // An ambiguous acknowledgement requires native observation, never a repeated prompt.
  }
}

async function ensureOpenCodeSession(
  client: OpenCodeClient,
  options: {
    hasSession?: boolean | undefined;
    sessionID: string;
    title: string;
    modelID: string;
    variant?: string | undefined;
    defaultModelID?: string | undefined;
    location?: { directory: string } | undefined;
    permissions: OpenCodePermission[];
    signal?: AbortSignal | undefined;
  },
): Promise<boolean> {
  const signal = options.signal ?? AbortSignal.timeout(30_000);
  const tryUpdate = async () => {
    try {
      await client.session.get({ sessionID: options.sessionID }, { signal });
    } catch (cause) {
      if (sessionMissing(cause, options.sessionID)) return false;
      throw cause;
    }
    await client.session.update(
      { sessionID: options.sessionID, title: options.title, permissions: options.permissions },
      { signal },
    );
    await client.session.switchModel(
      {
        sessionID: options.sessionID,
        model: {
          providerID: "kabiro",
          id: options.modelID,
          ...(options.variant && { variant: options.variant }),
        },
      },
      { signal },
    );
    await client.session.switchAgent({ sessionID: options.sessionID, agent: "build" }, { signal });
    return true;
  };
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
    if (await tryUpdate()) return false;
    signal.throwIfAborted();
  }
  await client.session.create(
    {
      id: options.sessionID,
      title: options.title,
      agent: "build",
      location,
      model: {
        providerID: "kabiro",
        id: modelID,
        ...(options.variant && { variant: options.variant }),
      },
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

type OpenCodeEvent = { type: string; data?: Record<string, unknown> };
async function waitForNativeChange(
  client: OpenCodeClient,
  ids: string[],
  changed: Promise<void>,
  signal: AbortSignal,
) {
  const waiting = new AbortController();
  try {
    const running = ids.length
      ? runBounded(ids, 4, (sessionID) =>
          client.experimental.session.wait(
            { sessionID },
            { signal: AbortSignal.any([signal, waiting.signal]) },
          ),
        )
      : changed;
    await Promise.race([changed, running]);
  } finally {
    waiting.abort();
  }
}
type NativeSnapshot = {
  page: Awaited<ReturnType<OpenCodeClient["message"]["list"]>>;
  work: Awaited<ReturnType<typeof observeOpenCodeWork>>;
  forms: Awaited<ReturnType<OpenCodeClient["session"]["form"]["list"]>>;
};
type NativeInputOutcome = Exclude<
  ReturnType<typeof classifyOpenCodeInput>,
  { state: "pending" }
> & {
  input?: NativeSnapshot["page"]["data"][number] | undefined;
};
function sessionViewState(
  snapshot: NativeSnapshot,
  outcome: ReturnType<typeof classifyOpenCodeInput>,
  inputID: string | null,
) {
  if (snapshot.work.running || snapshot.forms.length) return "working" as const;
  if (outcome.state === "failed") return "failed" as const;
  if (outcome.state === "succeeded" || outcome.state === "stopped" || !inputID)
    return "idle" as const;
  return "unavailable" as const;
}
async function inputOutcome(
  client: OpenCodeClient,
  snapshot: NativeSnapshot,
  inputID: string,
  signal: AbortSignal,
) {
  const page = snapshot.page.data.some((m) => m.id === inputID)
    ? snapshot.page
    : await readOpenCodeInputMessages(
        client,
        snapshot.work.session.id,
        inputID,
        AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      );
  const { work, forms } = snapshot;
  const outcome = classifyOpenCodeInput(page.data, inputID, work.running || forms.length > 0);
  if (outcome.state === "pending") return;
  return { ...outcome, input: page.data.find((m) => m.id === inputID) };
}

export function createOpenCodeSessions(client: (attemptID: string) => OpenCodeClient) {
  let closed = false;
  const lifecycle = new AbortController();
  const messages = createLiveTTLCache<Awaited<ReturnType<OpenCodeClient["message"]["list"]>>>();
  const active = new Map<
    string,
    { controller: AbortController; listeners: Set<(event: OpenCodeEvent) => void> }
  >();
  const done = new Set<Promise<void>>();
  const followers = new Map<string, { inputID: string; controller: AbortController }>();
  const cancelFollower = (attemptID: string, sessionID: string) => {
    const key = `${attemptID}:${sessionID}`;
    for (const [inputKey, entry] of followers)
      if (inputKey.startsWith(`${key}:`)) {
        entry.controller.abort();
        followers.delete(inputKey);
      }
  };
  const stopSource = (
    attemptID: string,
    src: { controller: AbortController; listeners: Set<(event: OpenCodeEvent) => void> },
  ) => {
    if (active.get(attemptID) !== src) return;
    active.delete(attemptID);
    src.listeners.clear();
    src.controller.abort();
  };
  const invalidate = (attemptID?: string, sessionID?: string) =>
    messages.deletePrefix(attemptID ? `${attemptID}:${sessionID ?? ""}` : undefined);
  const readMessages = (attemptID: string, sessionID: string) =>
    messages.get(`${attemptID}:${sessionID}`, 600, () =>
      client(attemptID).message.list({ sessionID, limit: 100, order: "desc" }, t()),
    );
  const read = async (attemptID: string, sessionID: string, admittedInputID?: string) => {
    const native = client(attemptID);
    const [page, work, forms] = await Promise.all([
      readMessages(attemptID, sessionID),
      observeOpenCodeWork(native, sessionID),
      native.session.form.list({ sessionID }, t()),
    ]);
    const inputID =
      admittedInputID ??
      page.data.find((m) => m.type === "user" || m.type === "compaction")?.id ??
      null;
    const outcome = classifyOpenCodeInput(page.data, inputID, work.running || forms.length > 0);
    return {
      page,
      work,
      forms,
      outcome,
      state: sessionViewState({ page, work, forms }, outcome, inputID),
    };
  };
  const api = {
    invalidate,
    recoverOnReady(
      hub: Partial<Pick<RuntimeHub, "onConnectivityChange">>,
      recover: (attemptID: string) => Promise<void>,
      onError: (cause: unknown) => void,
    ) {
      return (
        hub.onConnectivityChange?.((id, event) => {
          if (event !== "ready" || closed) return;
          const work = recover(id)
            .catch(onError)
            .finally(() => done.delete(work));
          done.add(work);
        }) ?? (() => {})
      );
    },
    ensure: (attemptID: string, options: Parameters<typeof ensureOpenCodeSession>[1]) =>
      ensureOpenCodeSession(client(attemptID), options),
    get: (attemptID: string, sessionID: string) =>
      client(attemptID).session.get({ sessionID }, t()),
    async list(attemptID: string) {
      const native = client(attemptID);
      const data: Awaited<ReturnType<OpenCodeClient["session"]["list"]>>["data"] = [];
      const cursors = new Set<string>();
      for (let cursor: string | undefined; ; ) {
        const page = await native.session.list({ limit: 100, ...(cursor ? { cursor } : {}) }, t());
        data.push(...page.data);
        cursor = page.cursor?.next ?? undefined;
        if (!cursor) return data;
        if (cursors.has(cursor)) throw new Error("OpenCode repeated a session cursor");
        cursors.add(cursor);
      }
    },
    async rename(attemptID: string, sessionID: string, title: string) {
      try {
        await client(attemptID).session.update({ sessionID, title }, t());
      } catch (cause) {
        if (!sessionMissing(cause, sessionID)) throw cause;
      }
      invalidate(attemptID, sessionID);
    },
    async remove(attemptID: string, sessionID: string) {
      const result = await api.interrupt(attemptID, sessionID);
      if (result === "absent") return;
      if (result === "unconfirmed")
        throw new CommandError("unavailable", "Stop this session before deleting it.");
      await client(attemptID).session.remove({ sessionID }, t());
    },
    async revert(attemptID: string, sessionID: string, messageID?: string) {
      const native = client(attemptID);
      const target =
        messageID ??
        (await readMessages(attemptID, sessionID)).data.find((m) => m.type === "user")?.id;
      if (!target)
        throw new CommandError("conflict", "No previous turn checkpoint is available to undo.");
      await native.session.revert.stage({ sessionID, messageID: target }, t(10_000));
      await native.session.revert.commit({ sessionID }, t(10_000));
      invalidate(attemptID, sessionID);
    },
    async unrevert(attemptID: string, sessionID: string) {
      await client(attemptID).session.revert.clear({ sessionID }, t());
      invalidate(attemptID, sessionID);
    },
    prompt: (
      attemptID: string,
      input: Parameters<OpenCodeClient["session"]["prompt"]>[0],
      signal = AbortSignal.timeout(10_000),
    ) => admitOpenCodeInput(() => client(attemptID).session.prompt(input, { signal })),
    async compact(
      attemptID: string,
      sessionID: string,
      id: string,
      modelID: string,
      signal = AbortSignal.timeout(20_000),
    ) {
      const current = await client(attemptID).session.get({ sessionID }, { signal });
      await client(attemptID).session.switchModel(
        { sessionID, model: { ...current.model, providerID: "kabiro", id: modelID } },
        { signal },
      );
      await admitOpenCodeInput(() =>
        client(attemptID).session.compact({ sessionID, id }, { signal }),
      );
    },
    async dispatch(
      attemptID: string,
      sessionID: string,
      inputID: string,
      options: {
        signal: AbortSignal;
        dispatch?: (signal: AbortSignal) => Promise<unknown>;
        onNotify: () => void;
        onSettled: (outcome: NativeInputOutcome) => Promise<void>;
        release: (rejected?: boolean) => Promise<unknown>;
        onError: (cause: unknown) => void;
      },
    ) {
      const work = (async () => {
        try {
          const signal = AbortSignal.any([options.signal, lifecycle.signal]);
          signal.throwIfAborted();
          await options.dispatch?.(signal);
        } catch (cause) {
          if (options.dispatch) await options.release(true);
          throw cause;
        }
        api.followInput(attemptID, sessionID, inputID, options);
      })();
      const task = work.catch(() => {}).finally(() => done.delete(task));
      done.add(task);
      await work;
    },
    async execute(
      attemptID: string,
      sessionID: string,
      inputID: string,
      options: {
        signal: AbortSignal;
        dispatch?: () => Promise<unknown>;
        onNotify: () => void;
        onSettled: (outcome: NativeInputOutcome) => Promise<void>;
        release?: () => Promise<unknown>;
        onError?: (cause: unknown) => Promise<unknown>;
        onObservationError?: (cause: unknown) => void;
      },
    ) {
      let releasable = false;
      try {
        try {
          await options.dispatch?.();
        } catch (cause) {
          releasable = true;
          throw cause;
        }
        let outcome: NativeInputOutcome;
        try {
          outcome = await api.waitForInput(attemptID, sessionID, inputID, options);
        } catch (cause) {
          if (!options.onObservationError) throw cause;
          options.onObservationError(cause);
          return;
        }
        releasable = true;
        if (!options.signal.aborted) await options.onSettled(outcome);
      } catch (cause) {
        if (releasable && !options.signal.aborted) await options.onError?.(cause);
        throw cause;
      } finally {
        // Shutdown retains durable authority so recovery observes, never re-prompts.
        if (releasable && !options.signal.aborted) await options.release?.();
      }
    },
    messages: readMessages,
    read,
    active: (attemptID: string) => client(attemptID).session.active(t()),
    async root(
      attemptID: string,
      sessionID: string,
      roots: readonly string[],
    ): Promise<string | null> {
      if (!roots.length) return null;
      const seen = new Set<string>();
      for (let id: string | undefined = sessionID; id && !seen.has(id); ) {
        if (roots.includes(id)) return id;
        seen.add(id);
        id = (await client(attemptID).session.get({ sessionID: id }, t())).parentID;
      }
      return null;
    },
    async interrupt(attemptID: string, sessionID: string) {
      invalidate(attemptID, sessionID);
      const result = await interruptOpenCodeSession(client(attemptID), sessionID);
      if (result !== "unconfirmed") cancelFollower(attemptID, sessionID);
      return result;
    },
    followInput(
      attemptID: string,
      sessionID: string,
      inputID: string,
      options: {
        signal: AbortSignal;
        onNotify: () => void;
        onSettled: (outcome: NativeInputOutcome) => Promise<void>;
        onError: (cause: unknown) => void;
        release?: () => Promise<unknown>;
      },
    ) {
      if (closed || options.signal.aborted) return;
      const key = `${attemptID}:${sessionID}:${inputID}`;
      if (followers.has(key)) return;
      const controller = new AbortController();
      followers.set(key, { inputID, controller });
      const task = api
        .execute(attemptID, sessionID, inputID, {
          signal: AbortSignal.any([options.signal, controller.signal]),
          onNotify: options.onNotify,
          onSettled: options.onSettled,
          onObservationError: options.onError,
          ...(options.release && { release: options.release }),
        })
        .catch(options.onError)
        .finally(() => {
          if (followers.get(key)?.controller === controller) followers.delete(key);
          done.delete(task);
        });
      done.add(task);
    },
    subscribe(attemptID: string, notify: (event: OpenCodeEvent) => void) {
      if (closed) return () => {};
      let src = active.get(attemptID);
      if (!src) {
        const controller = new AbortController();
        const listeners = new Set<(event: OpenCodeEvent) => void>();
        const emit = (event: OpenCodeEvent) => {
          invalidate(
            attemptID,
            typeof event.data?.["sessionID"] === "string" ? event.data["sessionID"] : undefined,
          );
          for (const l of listeners) if (!closed && !controller.signal.aborted) l(event);
        };
        const loop = (async () => {
          for (let failures = 0; !controller.signal.aborted; ) {
            try {
              for await (const ev of client(attemptID).event.subscribe({
                signal: controller.signal,
              })) {
                if (controller.signal.aborted) break;
                failures = 0;
                emit(ev);
              }
            } catch {}
            if (controller.signal.aborted) break;
            emit({ type: "kabiro.disconnected" });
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
      lifecycle.abort();
      messages.clear();
      for (const follower of followers.values()) follower.controller.abort();
      followers.clear();
      for (const [id, src] of active) stopSource(id, src);
      await Promise.all([...done]);
    },
    async waitForInput(
      attemptID: string,
      sessionID: string,
      inputID: string,
      options: { signal: AbortSignal; onNotify: () => void },
    ): Promise<NativeInputOutcome> {
      const { signal } = options;
      let changed = Promise.withResolvers<void>();
      const wake = () => changed.resolve();
      signal.addEventListener("abort", wake, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const detach = api.subscribe(attemptID, (event) => {
        if (
          event.data?.["sessionID"] &&
          event.data["sessionID"] !== sessionID &&
          !event.type.startsWith("session.execution.") &&
          !event.type.startsWith("shell.")
        )
          return;
        if (isMajorOpenCodeEvent(event.type)) {
          wake();
          options.onNotify();
        } else if (!timer)
          timer = setTimeout(() => {
            timer = undefined;
            if (!signal.aborted) options.onNotify();
          }, 600);
      });
      const native = client(attemptID);
      const observe = async () => {
        const snapshot = await read(attemptID, sessionID, inputID);
        return { snapshot, outcome: await inputOutcome(native, snapshot, inputID, signal) };
      };
      try {
        for (let failures = 0; !closed && !signal.aborted; ) {
          const observed = changed;
          try {
            const latest = await observe();
            if (signal.aborted || closed) break;
            if (latest.outcome) return latest.outcome;
            await waitForNativeChange(
              native,
              latest.snapshot.work.activeSessionIDs,
              observed.promise,
              signal,
            );
            failures = 0;
          } catch (cause) {
            if (signal.aborted || closed) break;
            if (!isOpenCodeObservationTransportError(cause)) throw cause;
            await waitAbortable(signal, Math.min(5_000, 250 * 2 ** Math.min(failures++, 5)));
          }
          invalidate(attemptID, sessionID);
          changed = Promise.withResolvers<void>();
        }
        return { state: "stopped" };
      } finally {
        clearTimeout(timer);
        detach();
        signal.removeEventListener("abort", wake);
      }
    },
  };
  return api;
}
