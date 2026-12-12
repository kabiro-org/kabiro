import { eq } from "drizzle-orm";
import type postgres from "postgres";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { accountAccess, projectMembership } from "#db/schema";
import { json } from "../../platform/server/http";

const CHANNEL = "kabiro_read_invalidation";
const KEEPALIVE_MS = 25_000;
const DEFAULT_COALESCE_MS = 15;
const EVENT_BUFFER_SIZE = 256;
export const SYSTEM_SCOPE_PROJECT_ID = "00000000-0000-0000-0000-000000000000";

const readInvalidationScope = z.enum([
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
]);

type ReadInvalidationScope = z.infer<typeof readInvalidationScope>;

export type ReadInvalidationEvent = {
  readonly projectId: string;
  readonly scope: ReadInvalidationScope;
  readonly resourceId: string;
};

type RawInvalidationPayload =
  | { readonly kind: "auth"; readonly userId: string }
  | {
      readonly projectId: string;
      readonly scope: ReadInvalidationScope;
      readonly resourceId: string;
      readonly audience: string;
    };

const authPayloadSchema = z.object({
  kind: z.literal("auth"),
  userId: z.uuid(),
});

const readPayloadSchema = z.object({
  projectId: z.uuid(),
  scope: readInvalidationScope,
  resourceId: z.uuid(),
  audience: z.string().min(1),
});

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
  | {
      readonly client: ListenClient;
      readonly db?: ReturnType<typeof createDatabase>["db"];
    };

export type ReadInvalidationHubOptions = {
  readonly coalesceMs?: number;
  readonly loadAuthority?: (userID: string) => Promise<UserAuthority>;
};

type ReadNotification = Extract<RawInvalidationPayload, { projectId: string }>;

type BufferedEvent = {
  readonly seq: number;
  readonly event: ReadNotification;
};

type QueuedInvalidation = {
  readonly seq: number;
  readonly payload: ReadInvalidationEvent;
};

type RawSubscriber = {
  send(event: "invalidate" | "resync", data: unknown, eventId: number): void;
  close(): void;
};

type ManagedSubscriber = {
  enqueueInvalidate(payload: ReadInvalidationEvent, seq: number): void;
  sendResync(seq: number): void;
  flush(): void;
  discardPending(): void;
  close(): void;
};

function parseNotification(raw: string): RawInvalidationPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Ignore malformed notify payloads rather than taking down the shared listener.
    return null;
  }
  const auth = authPayloadSchema.safeParse(parsed);
  if (auth.success) return auth.data;
  const read = readPayloadSchema.safeParse(parsed);
  return read.success ? read.data : null;
}

function isAuthorized(userID: string, authority: UserAuthority, event: ReadNotification): boolean {
  if (!authority.active) return false;
  if (event.projectId === SYSTEM_SCOPE_PROJECT_ID) {
    if (event.audience === "shared") return true;
    return event.audience === userID;
  }
  // Project membership INSERT/DELETE notifies the affected user with scope="projects"
  // even after removal, so removed projects disappear from their sidebar immediately.
  if (event.scope === "projects" && event.audience === userID) {
    return true;
  }
  const role = authority.projects.get(event.projectId);
  const member = authority.systemManager || role !== undefined;
  if (!member) return false;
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
        disabledAt: accountAccess.disabledAt,
        directoryDisabledAt: accountAccess.directoryDisabledAt,
        administratorSince: accountAccess.administratorSince,
      })
      .from(accountAccess)
      .where(eq(accountAccess.userId, userID)),
    db
      .select({
        projectId: projectMembership.projectId,
        role: projectMembership.role,
      })
      .from(projectMembership)
      .where(eq(projectMembership.userId, userID)),
  ]);
  const active = Boolean(access && !access.disabledAt && !access.directoryDisabledAt);
  const projects = new Map<string, "developer" | "product-contributor">();
  for (const row of memberships) projects.set(row.projectId, row.role);
  return {
    active,
    systemManager: active && Boolean(access?.administratorSince),
    projects,
  };
}

/**
 * Lock-free PostgreSQL LISTEN/NOTIFY fan-out hub for server-computed read
 * invalidation. Replaces the legacy `kabiro.read_version` table and its
 * project-wide commit advisory lock while preserving per-user audience isolation.
 */
