import { eq } from "drizzle-orm";
import type postgres from "postgres";
import type { createDatabase } from "#db/client";
import {
  INVALIDATION_CHANNEL,
  type ReadInvalidationScope,
  SYSTEM_PROJECT_ID,
} from "#db/invalidation";
import { authUser, projectMembership } from "#db/schema";
import { json } from "./http";

const [KEEPALIVE_MS, MAX_SSE_PER_USER, MAX_SSE_TOTAL, REPLAY_BUFFER_SIZE] = [25_000, 16, 1024, 256];
export const SYSTEM_SCOPE_PROJECT_ID = SYSTEM_PROJECT_ID;
const sseFrame = (id: number, event: string, data: string) =>
  `id: ${id}\nevent: ${event}\ndata: ${data}\n\n`;
const invalidateJson = (e: ReadInvalidationEvent) =>
  JSON.stringify({ projectId: e.projectId, scope: e.scope, resourceId: e.resourceId });

export type ReadInvalidationEvent = {
  readonly projectId: string;
  readonly scope: ReadInvalidationScope;
  readonly resourceId: string;
};
type ReadNotification = ReadInvalidationEvent & { readonly audience: string };
export type UserAuthority = {
  readonly active: boolean;
  readonly systemManager: boolean;
  readonly projects: ReadonlyMap<string, "developer" | "product-contributor">;
};
export type ReadInvalidationHubDatabase =
  | ReturnType<typeof createDatabase>
  | {
      readonly client: {
        readonly listen: (
          channel: string,
          onNotify: (payload: string) => void,
          onListen?: () => void,
        ) => Promise<Pick<postgres.ListenMeta, "unlisten">>;
      };
      readonly db?: ReturnType<typeof createDatabase>["db"];
    };
type Subscriber = {
  readonly userID: string;
  readonly authority: UserAuthority;
  send(chunk: string): void;
  close(): void;
};

function isAuthorized(userID: string, auth: UserAuthority, e: ReadNotification): boolean {
  if (!auth.active) return false;
  if (e.projectId === SYSTEM_SCOPE_PROJECT_ID)
    return e.audience === "shared" || e.audience === userID;
  if (e.scope === "projects" && e.audience === userID) return true;
  const role = auth.projects.get(e.projectId);
  if (!auth.systemManager && role === undefined) return false;
  return e.audience === "shared"
    ? true
    : e.audience === "developer"
      ? auth.systemManager || role === "developer"
      : e.audience === userID;
}

async function loadUserAuthority(
  db: ReturnType<typeof createDatabase>["db"],
  userID: string,
): Promise<UserAuthority> {
  const [[access], rows] = await Promise.all([
    db
      .select({ disabledAt: authUser.disabledAt, administratorSince: authUser.administratorSince })
      .from(authUser)
      .where(eq(authUser.id, userID)),
    db
      .select({ projectId: projectMembership.projectId, role: projectMembership.role })
      .from(projectMembership)
      .where(eq(projectMembership.userId, userID)),
  ]);
  const active = Boolean(access && !access.disabledAt);
  return {
    active,
    systemManager: active && Boolean(access?.administratorSince),
    projects: new Map(rows.map((r) => [r.projectId, r.role])),
  };
}

function parseNotification(
  raw: string,
): { readonly kind: "auth"; readonly userId: string } | ReadNotification | undefined {
  try {
    const d = JSON.parse(raw) as Record<string, unknown>;
    if (!d || typeof d !== "object") return undefined;
    if (d["kind"] === "auth" && typeof d["userId"] === "string")
      return { kind: "auth", userId: d["userId"] };
    if (["projectId", "scope", "resourceId", "audience"].every((k) => typeof d[k] === "string"))
      return d as unknown as ReadNotification;
  } catch {}
  return undefined;
}

