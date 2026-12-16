import { eq } from "drizzle-orm";
import type postgres from "postgres";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import {
  INVALIDATION_CHANNEL,
  READ_INVALIDATION_SCOPES,
  type ReadInvalidationScope,
  SYSTEM_PROJECT_ID,
} from "#db/invalidation";
import { authUser, projectMembership } from "#db/schema";
import { json } from "./http";

const KEEPALIVE_MS = 25_000;
const DEFAULT_COALESCE_MS = 15;
const MAX_SSE_CONNECTIONS_PER_USER = 16;
const MAX_SSE_CONNECTIONS_TOTAL = 1024;
export const SYSTEM_SCOPE_PROJECT_ID = SYSTEM_PROJECT_ID;

const payloadSchema = z.union([
  z.object({ kind: z.literal("auth"), userId: z.uuid() }),
  z.object({ kind: z.literal("setting"), key: z.string().min(1) }),
  z.object({
    projectId: z.uuid(),
    scope: z.enum(READ_INVALIDATION_SCOPES),
    resourceId: z.uuid(),
    audience: z.string().min(1),
  }),
]);
type RawInvalidationPayload = z.infer<typeof payloadSchema>;
type ReadNotification = Extract<RawInvalidationPayload, { projectId: string }>;

export type ReadInvalidationEvent = {
  readonly projectId: string;
  readonly scope: ReadInvalidationScope;
  readonly resourceId: string;
};

export type UserAuthority = {
  readonly active: boolean;
  readonly systemManager: boolean;
  readonly projects: ReadonlyMap<string, "developer" | "product-contributor">;
};

type ListenClient = {
  readonly listen: (
    channel: string,
    onNotify: (payload: string) => void,
    onListen?: () => void,
  ) => Promise<Pick<postgres.ListenMeta, "unlisten">>;
};

export type ReadInvalidationHubDatabase =
  | ReturnType<typeof createDatabase>
  | { readonly client: ListenClient; readonly db?: ReturnType<typeof createDatabase>["db"] };

export type ReadInvalidationHubOptions = {
  readonly coalesceMs?: number;
  readonly loadAuthority?: (userID: string) => Promise<UserAuthority>;
};

type QueuedInvalidation = { readonly seq: number; readonly payload: ReadInvalidationEvent };
type RawSubscriber = {
  send(event: "invalidate" | "resync", data: unknown, eventId: number): void;
  close(): void;
};
type ManagedSubscriber = {
  enqueueInvalidate(payload: ReadInvalidationEvent, seq: number): void;
  sendResync(seq: number, reason: "connect" | "listen"): void;
  flush(): void;
  discardPending(): void;
  close(): void;
};