export function createReadInvalidationHub(
  database: ReadInvalidationHubDatabase,
  options: ReadInvalidationHubOptions = {},
) {
  const coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_COALESCE_MS);
  const subscribers = new Map<string, Set<ManagedSubscriber>>();
  const authorityCache = new Map<string, Promise<UserAuthority>>();
  const indexedAuthority = new Map<string, UserAuthority>();
  const projectUsers = new Map<string, Set<string>>();
  const systemManagers = new Set<string>();
  const pendingUsers = new Set<string>();
  const ring: (BufferedEvent | undefined)[] = new Array(EVENT_BUFFER_SIZE);
  let ringStart = 0;
  let ringLength = 0;
  let resyncBarrierSeq = 0;
  let listenMeta: Pick<postgres.ListenMeta, "unlisten"> | undefined;
  let starting: Promise<void> | undefined;
  let eventSeq = 0;
  let closed = false;

  function recordEvent(event: ReadNotification): number {
    const seq = ++eventSeq;
    const entry: BufferedEvent = { seq, event };
    if (ringLength < EVENT_BUFFER_SIZE) {
      ring[(ringStart + ringLength) % EVENT_BUFFER_SIZE] = entry;
      ringLength++;
    } else {
      ring[ringStart] = entry;
      ringStart = (ringStart + 1) % EVENT_BUFFER_SIZE;
    }
    return seq;
  }

  function clearEventBuffer() {
    ring.fill(undefined);
    ringStart = 0;
    ringLength = 0;
  }

  function planReconnect(
    lastEventId: string | null,
    userID: string,
    authority: UserAuthority,
  ):
    | { readonly kind: "none" }
    | { readonly kind: "resync" }
    | { readonly kind: "replay"; readonly events: readonly QueuedInvalidation[] } {
    const trimmed = lastEventId?.trim();
    if (!trimmed) return { kind: "none" };
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > eventSeq) {
      return { kind: "resync" };
    }
    if (parsed === eventSeq) return { kind: "none" };
    const oldest = ringLength > 0 ? ring[ringStart] : undefined;
    if (parsed < resyncBarrierSeq || !oldest || parsed < oldest.seq - 1) {
      return { kind: "resync" };
    }
    const missed = new Map<string, QueuedInvalidation>();
    for (let i = 0; i < ringLength; i++) {
      const entry = ring[(ringStart + i) % EVENT_BUFFER_SIZE];
      if (!entry || entry.seq <= parsed) continue;
      if (!isAuthorized(userID, authority, entry.event)) continue;
      const payload: ReadInvalidationEvent = {
        projectId: entry.event.projectId,
        scope: entry.event.scope,
        resourceId: entry.event.resourceId,
      };
      const key = `${payload.scope}:${payload.projectId}:${payload.resourceId}`;
      missed.delete(key);
      missed.set(key, { seq: entry.seq, payload });
    }
    return { kind: "replay", events: [...missed.values()] };
  }

  function unindexUser(userID: string) {
    const previous = indexedAuthority.get(userID);
    if (!previous) return;
    systemManagers.delete(userID);
    for (const projectId of previous.projects.keys()) {
      const members = projectUsers.get(projectId);
      if (!members) continue;
      members.delete(userID);
      if (members.size === 0) projectUsers.delete(projectId);
    }
    indexedAuthority.delete(userID);
  }

  function indexUser(userID: string, authority: UserAuthority) {
    unindexUser(userID);
    pendingUsers.delete(userID);
    if (!authority.active) return;
    indexedAuthority.set(userID, authority);
    if (authority.systemManager) systemManagers.add(userID);
    for (const projectId of authority.projects.keys()) {
      let members = projectUsers.get(projectId);
      if (!members) {
        members = new Set();
        projectUsers.set(projectId, members);
      }
      members.add(userID);
    }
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

  function closeUserSubscribers(userID: string) {
    const currentSet = subscribers.get(userID);
    if (!currentSet) return;
    for (const subscriber of [...currentSet]) subscriber.close();
  }

  function getUserAuthority(userID: string): Promise<UserAuthority> {
    const cached = authorityCache.get(userID);
    if (cached) return cached;
    if (subscribers.has(userID)) pendingUsers.add(userID);
    const loaded = resolveAuthority(userID).then(
      (authority) => {
        if (authorityCache.get(userID) === loaded) {
          if (subscribers.has(userID)) {
            indexUser(userID, authority);
            if (!authority.active) closeUserSubscribers(userID);
          } else {
            pendingUsers.delete(userID);
          }
        }
        return authority;
      },
      (cause) => {
        if (authorityCache.get(userID) === loaded) {
          authorityCache.delete(userID);
        }
        throw cause;
      },
    );
    authorityCache.set(userID, loaded);
    return loaded;
  }

  function createManagedSubscriber(raw: RawSubscriber): ManagedSubscriber {
    const pending = new Map<string, QueuedInvalidation>();
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let subscriberClosed = false;

    const clearTimer = () => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
    };

    const flush = () => {
      clearTimer();
      if (subscriberClosed || pending.size === 0) {
        pending.clear();
        return;
      }
      const batch = [...pending.values()];
      pending.clear();
      for (const item of batch) {
        if (subscriberClosed) return;
        raw.send("invalidate", item.payload, item.seq);
      }
    };

    return {
      enqueueInvalidate(payload, seq) {
        if (subscriberClosed) return;
        if (coalesceMs <= 0) {
          raw.send("invalidate", payload, seq);
          return;
        }
        const key = `${payload.scope}:${payload.projectId}:${payload.resourceId}`;
        pending.delete(key);
        pending.set(key, { payload, seq });
        if (flushTimer === undefined) {
          flushTimer = setTimeout(flush, coalesceMs);
        }
      },
      sendResync(seq) {
        if (subscriberClosed) return;
        clearTimer();
        pending.clear();
        raw.send("resync", {}, seq);
      },
      flush,
      discardPending() {
        clearTimer();
        pending.clear();
      },
      close() {
        if (subscriberClosed) return;
        subscriberClosed = true;
        clearTimer();
        pending.clear();
        raw.close();
      },
    };
  }

  function addSubscriber(
    userID: string,
    raw: RawSubscriber,
    authorityPromise: Promise<UserAuthority>,
    authority: UserAuthority,
  ) {
    const managed = createManagedSubscriber(raw);
    let set = subscribers.get(userID);
    if (!set) {
      set = new Set();
      subscribers.set(userID, set);
    }
    set.add(managed);
    if (authorityCache.get(userID) === authorityPromise) {
      if (!indexedAuthority.has(userID)) indexUser(userID, authority);
    } else if (!indexedAuthority.has(userID)) {
      pendingUsers.add(userID);
    }
    return () => {
      managed.discardPending();
      const current = subscribers.get(userID);
      if (!current) return;
      current.delete(managed);
      if (current.size === 0) {
        subscribers.delete(userID);
        authorityCache.delete(userID);
        unindexUser(userID);
        pendingUsers.delete(userID);
      }
    };
  }

  async function refreshUserAuthority(userID: string) {
    authorityCache.delete(userID);
    unindexUser(userID);
    const activeSet = subscribers.get(userID);
    if (!activeSet?.size) {
      pendingUsers.delete(userID);
      return;
    }
    pendingUsers.add(userID);
    const loaded = getUserAuthority(userID);
    try {
      const authority = await loaded;
      if (authorityCache.get(userID) === loaded && !authority.active) {
        closeUserSubscribers(userID);
      }
    } catch {
      // Next notification or reconnect will retry authority load while user remains in pendingUsers.
    }
  }

  async function deliverToUser(userID: string, event: ReadNotification, seq: number) {
    if (closed || !subscribers.get(userID)?.size) return;
    let authority: UserAuthority;
    try {
      authority = await getUserAuthority(userID);
    } catch {
      // Transient DB error: leave stream open; resync will recover on reconnect.
      return;
    }
    if (closed) return;
    const activeSet = subscribers.get(userID);
    if (!activeSet?.size) return;
    if (!authority.active) {
      closeUserSubscribers(userID);
      return;
    }
    if (!isAuthorized(userID, authority, event)) return;
    const payload: ReadInvalidationEvent = {
      projectId: event.projectId,
      scope: event.scope,
      resourceId: event.resourceId,
    };
    for (const subscriber of [...activeSet]) subscriber.enqueueInvalidate(payload, seq);
  }

  function deliverToProjectAudience(event: ReadNotification, seq: number) {
    const members = projectUsers.get(event.projectId);
    if (members) {
      for (const userID of members) {
        void deliverToUser(userID, event, seq);
      }
    }
    for (const userID of systemManagers) {
      if (!members?.has(userID)) {
        void deliverToUser(userID, event, seq);
      }
    }
    for (const userID of pendingUsers) {
      if (!members?.has(userID) && !systemManagers.has(userID)) {
        void deliverToUser(userID, event, seq);
      }
    }
  }

  function handleNotification(raw: string) {
    if (closed) return;
    const parsed = parseNotification(raw);
    if (!parsed) return;
    if ("kind" in parsed) {
      void refreshUserAuthority(parsed.userId);
      return;
    }
    const seq = recordEvent(parsed);
    if (parsed.audience !== "shared" && parsed.audience !== "developer") {
      if (subscribers.has(parsed.audience)) void deliverToUser(parsed.audience, parsed, seq);
      return;
    }
    if (parsed.projectId === SYSTEM_SCOPE_PROJECT_ID) {
      for (const userID of [...subscribers.keys()]) void deliverToUser(userID, parsed, seq);
      return;
    }
    deliverToProjectAudience(parsed, seq);
  }

  function handleListenReconnect() {
    if (closed) return;
    authorityCache.clear();
    indexedAuthority.clear();
    projectUsers.clear();
    systemManagers.clear();
    pendingUsers.clear();
    for (const userID of subscribers.keys()) {
      pendingUsers.add(userID);
    }
    const seq = ++eventSeq;
    resyncBarrierSeq = seq;
    clearEventBuffer();
    for (const set of subscribers.values()) {
      for (const subscriber of [...set]) subscriber.sendResync(seq);
    }
  }

  function ensureStarted(): Promise<void> {
    if (closed) return Promise.resolve();
    if (starting) return starting;
    let connectedOnce = false;
    starting = (async () => {
      listenMeta = await database.client.listen(CHANNEL, handleNotification, () => {
        if (connectedOnce) handleListenReconnect();
        connectedOnce = true;
      });
    })().catch((cause) => {
      starting = undefined;
      listenMeta = undefined;
      throw cause;
    });
    return starting;
  }

  async function subscribe(
    userID: string,
    onEvent: (event: ReadInvalidationEvent) => void,
    onResync?: () => void,
  ): Promise<() => void> {
    await ensureStarted();
    const authorityPromise = getUserAuthority(userID);
    const authority = await authorityPromise;
    if (!authority.active) {
      if (!subscribers.has(userID) && authorityCache.get(userID) === authorityPromise) {
        authorityCache.delete(userID);
      }
      return () => {};
    }
    let detached = false;
    const remove = addSubscriber(
      userID,
      {
        send(event, data) {
          if (detached) return;
          if (event === "invalidate") onEvent(data as ReadInvalidationEvent);
          else if (event === "resync") onResync?.();
        },
        close() {
          detached = true;
          remove();
        },
      },
      authorityPromise,
      authority,
    );
    return () => {
      detached = true;
      remove();
    };
  }

  async function handleRoute(request: Request, userID: string): Promise<Response | undefined> {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/api/events/invalidation") {
      return undefined;
    }
    if (closed) return json({ error: "Service is shutting down" }, 503);
    await ensureStarted();
    const authorityPromise = getUserAuthority(userID);
    const authority = await authorityPromise;
    if (!authority.active) {
      if (!subscribers.has(userID) && authorityCache.get(userID) === authorityPromise) {
        authorityCache.delete(userID);
      }
      return json({ error: "Account access is disabled" }, 403);
    }

    const lastEventId = request.headers.get("last-event-id");
    const encoder = new TextEncoder();
    let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let ended = false;
        let removeSubscriber = () => {};
        const keepalive = setInterval(() => {
          if (ended) return;
          try {
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          } catch {
            // Stream closed by peer.
            finish();
          }
        }, KEEPALIVE_MS);

        const finish = () => {
          if (ended) return;
          ended = true;
          clearInterval(keepalive);
          request.signal.removeEventListener("abort", finish);
          removeSubscriber();
          try {
            controller.close();
          } catch {
            // Stream may already be closed by client abort.
          }
        };
        cleanup = finish;
        if (request.signal.aborted) {
          finish();
          return;
        }
        const reconnectPlan = planReconnect(lastEventId, userID, authority);
        removeSubscriber = addSubscriber(
          userID,
          {
            send(event, data, eventId) {
              if (ended) return;
              try {
                controller.enqueue(
                  encoder.encode(
                    `id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
                  ),
                );
              } catch {
                // Stream closed by peer.
                finish();
              }
            },
            close: finish,
          },
          authorityPromise,
          authority,
        );
        request.signal.addEventListener("abort", finish, { once: true });
        try {
          controller.enqueue(encoder.encode("event: ready\ndata: {}\n\n"));
          if (reconnectPlan.kind === "resync") {
            if (eventSeq === 0) {
              eventSeq = 1;
              resyncBarrierSeq = 1;
            }
            controller.enqueue(encoder.encode(`id: ${eventSeq}\nevent: resync\ndata: {}\n\n`));
          } else if (reconnectPlan.kind === "replay") {
            for (const item of reconnectPlan.events) {
              controller.enqueue(
                encoder.encode(
                  `id: ${item.seq}\nevent: invalidate\ndata: ${JSON.stringify(item.payload)}\n\n`,
                ),
              );
            }
          }
        } catch {
          // Stream closed immediately.
          finish();
        }
      },
      cancel() {
        cleanup?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  async function close() {
    closed = true;
    for (const set of [...subscribers.values()]) {
      for (const subscriber of [...set]) {
        subscriber.flush();
        subscriber.close();
      }
    }
    subscribers.clear();
    authorityCache.clear();
    indexedAuthority.clear();
    projectUsers.clear();
    systemManagers.clear();
    pendingUsers.clear();
    clearEventBuffer();
    const meta = listenMeta;
    listenMeta = undefined;
    starting = undefined;
    if (meta) {
      await meta.unlisten().catch(() => {
        /* Listener connection may already be closed during shutdown. */
      });
    }
  }

  return {
    start: ensureStarted,
    subscribe,
    handleRoute,
    close,
  };
}
