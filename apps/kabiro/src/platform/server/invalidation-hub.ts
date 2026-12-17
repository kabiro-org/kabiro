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

type ManagedSubscriber = {
  readonly userID: string;
  readonly authority: UserAuthority;
  enqueueInvalidate(payload: ReadInvalidationEvent, seq: number): void;
  flush(): void;
  discardPending(): void;
  close(): void;
};

function isAuthorized(userID: string, authority: UserAuthority, event: ReadNotification): boolean {
  if (!authority.active) return false;
  if (event.projectId === SYSTEM_SCOPE_PROJECT_ID)
    return event.audience === "shared" || event.audience === userID;
  if (event.scope === "projects" && event.audience === userID) return true;
  const role = authority.projects.get(event.projectId);
  if (!authority.systemManager && role === undefined) return false;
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

function notifyAll(set: Iterable<() => void>) {
  for (const listener of [...set]) {
    try {
      listener();
    } catch {
      /* Listener failure must not disrupt dispatch. */
    }
  }
}

/** PostgreSQL LISTEN/NOTIFY fan-out hub for project-scoped read invalidation. */
export function createReadInvalidationHub(
  database: ReadInvalidationHubDatabase,
  options: ReadInvalidationHubOptions = {},
) {
  const coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_COALESCE_MS);
  const subscribers = new Map<string, Set<ManagedSubscriber>>();
  const settingListeners = new Map<string, Set<() => void>>();
  const listenListeners = new Set<() => void>();
  let listenMeta: Pick<postgres.ListenMeta, "unlisten"> | undefined;
  let starting: Promise<void> | undefined;
  let listening = false;
  let eventSeq = 0;
  let totalSubscribers = 0;
  let closed = false;

  const atCapacity = (userID: string) =>
    totalSubscribers >= MAX_SSE_CONNECTIONS_TOTAL ||
    (subscribers.get(userID)?.size ?? 0) >= MAX_SSE_CONNECTIONS_PER_USER;

  function createSubscriber(
    userID: string,
    authority: UserAuthority,
    send: (event: "invalidate" | "resync", data: unknown, eventId: number) => void,
    onClose: () => void,
  ): ManagedSubscriber {
    const pending = new Map<string, { seq: number; payload: ReadInvalidationEvent }>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastSentSeq = 0;
    let subClosed = false;
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const flush = () => {
      clearTimer();
      if (subClosed || !pending.size) return;
      const batch = [...pending.values()];
      pending.clear();
      for (const item of batch) {
        if (subClosed) return;
        lastSentSeq = Math.max(item.seq, lastSentSeq);
        send("invalidate", item.payload, lastSentSeq);
      }
    };
    return {
      userID,
      authority,
      enqueueInvalidate(payload, seq) {
        if (subClosed) return;
        if (coalesceMs <= 0) {
          lastSentSeq = Math.max(seq, lastSentSeq);
          return send("invalidate", payload, lastSentSeq);
        }
        const key =
          payload.scope === "inbox"
            ? "inbox"
            : `${payload.scope}:${payload.projectId}:${payload.resourceId}`;
        pending.delete(key);
        pending.set(key, { payload, seq });
        timer ??= setTimeout(flush, coalesceMs);
      },
      flush,
      discardPending: () => {
        clearTimer();
        pending.clear();
      },
      close() {
        if (subClosed) return;
        subClosed = true;
        clearTimer();
        pending.clear();
        onClose();
      },
    };
  }

  function parsePayload(raw: string): RawInvalidationPayload | undefined {
    try {
      const result = payloadSchema.safeParse(JSON.parse(raw));
      return result.success ? result.data : undefined;
    } catch {
      return undefined;
    }
  }

  function dispatchReadNotification(parsed: ReadNotification) {
    const seq = ++eventSeq;
    const payload: ReadInvalidationEvent = {
      projectId: parsed.projectId,
      scope: parsed.scope,
      resourceId: parsed.resourceId,
    };
    const targets =
      parsed.audience !== "shared" && parsed.audience !== "developer"
        ? [subscribers.get(parsed.audience)].filter((s): s is Set<ManagedSubscriber> => Boolean(s))
        : subscribers.values();
    for (const set of targets)
      for (const sub of [...set])
        if (isAuthorized(sub.userID, sub.authority, parsed)) sub.enqueueInvalidate(payload, seq);
  }

  function handleNotification(raw: string) {
    if (closed) return;
    const parsed = parsePayload(raw);
    if (!parsed) return;
    if (!("kind" in parsed)) return dispatchReadNotification(parsed);
    if (parsed.kind === "auth") {
      for (const sub of [...(subscribers.get(parsed.userId) ?? [])]) sub.close();
      return;
    }
    const listeners = settingListeners.get(parsed.key);
    if (listeners) notifyAll(listeners);
  }

  function ensureStarted(): Promise<void> {
    if (closed) return Promise.resolve();
    if (starting) return starting;
    let connectedOnce = false;
    starting = (async () => {
      listenMeta = await database.client.listen(INVALIDATION_CHANNEL, handleNotification, () => {
        if (closed) return;
        listening = true;
        notifyAll(listenListeners);
        if (connectedOnce) {
          ++eventSeq;
          for (const set of [...subscribers.values()]) for (const sub of [...set]) sub.close();
        }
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
        notifyAll(listenListeners);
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
    if (request.method !== "GET" || new URL(request.url).pathname !== "/api/events/invalidation")
      return undefined;
    if (closed) return json({ error: "Service is shutting down" }, 503);
    if (atCapacity(userID)) return json({ error: "Too many active event streams" }, 429);
    await ensureStarted();
    if (!options.loadAuthority && !database.db)
      throw new Error("Read invalidation hub requires database.db or loadAuthority");
    const authority = options.loadAuthority
      ? await options.loadAuthority(userID)
      : await loadUserAuthority(database.db as NonNullable<typeof database.db>, userID);
    if (closed) return json({ error: "Service is shutting down" }, 503);
    if (!authority.active) return json({ error: "Account access is disabled" }, 403);
    if (atCapacity(userID)) return json({ error: "Too many active event streams" }, 429);

    const trimmedId = request.headers.get("last-event-id")?.trim();
    const parsedId = trimmedId ? Number(trimmedId) : NaN;
    const resync = Boolean(
      trimmedId && (!Number.isSafeInteger(parsedId) || parsedId <= 0 || parsedId !== eventSeq),
    );
    const encoder = new TextEncoder();
    let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          let ended = false;
          let remove = () => {};
          const finish = () => {
            if (ended) return;
            ended = true;
            clearInterval(keepalive);
            request.signal.removeEventListener("abort", finish);
            remove();
            try {
              controller.close();
            } catch {
              /* Already closed */
            }
          };
          const enqueue = (chunk: string) => {
            if (ended || (controller.desiredSize ?? 1) <= 0) return finish();
            try {
              controller.enqueue(encoder.encode(chunk));
            } catch {
              finish();
            }
          };
          const keepalive = setInterval(() => enqueue(": keepalive\n\n"), KEEPALIVE_MS);
          keepalive.unref?.();
          cleanup = finish;
          if (request.signal.aborted) return finish();
          const managed = createSubscriber(
            userID,
            authority,
            (event, data, id) =>
              enqueue(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
            finish,
          );
          const set = subscribers.get(userID) ?? new Set<ManagedSubscriber>();
          set.add(managed);
          totalSubscribers += 1;
          subscribers.set(userID, set);
          remove = () => {
            managed.discardPending();
            const current = subscribers.get(userID);
            if (current?.delete(managed)) totalSubscribers = Math.max(0, totalSubscribers - 1);
            if (current?.size === 0) subscribers.delete(userID);
          };
          request.signal.addEventListener("abort", finish, { once: true });
          enqueue("event: ready\ndata: {}\n\n");
          if (resync) {
            if (eventSeq === 0) eventSeq = 1;
            enqueue(`id: ${eventSeq}\nevent: resync\ndata: {"reason":"connect"}\n\n`);
          }
        },
        cancel: () => cleanup?.(),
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

  const hub = {
    start: ensureStarted,
    handleRoute,
    isListening: () => listening && !closed,
    onSettingChange(key: string, listener: () => void): () => void {
      const set = settingListeners.get(key) ?? new Set<() => void>();
      set.add(listener);
      settingListeners.set(key, set);
      return () => {
        const cur = settingListeners.get(key);
        cur?.delete(listener);
        if (cur?.size === 0) settingListeners.delete(key);
      };
    },
    onListenReconnect(listener: () => void): () => void {
      listenListeners.add(listener);
      return () => void listenListeners.delete(listener);
    },
    async close() {
      closed = true;
      listening = false;
      if (hubsByDatabase.get(database) === hub) hubsByDatabase.delete(database);
      for (const set of [...subscribers.values()])
        for (const sub of [...set]) {
          sub.flush();
          sub.close();
        }
      subscribers.clear();
      settingListeners.clear();
      listenListeners.clear();
      const meta = listenMeta;
      listenMeta = undefined;
      starting = undefined;
      if (meta) await meta.unlisten().catch(() => {});
    },
  };
  hubsByDatabase.set(database, hub);
  return hub;
}

export type ReadInvalidationHub = ReturnType<typeof createReadInvalidationHub>;
const hubsByDatabase = new WeakMap<object, ReadInvalidationHub>();
export const getReadInvalidationHub = (database: object) => hubsByDatabase.get(database);
