import type { ServerWebSocket } from "bun";
import type { RuntimeHub } from "../../coding/runtime/api";
import { CommandError } from "../../shared/command-error";
import { tryIgnore } from "./voice-audio-worklet";

const wsSendJson = (socket: { send(data: string): unknown }, payload: unknown) =>
  tryIgnore(() => socket.send(JSON.stringify(payload)));

const wsSafeClose = (
  target: { close(code?: number, reason?: string): void } | undefined,
  code?: number,
  reason?: string,
) => tryIgnore(() => target?.close(code, reason));

type ManagedVoiceSession = {
  closed: boolean;
  createdAt: number;
  lastActivityAt: number;
  upstream?: { close(code?: number, reason?: string): void } | undefined;
  setTimer: (slot: string, ms: number, fn: () => void) => void;
  clearTimers: () => void;
};

function createVoiceSessionRegistry<
  TData extends { readonly userID: string },
  TSession extends ManagedVoiceSession,
>() {
  const sockets = new Set<ServerWebSocket<TData>>();
  const sessions = new WeakMap<ServerWebSocket<TData>, TSession>();

  function attach(
    socket: ServerWebSocket<TData>,
    extra: Omit<TSession, keyof ManagedVoiceSession>,
  ) {
    const timers: Record<string, ReturnType<typeof setTimeout>> = {};
    const now = Date.now();
    const session = {
      ...extra,
      closed: false,
      createdAt: now,
      lastActivityAt: now,
      setTimer(slot: string, ms: number, fn: () => void) {
        if (timers[slot] !== undefined) clearTimeout(timers[slot]);
        timers[slot] = setTimeout(fn, ms);
      },
      clearTimers() {
        for (const k of Object.keys(timers)) {
          clearTimeout(timers[k]);
          delete timers[k];
        }
      },
    } as TSession;
    sockets.add(socket);
    sessions.set(socket, session);
    return session;
  }

  function close(
    socket: ServerWebSocket<TData>,
    opts?: { closeUpstream?: boolean; code?: number; reason?: string },
  ) {
    const session = sessions.get(socket);
    sockets.delete(socket);
    sessions.delete(socket);
    if (session) {
      if (session.closed) return;
      session.closed = true;
      session.clearTimers();
      const up = session.upstream;
      session.upstream = undefined;
      if (opts?.closeUpstream !== false) wsSafeClose(up, 1000, "closed");
    }
    if (opts?.code !== undefined) wsSafeClose(socket, opts.code, opts.reason);
  }

  return {
    get size() {
      return sockets.size;
    },
    countByUser(userID: string) {
      let n = 0;
      for (const s of sockets) if (s.data.userID === userID) n += 1;
      return n;
    },
    attach,
    get: (socket: ServerWebSocket<TData>) => sessions.get(socket),
    close,
    revokeUser(userID: string) {
      for (const s of [...sockets]) {
        if (s.data.userID === userID) close(s, { code: 1008, reason: "Session access revoked" });
      }
    },
    async sweep(
      isAuthorized?: (data: TData) => Promise<boolean> | boolean,
      isStale?: (session: TSession | undefined) => boolean,
    ) {
      for (const s of [...sockets]) {
        if (!sockets.has(s)) continue;
        if (isStale?.(sessions.get(s))) close(s, { code: 1000, reason: "stale_session" });
        else if (isAuthorized && !(await isAuthorized(s.data)) && sockets.has(s))
          close(s, { code: 1008, reason: "Session access revoked" });
      }
    },
  };
}

export type AgentVoiceLiveSocketData = {
  kind: "agent-voice-live";
  userID: string;
  sessionID: string;
  projectID: string;
  agentID: string;
};

type ResolvedAgentVoiceTarget =
  | {
      ok: true;
      attemptID: string;
      channel: string;
      path: string;
      headers: Record<string, string>;
    }
  | { ok: false; status: number; error: string };

type AgentVoiceLiveDeps = {
  runtimeHub?: Pick<RuntimeHub, "openAppSocket"> | undefined;
  resolveVoiceTarget: (
    userID: string,
    projectID: string,
    agentSlug: string,
  ) => Promise<ResolvedAgentVoiceTarget>;
};

type LiveSocket = ServerWebSocket<AgentVoiceLiveSocketData>;
type UpstreamAppSocket = Awaited<ReturnType<RuntimeHub["openAppSocket"]>>;
type ResolvedOkVoiceTarget = Extract<ResolvedAgentVoiceTarget, { ok: true }>;
type PendingClientFrame = { messageType: 1 | 2; data: Uint8Array };
type LiveVoiceSession = ManagedVoiceSession & {
  abort: AbortController;
  appSocket?: UpstreamAppSocket | undefined;
  pendingFrames: PendingClientFrame[];
  pendingFrameBytes: number;
};