export function createReadInvalidationHub(
  database: ReadInvalidationHubDatabase,
  options: { readonly loadAuthority?: (userID: string) => Promise<UserAuthority> } = {},
) {
  const subscribers = new Map<string, Set<Subscriber>>();
  const replayBuffer: Array<{ seq: number; event: ReadNotification }> = [];
  let listenMeta: Pick<postgres.ListenMeta, "unlisten"> | undefined;
  let starting: Promise<void> | undefined;
  let [listening, closed, eventSeq, totalSubscribers] = [false, false, 0, 0];

  const gate = (userID: string) =>
    closed
      ? json({ error: "Service is shutting down" }, 503)
      : totalSubscribers >= MAX_SSE_TOTAL ||
          (subscribers.get(userID)?.size ?? 0) >= MAX_SSE_PER_USER
        ? json({ error: "Too many active event streams" }, 429)
        : undefined;
  const closeAll = () => {
    for (const set of [...subscribers.values()]) for (const sub of [...set]) sub.close();
  };

  function handleNotification(raw: string) {
    if (closed) return;
    const ev = parseNotification(raw);
    if (!ev) return;
    if ("kind" in ev) {
      for (const sub of [...(subscribers.get(ev.userId) ?? [])]) sub.close();
      return;
    }
    const seq = ++eventSeq;
    replayBuffer.push({ seq, event: ev });
    if (replayBuffer.length > REPLAY_BUFFER_SIZE) replayBuffer.shift();
    const frame = sseFrame(seq, "invalidate", invalidateJson(ev));
    const targets =
      ev.audience !== "shared" && ev.audience !== "developer"
        ? [subscribers.get(ev.audience)].filter((s): s is Set<Subscriber> => Boolean(s))
        : subscribers.values();
    for (const set of targets)
      for (const sub of [...set]) if (isAuthorized(sub.userID, sub.authority, ev)) sub.send(frame);
  }

  function ensureStarted(): Promise<void> {
    if (closed) return Promise.resolve();
    if (starting) return starting;
    let connectedOnce = false;
    starting = (async () => {
      listenMeta = await database.client.listen(INVALIDATION_CHANNEL, handleNotification, () => {
        if (closed) return;
        listening = true;
        if (connectedOnce) {
          ++eventSeq;
          replayBuffer.length = 0;
          closeAll();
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
      listening = true;
    })().catch((cause) => {
      [listening, starting, listenMeta] = [false, undefined, undefined];
      throw cause;
    });
    return starting;
  }

  async function handleRoute(request: Request, userID: string): Promise<Response | undefined> {
    if (request.method !== "GET" || new URL(request.url).pathname !== "/api/events/invalidation")
      return undefined;
    const pre = gate(userID);
    if (pre) return pre;
    await ensureStarted();
    if (!options.loadAuthority && !database.db)
      throw new Error("Read invalidation hub requires database.db or loadAuthority");
    const authority = options.loadAuthority
      ? await options.loadAuthority(userID)
      : await loadUserAuthority(database.db as NonNullable<typeof database.db>, userID);
    const post = gate(userID);
    if (post) return post;
    if (!authority.active) return json({ error: "Account access is disabled" }, 403);

    const lastIdRaw = request.headers.get("last-event-id")?.trim();
    const parsedId = lastIdRaw ? Number(lastIdRaw) : Number.NaN;
    const oldest = replayBuffer[0];
    const hasReplayGap = Boolean(
      lastIdRaw &&
        (!Number.isSafeInteger(parsedId) ||
          parsedId <= 0 ||
          parsedId > eventSeq ||
          (parsedId < eventSeq && (!oldest || parsedId < oldest.seq - 1))),
    );
    const replayed = Boolean(lastIdRaw && !hasReplayGap);
    const replay =
      !replayed || parsedId === eventSeq
        ? []
        : replayBuffer.filter(
            (item) => item.seq > parsedId && isAuthorized(userID, authority, item.event),
          );

    const encoder = new TextEncoder();
    let cleanup: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          let [ended, managed] = [false, undefined as Subscriber | undefined];
          const finish = () => {
            if (ended) return;
            ended = true;
            clearInterval(keepalive);
            request.signal.removeEventListener("abort", finish);
            if (managed) {
              const set = subscribers.get(userID);
              if (set?.delete(managed)) totalSubscribers = Math.max(0, totalSubscribers - 1);
              if (set?.size === 0) subscribers.delete(userID);
            }
            try {
              controller.close();
            } catch {}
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
          managed = { userID, authority, send: (chunk) => !ended && enqueue(chunk), close: finish };
          const set = subscribers.get(userID) ?? new Set<Subscriber>();
          set.add(managed);
          totalSubscribers += 1;
          subscribers.set(userID, set);
          request.signal.addEventListener("abort", finish, { once: true });
          eventSeq ||= 1;
          if (hasReplayGap) {
            enqueue(sseFrame(eventSeq, "ready", "{}"));
            enqueue(sseFrame(eventSeq, "resync", '{"reason":"gap"}'));
          } else {
            for (const item of replay)
              enqueue(sseFrame(item.seq, "invalidate", invalidateJson(item.event)));
            enqueue(sseFrame(eventSeq, "ready", replayed ? '{"replayed":true}' : "{}"));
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

  return {
    start: ensureStarted,
    handleRoute,
    isListening: () => listening && !closed,
    async close() {
      [closed, listening] = [true, false];
      closeAll();
      subscribers.clear();
      const meta = listenMeta;
      [listenMeta, starting] = [undefined, undefined];
      if (meta) await meta.unlisten().catch(() => {});
    },
  };
}
