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
type LiveVoiceSession = {
  closed: boolean;
  createdAt: number;
  lastActivityAt: number;
  abort: AbortController;
  appSocket?: UpstreamAppSocket | undefined;
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
  maxTimer?: ReturnType<typeof setTimeout> | undefined;
  pendingFrames: Array<{ messageType: 1 | 2; data: Uint8Array }>;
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

/** Thin WebSocket relay connecting the Agents Studio Voice Orb directly to a Workspace App's voiceWsPath. */
export function createAgentVoiceLiveHandler(deps: AgentVoiceLiveDeps) {
  const sockets = new Set<LiveSocket>();
  const sessions = new WeakMap<LiveSocket, LiveVoiceSession>();
  const pendingTargets = new Map<
    string,
    Array<{ target: ResolvedOkVoiceTarget; expiresAt: number }>
  >();

  const countByUser = (userID: string) => {
    let n = 0;
    for (const s of sockets) if (s.data.userID === userID) n += 1;
    return n;
  };
  const targetKey = (u: string, p: string, a: string) => `${u}::${p}::${a}`;

  function takeAuthorizedTarget(u: string, p: string, a: string) {
    const now = Date.now();
    const key = targetKey(u, p, a);
    const entries = pendingTargets.get(key);
    while (entries?.length) {
      const next = entries.shift();
      if (!entries.length) pendingTargets.delete(key);
      if (next && next.expiresAt > now) return next.target;
    }
    return undefined;
  }

  function closeRelay(socket: LiveSocket, code = 1000, reason = "closed") {
    const session = sessions.get(socket);
    sockets.delete(socket);
    sessions.delete(socket);
    if (session && !session.closed) {
      session.closed = true;
      clearTimeout(session.idleTimer);
      clearTimeout(session.maxTimer);
      session.abort.abort();
      session.pendingFrames.length = 0;
      session.pendingFrameBytes = 0;
      const up = session.appSocket;
      session.appSocket = undefined;
      tryIgnore(() => up?.close());
    }
    wsSafeClose(socket, code, reason);
  }

  function bumpIdle(socket: LiveSocket, session: LiveVoiceSession) {
    session.lastActivityAt = Date.now();
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => closeRelay(socket, 1000, "idle_timeout"), IDLE_TIMEOUT_MS);
  }

  async function pipeUpstream(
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
          socket.send(value.messageType === 1 ? textDecoder.decode(value.data) : value.data);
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
      return closeRelay(socket);
    }
    const { userID, projectID, agentID } = socket.data;
    const target =
      takeAuthorizedTarget(userID, projectID, agentID) ??
      (await deps.resolveVoiceTarget(userID, projectID, agentID));
    if (session.closed) return;
    if (!target.ok) {
      wsSendJson(socket, { type: "error", message: target.error });
      return closeRelay(socket);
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
    if (session.closed) return upstream.close();
    session.appSocket = upstream;
    bumpIdle(socket, session);
    session.maxTimer = setTimeout(() => closeRelay(socket, 1000, "max_duration"), MAX_SESSION_MS);
    for (const frame of session.pendingFrames.splice(0)) {
      if (session.closed) return;
      await upstream.send(frame.messageType, frame.data);
    }
    session.pendingFrameBytes = 0;
    await pipeUpstream(socket, session, upstream);
  }

  return {
    async authorizeUpgrade(
      userID: string,
      projectID: string,
      agentSlug: string,
    ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
      if (!userID) return { ok: false, status: 401, error: "Authentication required." };
      if (!deps.runtimeHub)
        return { ok: false, status: 503, error: "Workspace runtime relay is unavailable." };
      try {
        const target = await deps.resolveVoiceTarget(userID, projectID, agentSlug);
        if (!target.ok) return target;
        if (sockets.size >= MAX_AGENT_VOICE_GLOBAL_SESSIONS)
          return {
            ok: false,
            status: 429,
            error: "Live voice capacity reached. Try again shortly.",
          };
        if (countByUser(userID) >= MAX_AGENT_VOICE_SESSIONS_PER_USER)
          return {
            ok: false,
            status: 429,
            error: `At most ${MAX_AGENT_VOICE_SESSIONS_PER_USER} concurrent live voice sessions are allowed per user.`,
          };
        const now = Date.now();
        const key = targetKey(userID, projectID, agentSlug);
        const list = (pendingTargets.get(key) ?? []).filter((item) => item.expiresAt > now);
        list.push({ target, expiresAt: now + AUTHORIZED_TARGET_TTL_MS });
        while (list.length > MAX_AGENT_VOICE_SESSIONS_PER_USER) list.shift();
        pendingTargets.set(key, list);
        return { ok: true };
      } catch (cause) {
        if (cause instanceof CommandError)
          return { ok: false, status: cause.status, error: cause.message };
        throw cause;
      }
    },

    open(socket: LiveSocket) {
      if (
        sockets.size >= MAX_AGENT_VOICE_GLOBAL_SESSIONS ||
        countByUser(socket.data.userID) >= MAX_AGENT_VOICE_SESSIONS_PER_USER
      ) {
        wsSendJson(socket, { type: "error", message: "Too many active live voice sessions." });
        return wsSafeClose(socket, 1008, "too_many_sessions");
      }
      const now = Date.now();
      const session: LiveVoiceSession = {
        closed: false,
        createdAt: now,
        lastActivityAt: now,
        abort: new AbortController(),
        pendingFrames: [],
        pendingFrameBytes: 0,
      };
      sockets.add(socket);
      sessions.set(socket, session);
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
      const session = sessions.get(socket);
      if (!session || session.closed) return;
      bumpIdle(socket, session);
      const isText = typeof rawMessage === "string";
      const byteLen = isText ? Buffer.byteLength(rawMessage) : rawMessage.byteLength;
      if (byteLen > MAX_CLIENT_MESSAGE_BYTES) return closeRelay(socket, 1009, "frame_too_large");
      const messageType: 1 | 2 = isText ? 1 : 2;
      const bytes = isText ? textEncoder.encode(rawMessage) : new Uint8Array(rawMessage);
      if (!session.appSocket) {
        if (
          session.pendingFrames.length >= MAX_PENDING_FRAMES ||
          session.pendingFrameBytes + bytes.byteLength > MAX_PENDING_FRAME_BYTES
        )
          return closeRelay(socket, 1009, "early_buffer_overflow");
        session.pendingFrames.push({ messageType, data: bytes });
        session.pendingFrameBytes += bytes.byteLength;
        return;
      }
      void session.appSocket.send(messageType, bytes).catch(() => closeRelay(socket));
    },

    close: (socket: LiveSocket) => closeRelay(socket),
    revokeUser(userID: string) {
      for (const s of [...sockets])
        if (s.data.userID === userID) closeRelay(s, 1008, "Session access revoked");
    },
    async sweep(isAuthorized?: (data: AgentVoiceLiveSocketData) => Promise<boolean> | boolean) {
      const now = Date.now();
      for (const s of [...sockets]) {
        const session = sessions.get(s);
        if (
          !session ||
          session.closed ||
          now - session.lastActivityAt >= IDLE_TIMEOUT_MS ||
          now - session.createdAt >= MAX_SESSION_MS
        ) {
          closeRelay(s, 1000, "stale_session");
        } else if (isAuthorized && !(await isAuthorized(s.data)) && sockets.has(s)) {
          closeRelay(s, 1008, "Session access revoked");
        }
      }
    },
  };
}
