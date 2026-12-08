import { eq } from "drizzle-orm";
import type postgres from "postgres";
import { z } from "zod";
import type { createDatabase } from "#db/client";
import { accountAccess, projectMembership } from "#db/schema";
import { json } from "../../platform/server/http";

const CHANNEL = "kabiro_read_invalidation";
const KEEPALIVE_MS = 25_000;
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

type UserAuthority = {
  readonly active: boolean;
  readonly systemManager: boolean;
  readonly projects: ReadonlyMap<string, "developer" | "product-contributor">;
};

type Subscriber = {
  send(event: "ready" | "invalidate" | "resync", data: unknown): void;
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

function isAuthorized(
  userID: string,
  authority: UserAuthority,
  event: Extract<RawInvalidationPayload, { projectId: string }>,
): boolean {
  if (!authority.active) return false;
  if (event.projectId === SYSTEM_SCOPE_PROJECT_ID) {
    if (event.audience === "shared") return true;
    return event.audience === userID;
  }
  const role = authority.projects.get(event.projectId);
  const member = authority.systemManager || role !== undefined;
  if (!member) return false;
  if (event.audience === "shared") return true;
  if (event.audience === "developer") return authority.systemManager || role === "developer";
  return event.audience === userID;
}

async function loadUserAuthority(
  database: ReturnType<typeof createDatabase>,
  userID: string,
): Promise<UserAuthority> {
  const [[access], memberships] = await Promise.all([
    database.db
      .select({
        disabledAt: accountAccess.disabledAt,
        directoryDisabledAt: accountAccess.directoryDisabledAt,
        administratorSince: accountAccess.administratorSince,
      })
      .from(accountAccess)
      .where(eq(accountAccess.userId, userID)),
    database.db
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
export function createReadInvalidationHub(database: ReturnType<typeof createDatabase>) {
  const subscribers = new Map<string, Set<Subscriber>>();
  const authorityCache = new Map<string, Promise<UserAuthority>>();
  let listenMeta: postgres.ListenMeta | undefined;
  let starting: Promise<void> | undefined;
  let closed = false;

  function getUserAuthority(userID: string): Promise<UserAuthority> {
    const cached = authorityCache.get(userID);
    if (cached) return cached;
    const loaded = loadUserAuthority(database, userID).catch((cause) => {
      authorityCache.delete(userID);
      throw cause;
    });
    authorityCache.set(userID, loaded);
    return loaded;
  }

  function addSubscriber(userID: string, subscriber: Subscriber) {
    let set = subscribers.get(userID);
    if (!set) {
      set = new Set();
      subscribers.set(userID, set);
    }
    set.add(subscriber);
    return () => {
      const current = subscribers.get(userID);
      if (!current) return;
      current.delete(subscriber);
      if (current.size === 0) {
        subscribers.delete(userID);
        authorityCache.delete(userID);
      }
    };
  }

  async function refreshUserAuthority(userID: string) {
    authorityCache.delete(userID);
    const activeSet = subscribers.get(userID);
    if (!activeSet?.size) return;
    try {
      const authority = await getUserAuthority(userID);
      if (!authority.active) {
        for (const subscriber of [...activeSet]) subscriber.close();
      }
    } catch {
      // Next notification or reconnect will retry authority load.
    }
  }

  async function deliverToUser(
    userID: string,
    event: Extract<RawInvalidationPayload, { projectId: string }>,
  ) {
    const activeSet = subscribers.get(userID);
    if (!activeSet?.size) return;
    let authority: UserAuthority;
    try {
      authority = await getUserAuthority(userID);
    } catch {
      // Transient DB error: leave stream open; resync will recover on reconnect.
      return;
    }
    if (!isAuthorized(userID, authority, event)) return;
    const payload: ReadInvalidationEvent = {
      projectId: event.projectId,
      scope: event.scope,
      resourceId: event.resourceId,
    };
    for (const subscriber of [...activeSet]) subscriber.send("invalidate", payload);
  }

  function handleNotification(raw: string) {
    if (closed) return;
    const parsed = parseNotification(raw);
    if (!parsed) return;
    if ("kind" in parsed) {
      void refreshUserAuthority(parsed.userId);
      return;
    }
    for (const userID of [...subscribers.keys()]) {
      void deliverToUser(userID, parsed);
    }
  }

  function handleListenReconnect() {
    if (closed) return;
    authorityCache.clear();
    for (const set of subscribers.values()) {
      for (const subscriber of [...set]) subscriber.send("resync", {});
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
    const authority = await getUserAuthority(userID);
    if (!authority.active) return () => {};
    let detached = false;
    const remove = addSubscriber(userID, {
      send(event, data) {
        if (detached) return;
        if (event === "invalidate") onEvent(data as ReadInvalidationEvent);
        else if (event === "resync") onResync?.();
      },
      close() {
        detached = true;
        remove();
      },
    });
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
    const authority = await getUserAuthority(userID);
    if (!authority.active) return json({ error: "Account access is disabled" }, 403);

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
        removeSubscriber = addSubscriber(userID, {
          send(event, data) {
            if (ended) return;
            try {
              controller.enqueue(
                encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
              );
            } catch {
              // Stream closed by peer.
              finish();
            }
          },
          close: finish,
        });
        request.signal.addEventListener("abort", finish, { once: true });
        try {
          controller.enqueue(encoder.encode("event: ready\ndata: {}\n\n"));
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
      for (const subscriber of [...set]) subscriber.close();
    }
    subscribers.clear();
    authorityCache.clear();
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
