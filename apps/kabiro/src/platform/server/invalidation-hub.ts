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
import { accountAccess, projectMembership } from "#db/schema";
import { json } from "./http";

const KEEPALIVE_MS = 25_000;
const DEFAULT_COALESCE_MS = 15;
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
        disabledAt: accountAccess.disabledAt,
        directoryDisabledAt: accountAccess.directoryDisabledAt,
        administratorSince: accountAccess.administratorSince,
      })
      .from(accountAccess)
      .where(eq(accountAccess.userId, userID)),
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
  let listenMeta: Pick<postgres.ListenMeta, "unlisten"> | undefined;
  let starting: Promise<void> | undefined;
  let eventSeq = 0;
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

  function closeUserSubscribers(userID: string) {
    const currentSet = subscribers.get(userID);
    if (!currentSet) return;
    for (const subscriber of [...currentSet]) subscriber.close();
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

  function addSubscriber(userID: string, raw: RawSubscriber) {
    const managed = createManagedSubscriber(raw);
    const set = subscribers.get(userID) ?? new Set<ManagedSubscriber>();
    set.add(managed);
    subscribers.set(userID, set);
    return () => {
      managed.discardPending();
      const current = subscribers.get(userID);
      if (!current) return;
      current.delete(managed);
      if (current.size === 0) subscribers.delete(userID);
    };
  }

  async function checkUserActive(userID: string) {
    if (closed || !subscribers.get(userID)?.size) return;
    try {
      const authority = await resolveAuthority(userID);
      if (!authority.active) closeUserSubscribers(userID);
    } catch {
      // Transient DB error; next notification or reconnect retries.
    }
  }

  async function deliverToUser(userID: string, event: ReadNotification, seq: number) {
    if (closed || !subscribers.get(userID)?.size) return;
    let authority: UserAuthority;
    try {
      authority = await resolveAuthority(userID);
    } catch {
      return;
    }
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

  function handleNotification(raw: string) {
    if (closed) return;
    const parsed = parseNotification(raw);
    if (!parsed) return;
    if ("kind" in parsed) {
      if (parsed.kind === "auth") void checkUserActive(parsed.userId);
      return;
    }
    const seq = ++eventSeq;
    const isUserTargeted = parsed.audience !== "shared" && parsed.audience !== "developer";
    if (isUserTargeted) {
      if (subscribers.has(parsed.audience)) void deliverToUser(parsed.audience, parsed, seq);
      return;
    }
    for (const userID of [...subscribers.keys()]) void deliverToUser(userID, parsed, seq);
  }

  function handleListenReconnect() {
    if (closed) return;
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
        if (connectedOnce) handleListenReconnect();
        connectedOnce = true;
      });
      if (closed) {
        const meta = listenMeta;
        listenMeta = undefined;
        await meta.unlisten().catch(() => {});
      }
    })().catch((cause) => {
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
    await ensureStarted();
    const authority = await resolveAuthority(userID);
    if (!authority.active) return json({ error: "Account access is disabled" }, 403);

    const lastEventId = request.headers.get("last-event-id");
    const encoder = new TextEncoder();
    let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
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
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            finish();
          }
        };
        const keepalive = setInterval(() => enqueue(": keepalive\n\n"), KEEPALIVE_MS);
        cleanup = finish;
        if (request.signal.aborted) {
          finish();
          return;
        }
        const resync = needsReconnectResync(lastEventId);
        removeSubscriber = addSubscriber(userID, {
          send: (event, data, eventId) =>
            enqueue(`id: ${eventId}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
          close: finish,
        });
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
    const meta = listenMeta;
    listenMeta = undefined;
    starting = undefined;
    if (meta) {
      await meta.unlisten().catch(() => {
        /* Listener connection may already be closed during shutdown. */
      });
    }
  }

  return { start: ensureStarted, handleRoute, close };
}
