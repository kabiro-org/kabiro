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

const KEEPALIVE_MS = 25_000;
const MAX_SSE_PER_USER = 16;
const MAX_SSE_TOTAL = 1024;
const REPLAY_BUFFER_SIZE = 256;
export const SYSTEM_SCOPE_PROJECT_ID = SYSTEM_PROJECT_ID;

type RawPayload =
  | { readonly kind: "auth"; readonly userId: string }
  | {
      readonly projectId: string;
      readonly scope: ReadInvalidationScope;
      readonly resourceId: string;
      readonly audience: string;
    };
type ReadNotification = Extract<RawPayload, { projectId: string }>;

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
  readonly loadAuthority?: (userID: string) => Promise<UserAuthority>;
};
type Subscriber = {
  readonly userID: string;
  readonly authority: UserAuthority;
  sendInvalidate(payload: ReadInvalidationEvent, seq: number): void;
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
    projects: new Map(memberships.map((row) => [row.projectId, row.role])),
  };
}

function parsePayload(raw: string): RawPayload | undefined {
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (!data || typeof data !== "object") return undefined;
    if (data["kind"] === "auth" && typeof data["userId"] === "string")
      return { kind: "auth", userId: data["userId"] };
    if (["projectId", "scope", "resourceId", "audience"].every((k) => typeof data[k] === "string"))
      return data as unknown as ReadNotification;
  } catch {
    /* ignore malformed notifications */
  }
  return undefined;
}

export function createReadInvalidationHub(
  database: ReadInvalidationHubDatabase,
  options: ReadInvalidationHubOptions = {},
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
    const parsed = parsePayload(raw);
    if (!parsed) return;
    if ("kind" in parsed) {
      for (const sub of [...(subscribers.get(parsed.userId) ?? [])]) sub.close();
      return;
    }
    const seq = ++eventSeq;
    replayBuffer.push({ seq, event: parsed });
    if (replayBuffer.length > REPLAY_BUFFER_SIZE) replayBuffer.shift();
    const payload: ReadInvalidationEvent = {
      projectId: parsed.projectId,
      scope: parsed.scope,
      resourceId: parsed.resourceId,
    };
    const targets =
      parsed.audience !== "shared" && parsed.audience !== "developer"
        ? [subscribers.get(parsed.audience)].filter((s): s is Set<Subscriber> => Boolean(s))
        : subscribers.values();
    for (const set of targets)
      for (const sub of [...set])
        if (isAuthorized(sub.userID, sub.authority, parsed)) sub.sendInvalidate(payload, seq);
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

  function createEventStream(
    request: Request,
    userID: string,
    authority: UserAuthority,
    resync: boolean,
    replay: ReadonlyArray<{ seq: number; payload: ReadInvalidationEvent }> = [],
  ) {
    const encoder = new TextEncoder();
    let cleanup: (() => void) | undefined;
    return new ReadableStream<Uint8Array>(
      {
        start(controller) {
          let ended = false;
          let managed: Subscriber | undefined;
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
          managed = {
            userID,
            authority,
            sendInvalidate: (payload, seq) =>
              !ended &&
              enqueue(`id: ${seq}\nevent: invalidate\ndata: ${JSON.stringify(payload)}\n\n`),
            close: finish,
          };
          const set = subscribers.get(userID) ?? new Set<Subscriber>();
          set.add(managed);
          totalSubscribers += 1;
          subscribers.set(userID, set);
          request.signal.addEventListener("abort", finish, { once: true });
          eventSeq ||= 1;
          if (resync) {
            enqueue(`id: ${eventSeq}\nevent: ready\ndata: {}\n\n`);
            enqueue(`id: ${eventSeq}\nevent: resync\ndata: {"reason":"connect"}\n\n`);
          } else {
            for (const item of replay) {
              enqueue(
                `id: ${item.seq}\nevent: invalidate\ndata: ${JSON.stringify(item.payload)}\n\n`,
              );
            }
            enqueue(`id: ${eventSeq}\nevent: ready\ndata: {}\n\n`);
          }
        },
        cancel: () => cleanup?.(),
      },
      { highWaterMark: 64 },
    );
  }

  function resolveReplay(
    lastEventId: string | null,
    userID: string,
    authority: UserAuthority,
  ): { resync: boolean; replay: Array<{ seq: number; payload: ReadInvalidationEvent }> } {
    const trimmed = lastEventId?.trim();
    if (!trimmed) return { resync: false, replay: [] };
    const parsedId = Number(trimmed);
    if (!Number.isSafeInteger(parsedId) || parsedId <= 0 || parsedId > eventSeq)
      return { resync: true, replay: [] };
    if (parsedId === eventSeq) return { resync: false, replay: [] };
    const oldest = replayBuffer[0];
    if (!oldest || parsedId < oldest.seq - 1) return { resync: true, replay: [] };
    const replay: Array<{ seq: number; payload: ReadInvalidationEvent }> = [];
    for (const entry of replayBuffer) {
      if (entry.seq > parsedId && isAuthorized(userID, authority, entry.event)) {
        replay.push({
          seq: entry.seq,
          payload: {
            projectId: entry.event.projectId,
            scope: entry.event.scope,
            resourceId: entry.event.resourceId,
          },
        });
      }
    }
    return { resync: false, replay };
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

    const { resync, replay } = resolveReplay(
      request.headers.get("last-event-id"),
      userID,
      authority,
    );
    return new Response(createEventStream(request, userID, authority, resync, replay), {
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