function parseNotification(raw: string): RawInvalidationPayload | null {
  try {
    const parsed = payloadSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function isAuthorized(userID: string, authority: UserAuthority, event: ReadNotification): boolean {
  if (event.projectId === SYSTEM_SCOPE_PROJECT_ID) {
    return authority.active && (event.audience === "shared" || event.audience === userID);
  }
  if (event.scope === "projects" && event.audience === userID) return authority.active;
  const role = authority.projects.get(event.projectId);
  if (!authority.systemManager && role === undefined) return false;
  if (!authority.active) return false;
  if (event.audience === "shared") return true;
  if (event.audience === "developer") return authority.systemManager || role === "developer";
  return event.audience === userID;
}

async function loadUserAuthority(
  db: ReturnType<typeof createDatabase>["db"],
  userID: string,
): Promise<UserAuthority> {
  const [[access], memberships] = await Promise.all([
    db
      .select({
        disabledAt: authUser.disabledAt,
        directoryDisabledAt: authUser.directoryDisabledAt,
        administratorSince: authUser.administratorSince,
      })
      .from(authUser)
      .where(eq(authUser.id, userID)),
    db
      .select({ projectId: projectMembership.projectId, role: projectMembership.role })
      .from(projectMembership)
      .where(eq(projectMembership.userId, userID)),
  ]);
  const active = Boolean(access && !access.disabledAt && !access.directoryDisabledAt);
  return {
    active,
    systemManager: active && Boolean(access?.administratorSince),
    projects: new Map(memberships.map((row) => [row.projectId, row.role])),
  };
}

/** PostgreSQL LISTEN/NOTIFY fan-out hub for project-scoped read invalidation. */
export function createReadInvalidationHub(
  database: ReadInvalidationHubDatabase,
  options: ReadInvalidationHubOptions = {},
) {
  const coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_COALESCE_MS);
  const subscribers = new Map<string, Set<ManagedSubscriber>>();
  const authorityCache = new Map<string, UserAuthority>();
  const projectUsers = new Map<string, Set<string>>();
  const systemManagers = new Set<string>();
  const refreshingUsers = new Map<string, Promise<UserAuthority | undefined>>();
  const authorityRefreshGen = new Map<string, number>();
  const settingListeners = new Map<string, Set<() => void>>();
  const listenListeners = new Set<() => void>();
  let listenMeta: Pick<postgres.ListenMeta, "unlisten"> | undefined;
  let starting: Promise<void> | undefined;
  let listening = false;
  let eventSeq = 0;
  let totalSubscribers = 0;
  let authNotificationEpoch = 0;
  let closed = false;

  function needsReconnectResync(lastEventId: string | null): boolean {
    const trimmed = lastEventId?.trim();
    if (!trimmed) return false;
    const parsed = Number(trimmed);
    return !Number.isSafeInteger(parsed) || parsed <= 0 || parsed !== eventSeq;
  }

  function resolveAuthority(userID: string): Promise<UserAuthority> {
    if (options.loadAuthority) return options.loadAuthority(userID);
    if (!database.db) {
      return Promise.reject(
        new Error("Read invalidation hub requires database.db or loadAuthority"),
      );
    }
    return loadUserAuthority(database.db, userID);
  }

  function unindexUserAuthority(userID: string, prev: UserAuthority) {
    systemManagers.delete(userID);
    for (const projectId of prev.projects.keys()) {
      const members = projectUsers.get(projectId);
      if (!members) continue;
      members.delete(userID);
      if (members.size === 0) projectUsers.delete(projectId);
    }
  }

  function setUserAuthority(userID: string, authority: UserAuthority) {
    const prev = authorityCache.get(userID);
    if (prev) unindexUserAuthority(userID, prev);
    authorityCache.set(userID, authority);
    if (!authority.active) return;
    if (authority.systemManager) systemManagers.add(userID);
    for (const projectId of authority.projects.keys()) {
      const members = projectUsers.get(projectId) ?? new Set<string>();
      members.add(userID);
      projectUsers.set(projectId, members);
    }
  }

  function removeUserAuthority(userID: string) {
    const prev = authorityCache.get(userID);
    if (prev) {
      unindexUserAuthority(userID, prev);
      authorityCache.delete(userID);
    }
    refreshingUsers.delete(userID);
    authorityRefreshGen.delete(userID);
  }

  function closeUserSubscribers(userID: string) {
    const currentSet = subscribers.get(userID);
    if (!currentSet) return;
    for (const subscriber of [...currentSet]) subscriber.close();
  }

  function notifyListenListeners() {
    for (const listener of [...listenListeners]) {
      try {
        listener();
      } catch {
        // Listener failure must not disrupt LISTEN lifecycle handling.
      }
    }
  }

  function createManagedSubscriber(raw: RawSubscriber): ManagedSubscriber {
    const pending = new Map<string, QueuedInvalidation>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastSentSeq = 0;
    let subscriberClosed = false;

    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const clearPending = () => {
      clearTimer();
      pending.clear();
    };
    const flush = () => {
      clearTimer();
      if (subscriberClosed || pending.size === 0) return;
      const batch = [...pending.values()];
      pending.clear();
      for (const item of batch) {
        if (subscriberClosed) return;
        lastSentSeq = Math.max(item.seq, lastSentSeq);
        raw.send("invalidate", item.payload, lastSentSeq);
      }
    };

    return {
      enqueueInvalidate(payload, seq) {
        if (subscriberClosed) return;
        if (coalesceMs <= 0) {
          lastSentSeq = Math.max(seq, lastSentSeq);
          raw.send("invalidate", payload, lastSentSeq);
          return;
        }
        const key =
          payload.scope === "inbox"
            ? "inbox"
            : `${payload.scope}:${payload.projectId}:${payload.resourceId}`;
        pending.delete(key);
        pending.set(key, { payload, seq });
        timer ??= setTimeout(flush, coalesceMs);
      },
      sendResync(seq, reason) {
        if (subscriberClosed) return;
        clearPending();
        lastSentSeq = Math.max(seq, lastSentSeq);
        raw.send("resync", { reason }, lastSentSeq);
      },
      flush,
      discardPending: clearPending,
      close() {
        if (subscriberClosed) return;
        subscriberClosed = true;
        clearPending();
        raw.close();
      },
    };
  }

  function addSubscriber(userID: string, raw: RawSubscriber, authority: UserAuthority) {
    const managed = createManagedSubscriber(raw);
    const set = subscribers.get(userID) ?? new Set<ManagedSubscriber>();
    set.add(managed);
    totalSubscribers += 1;
    subscribers.set(userID, set);
    if (!refreshingUsers.has(userID)) setUserAuthority(userID, authority);
    return () => {
      managed.discardPending();
      const current = subscribers.get(userID);
      if (!current) return;
      if (current.delete(managed)) totalSubscribers = Math.max(0, totalSubscribers - 1);
      if (current.size === 0) {
        subscribers.delete(userID);
        removeUserAuthority(userID);
      }
    };
  }

  function refreshUserAuthority(userID: string): Promise<UserAuthority | undefined> {
    if (closed || !subscribers.get(userID)?.size) return Promise.resolve(undefined);
    const gen = (authorityRefreshGen.get(userID) ?? 0) + 1;
    authorityRefreshGen.set(userID, gen);
    const promise = (async () => {
      try {
        const authority = await resolveAuthority(userID);
        if (closed || !subscribers.get(userID)?.size) return undefined;
        if (authorityRefreshGen.get(userID) !== gen) return authorityCache.get(userID);
        if (!authority.active) {
          closeUserSubscribers(userID);
          return authority;
        }
        setUserAuthority(userID, authority);
        return authority;
      } catch {
        // Transient DB error; next auth notification or reconnect retries.
        return authorityCache.get(userID);
      } finally {
        if (authorityRefreshGen.get(userID) === gen) refreshingUsers.delete(userID);
      }
    })();
    refreshingUsers.set(userID, promise);
    return promise;
  }

  function enqueueForUser(
    userID: string,
    authority: UserAuthority,
    event: ReadNotification,
    seq: number,
  ) {
    if (closed) return;
    const activeSet = subscribers.get(userID);
    if (!activeSet?.size || !isAuthorized(userID, authority, event)) return;
    const payload: ReadInvalidationEvent = {
      projectId: event.projectId,
      scope: event.scope,
      resourceId: event.resourceId,
    };
    for (const subscriber of [...activeSet]) subscriber.enqueueInvalidate(payload, seq);
  }

  function deliverToUser(userID: string, event: ReadNotification, seq: number) {
    if (closed || !subscribers.get(userID)?.size) return;
    const pending = refreshingUsers.get(userID);
    if (pending) {
      void pending.then((authority) => {
        if (authority) enqueueForUser(userID, authority, event, seq);
      });
      return;
    }
    const cached = authorityCache.get(userID);
    if (cached) {
      enqueueForUser(userID, cached, event, seq);
      return;
    }
    void refreshUserAuthority(userID).then((authority) => {
      if (authority) enqueueForUser(userID, authority, event, seq);
    });
  }

  function notifySettingListeners(key: string) {
    const listeners = settingListeners.get(key);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Setting listener failure must not disrupt notification dispatch.
      }
    }
  }

  function deliverProjectEvent(event: ReadNotification, seq: number) {
    const members = projectUsers.get(event.projectId);
    const targets = new Set<string>([
      ...(members ?? []),
      ...systemManagers,
      ...refreshingUsers.keys(),
    ]);
    for (const userID of targets) deliverToUser(userID, event, seq);
  }

  function handleControlNotification(
    parsed: Extract<RawInvalidationPayload, { kind: "auth" | "setting" }>,
  ) {
    if (parsed.kind === "auth") {
      authNotificationEpoch += 1;
      if (subscribers.has(parsed.userId)) void refreshUserAuthority(parsed.userId);
      return;
    }
    notifySettingListeners(parsed.key);
  }

  function handleNotification(raw: string) {
    if (closed) return;
    const parsed = parseNotification(raw);
    if (!parsed) return;
    if ("kind" in parsed) {
      handleControlNotification(parsed);
      return;
    }
    const seq = ++eventSeq;
    const isUserTargeted = parsed.audience !== "shared" && parsed.audience !== "developer";
    if (isUserTargeted) {
      if (subscribers.has(parsed.audience)) deliverToUser(parsed.audience, parsed, seq);
      return;
    }
    if (parsed.projectId === SYSTEM_SCOPE_PROJECT_ID) {
      for (const userID of [...subscribers.keys()]) deliverToUser(userID, parsed, seq);
      return;
    }
    deliverProjectEvent(parsed, seq);
  }

  function handleListenReconnect() {
    if (closed) return;
    notifyListenListeners();
    for (const userID of [...subscribers.keys()]) void refreshUserAuthority(userID);
    const seq = ++eventSeq;
    for (const set of subscribers.values()) {
      for (const subscriber of set) subscriber.sendResync(seq, "listen");
    }
  }

  function ensureStarted(): Promise<void> {
    if (closed) return Promise.resolve();
    if (starting) return starting;
    let connectedOnce = false;
    starting = (async () => {
      listenMeta = await database.client.listen(INVALIDATION_CHANNEL, handleNotification, () => {
        if (closed) return;
        listening = true;
        if (connectedOnce) handleListenReconnect();
        else notifyListenListeners();
        connectedOnce = true;
      });
      if (closed) {
        listening = false;
        const meta = listenMeta;
        listenMeta = undefined;
        await meta.unlisten().catch(() => {});
        return;
      }
      if (!listening) {
        listening = true;
        notifyListenListeners();
      }
    })().catch((cause) => {
      listening = false;
      starting = undefined;
      listenMeta = undefined;
      throw cause;
    });
    return starting;
  }

  async function handleRoute(request: Request, userID: string): Promise<Response | undefined> {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/api/events/invalidation") {
      return undefined;
    }
    if (closed) return json({ error: "Service is shutting down" }, 503);
    if (
      totalSubscribers >= MAX_SSE_CONNECTIONS_TOTAL ||
      (subscribers.get(userID)?.size ?? 0) >= MAX_SSE_CONNECTIONS_PER_USER
    ) {
      return json({ error: "Too many active event streams" }, 429);
    }
    await ensureStarted();
    const epochBefore = authNotificationEpoch;
    let authority = await resolveAuthority(userID);
    if (authNotificationEpoch !== epochBefore) {
      authority = await resolveAuthority(userID);
    }
    const epochAfter = authNotificationEpoch;
    if (closed) return json({ error: "Service is shutting down" }, 503);
    if (!authority.active) return json({ error: "Account access is disabled" }, 403);
    if (
      totalSubscribers >= MAX_SSE_CONNECTIONS_TOTAL ||
      (subscribers.get(userID)?.size ?? 0) >= MAX_SSE_CONNECTIONS_PER_USER
    ) {
      return json({ error: "Too many active event streams" }, 429);
    }

    const lastEventId = request.headers.get("last-event-id");
    const encoder = new TextEncoder();
    let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          let ended = false;
          let removeSubscriber = () => {};
          const finish = () => {
            if (ended) return;
            ended = true;
            clearInterval(keepalive);
            request.signal.removeEventListener("abort", finish);
            removeSubscriber();
            try {
              controller.close();
            } catch {
              // Stream already closed by client abort.
            }
          };
          const enqueue = (chunk: string) => {
            if (ended) return;
            if ((controller.desiredSize ?? 1) <= 0) {
              finish();
              return;
            }
            try {
              controller.enqueue(encoder.encode(chunk));
            } catch {
              finish();
            }
          };
          const keepalive = setInterval(() => enqueue(": keepalive\n\n"), KEEPALIVE_MS);
          keepalive.unref?.();
          cleanup = finish;
          if (request.signal.aborted) {
            finish();
            return;
          }
          const resync = needsReconnectResync(lastEventId);
          removeSubscriber = addSubscriber(
            userID,
            {
              send: (event, data, eventId) =>
                enqueue(`id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              close: finish,
            },
            authority,
          );
          if (authNotificationEpoch !== epochAfter) void refreshUserAuthority(userID);
          request.signal.addEventListener("abort", finish, { once: true });
          enqueue("event: ready\ndata: {}\n\n");
          if (resync) {
            if (eventSeq === 0) eventSeq = 1;
            enqueue(`id: ${eventSeq}\nevent: resync\ndata: {"reason":"connect"}\n\n`);
          }
        },
        cancel() {
          cleanup?.();
        },
      },
      { highWaterMark: 64 },
    );

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  function onSettingChange(key: string, listener: () => void): () => void {
    let set = settingListeners.get(key);
    if (!set) {
      set = new Set<() => void>();
      settingListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = settingListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) settingListeners.delete(key);
    };
  }

  function onListenReconnect(listener: () => void): () => void {
    listenListeners.add(listener);
    return () => {
      listenListeners.delete(listener);
    };
  }

  async function close() {
    closed = true;
    listening = false;
    if (hubsByDatabase.get(database) === hub) hubsByDatabase.delete(database);
    for (const set of [...subscribers.values()]) {
      for (const subscriber of [...set]) {
        subscriber.flush();
        subscriber.close();
      }
    }
    subscribers.clear();
    authorityCache.clear();
    projectUsers.clear();
    systemManagers.clear();
    refreshingUsers.clear();
    authorityRefreshGen.clear();
    settingListeners.clear();
    listenListeners.clear();
    const meta = listenMeta;
    listenMeta = undefined;
    starting = undefined;
    if (meta) {
      await meta.unlisten().catch(() => {
        /* Listener connection may already be closed during shutdown. */
      });
    }
  }

  const hub = {
    start: ensureStarted,
    handleRoute,
    close,
    isListening: () => listening && !closed,
    onSettingChange,
    onListenReconnect,
  };
  hubsByDatabase.set(database, hub);
  return hub;
}

export type ReadInvalidationHub = ReturnType<typeof createReadInvalidationHub>;

const hubsByDatabase = new WeakMap<object, ReadInvalidationHub>();

export function getReadInvalidationHub(database: object): ReadInvalidationHub | undefined {
  return hubsByDatabase.get(database);
}