const MAX_CLIENT_MESSAGE_BYTES = 128 * 1024;
const MAX_PENDING_FRAMES = 32;
const MAX_PENDING_FRAME_BYTES = 512 * 1024;
const AUTHORIZED_TARGET_TTL_MS = 10_000;
const IDLE_TIMEOUT_MS = 90_000;
const MAX_SESSION_MS = 10 * 60_000;
export const MAX_AGENT_VOICE_SESSIONS_PER_USER = 2;
const MAX_AGENT_VOICE_GLOBAL_SESSIONS = 32;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Thin WebSocket relay connecting the Agents Studio Voice Orb directly to the
 * running Workspace App's declared `runtime.voiceWsPath` (no provider duplication).
 */
export function createAgentVoiceLiveHandler(deps: AgentVoiceLiveDeps) {
  const registry = createVoiceSessionRegistry<AgentVoiceLiveSocketData, LiveVoiceSession>();
  const pendingTargets = new Map<
    string,
    Array<{ target: ResolvedOkVoiceTarget; expiresAt: number }>
  >();

  const targetKey = (userID: string, projectID: string, agentSlug: string) =>
    `${userID}::${projectID}::${agentSlug}`;

  function prunePendingTargets(now: number) {
    for (const [key, entries] of pendingTargets) {
      const live = entries.filter((item) => item.expiresAt > now);
      if (live.length === 0) pendingTargets.delete(key);
      else pendingTargets.set(key, live);
    }
  }

  function stashAuthorizedTarget(
    userID: string,
    projectID: string,
    agentSlug: string,
    target: ResolvedOkVoiceTarget,
  ) {
    const now = Date.now();
    if (pendingTargets.size >= MAX_AGENT_VOICE_GLOBAL_SESSIONS * 2) prunePendingTargets(now);
    const key = targetKey(userID, projectID, agentSlug);
    const existing = (pendingTargets.get(key) ?? []).filter((item) => item.expiresAt > now);
    existing.push({ target, expiresAt: now + AUTHORIZED_TARGET_TTL_MS });
    while (existing.length > MAX_AGENT_VOICE_SESSIONS_PER_USER) existing.shift();
    pendingTargets.set(key, existing);
  }

  function takeAuthorizedTarget(
    userID: string,
    projectID: string,
    agentSlug: string,
  ): ResolvedOkVoiceTarget | undefined {
    const now = Date.now();
    const key = targetKey(userID, projectID, agentSlug);
    const entries = pendingTargets.get(key);
    if (!entries?.length) return undefined;
    while (entries.length > 0) {
      const next = entries.shift();
      if (entries.length === 0) pendingTargets.delete(key);
      if (next && next.expiresAt > now) return next.target;
    }
    return undefined;
  }

  function closeRelay(socket: LiveSocket, code = 1000, reason = "closed") {
    const session = registry.get(socket);
    if (session && !session.closed) {
      session.abort.abort();
      session.pendingFrames.length = 0;
      session.pendingFrameBytes = 0;
      const up = session.appSocket;
      session.appSocket = undefined;
      try {
        up?.close();
      } catch {
        /* ignore already closed upstream */
      }
    }
    registry.close(socket, { closeUpstream: false, code, reason });
  }

  function bumpIdle(socket: LiveSocket, session: LiveVoiceSession) {
    session.lastActivityAt = Date.now();
    session.setTimer("idle", IDLE_TIMEOUT_MS, () => closeRelay(socket, 1000, "idle_timeout"));
  }

  async function flushPendingFrames(session: LiveVoiceSession, upstream: UpstreamAppSocket) {
    const queued = session.pendingFrames.splice(0);
    session.pendingFrameBytes = 0;
    for (const frame of queued) {
      if (session.closed) return;
      await upstream.send(frame.messageType, frame.data);
    }
  }

  async function pipeUpstreamMessages(
    socket: LiveSocket,
    session: LiveVoiceSession,
    upstream: UpstreamAppSocket,
  ) {
    const reader = upstream.messages.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || session.closed) break;
        bumpIdle(socket, session);
        try {
          if (value.messageType === 1) socket.send(textDecoder.decode(value.data));
          else socket.send(value.data);
        } catch {
          break;
        }
      }
    } finally {
      reader.releaseLock();
      closeRelay(socket);
    }
  }

  async function bootstrapSession(socket: LiveSocket, session: LiveVoiceSession) {
    if (!deps.runtimeHub) {
      wsSendJson(socket, { type: "error", message: "Workspace runtime relay is unavailable." });
      closeRelay(socket);
      return;
    }
    const { userID, projectID, agentID } = socket.data;
    const target: ResolvedAgentVoiceTarget =
      takeAuthorizedTarget(userID, projectID, agentID) ??
      (await deps.resolveVoiceTarget(userID, projectID, agentID));
    if (session.closed) return;
    if (!target.ok) {
      wsSendJson(socket, { type: "error", message: target.error });
      closeRelay(socket);
      return;
    }

    const req = new Request(`http://kabiro.internal${target.path}`, {
      method: "GET",
      headers: { upgrade: "websocket", ...target.headers },
      signal: session.abort.signal,
    });
    const upstream = await deps.runtimeHub.openAppSocket(
      target.attemptID,
      target.channel,
      req,
      target.path,
    );
    if (session.closed) {
      upstream.close();
      return;
    }
    session.appSocket = upstream;
    session.upstream = {
      close: () => {
        session.abort.abort();
        upstream.close();
      },
    };
    bumpIdle(socket, session);
    session.setTimer("max", MAX_SESSION_MS, () => closeRelay(socket, 1000, "max_duration"));
    await flushPendingFrames(session, upstream);
    if (session.closed) return;
    await pipeUpstreamMessages(socket, session, upstream);
  }

  return {
    async authorizeUpgrade(
      userID: string,
      projectID: string,
      agentSlug: string,
    ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
      if (!userID) return { ok: false, status: 401, error: "Authentication required." };
      if (!deps.runtimeHub) {
        return { ok: false, status: 503, error: "Workspace runtime relay is unavailable." };
      }
      try {
        const target = await deps.resolveVoiceTarget(userID, projectID, agentSlug);
        if (!target.ok) return target;
        if (registry.size >= MAX_AGENT_VOICE_GLOBAL_SESSIONS) {
          return {
            ok: false,
            status: 429,
            error: "Live voice capacity reached. Try again shortly.",
          };
        }
        if (registry.countByUser(userID) >= MAX_AGENT_VOICE_SESSIONS_PER_USER) {
          return {
            ok: false,
            status: 429,
            error: `At most ${MAX_AGENT_VOICE_SESSIONS_PER_USER} concurrent live voice sessions are allowed per user.`,
          };
        }
        stashAuthorizedTarget(userID, projectID, agentSlug, target);
        return { ok: true };
      } catch (cause) {
        if (cause instanceof CommandError) {
          return { ok: false, status: cause.status, error: cause.message };
        }
        throw cause;
      }
    },

    open(socket: LiveSocket) {
      if (
        registry.size >= MAX_AGENT_VOICE_GLOBAL_SESSIONS ||
        registry.countByUser(socket.data.userID) >= MAX_AGENT_VOICE_SESSIONS_PER_USER
      ) {
        wsSendJson(socket, { type: "error", message: "Too many active live voice sessions." });
        wsSafeClose(socket, 1008, "too_many_sessions");
        return;
      }
      const abort = new AbortController();
      const session = registry.attach(socket, {
        abort,
        pendingFrames: [],
        pendingFrameBytes: 0,
      });
      session.upstream = { close: () => abort.abort() };
      void bootstrapSession(socket, session).catch((cause) => {
        if (session.closed) return;
        wsSendJson(socket, {
          type: "error",
          message:
            cause instanceof Error ? cause.message : "Unable to connect to agent voice runtime.",
        });
        closeRelay(socket);
      });
    },

    message(socket: LiveSocket, rawMessage: string | Buffer<ArrayBuffer>) {
      const session = registry.get(socket);
      if (!session || session.closed) return;
      bumpIdle(socket, session);
      const byteLen =
        typeof rawMessage === "string" ? Buffer.byteLength(rawMessage) : rawMessage.byteLength;
      if (byteLen > MAX_CLIENT_MESSAGE_BYTES) {
        closeRelay(socket, 1009, "frame_too_large");
        return;
      }
      const isText = typeof rawMessage === "string";
      const messageType: 1 | 2 = isText ? 1 : 2;
      const bytes = isText ? textEncoder.encode(rawMessage) : new Uint8Array(rawMessage);
      if (!session.appSocket) {
        if (
          session.pendingFrames.length >= MAX_PENDING_FRAMES ||
          session.pendingFrameBytes + bytes.byteLength > MAX_PENDING_FRAME_BYTES
        ) {
          closeRelay(socket, 1009, "early_buffer_overflow");
          return;
        }
        session.pendingFrames.push({ messageType, data: bytes });
        session.pendingFrameBytes += bytes.byteLength;
        return;
      }
      void session.appSocket.send(messageType, bytes).catch(() => closeRelay(socket));
    },

    close: (socket: LiveSocket) => closeRelay(socket),
    revokeUser: (userID: string) => registry.revokeUser(userID),
    sweep: (isAuthorized?: (data: AgentVoiceLiveSocketData) => Promise<boolean> | boolean) =>
      registry.sweep(isAuthorized, (session) => {
        if (!session || session.closed) return true;
        const now = Date.now();
        return (
          now - session.lastActivityAt >= IDLE_TIMEOUT_MS ||
          now - session.createdAt >= MAX_SESSION_MS
        );
      }),
  };
}
