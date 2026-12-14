import type { ServerWebSocket } from "bun";
import { tryIgnore } from "./voice-audio-worklet";

export type VoiceTranscriptionConfig = {
  readonly url: string;
  readonly realtimeURL?: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly mode: "cluster" | "external";
};

export type VoiceStreamSocketData = {
  readonly kind: "voice-stream";
  readonly userID: string;
  readonly sessionID?: string;
  readonly language?: string;
  readonly prompt?: string;
};

type StreamSocket = ServerWebSocket<VoiceStreamSocketData>;
type UpstreamSocket = Pick<WebSocket, "readyState" | "send" | "close"> & {
  addEventListener(type: "open" | "error", listener: (event: unknown) => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
};

export interface VoiceStreamHandler {
  readonly enabled: boolean;
  open(socket: StreamSocket): void;
  message(socket: StreamSocket, data: string | Uint8Array | ArrayBuffer | Buffer): void;
  close(socket: StreamSocket): void;
  revokeUser(userID: string): void;
  sweep(isAuthorized: (data: VoiceStreamSocketData) => Promise<boolean>): Promise<void>;
}

export const VOICE_STREAM_MAX_FRAME_BYTES = 64 * 1024;
const LANGUAGE_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;
const EMPTY_BUFFER_ERR = /buffer too small|empty|no audio|buffer is empty/i;
const UNSUPPORTED_SESSION_FIELD = /specifying `session\.[^`]+` is not supported/i;

type BunWsCtor = typeof WebSocket & {
  new (url: string, options?: { headers?: Record<string, string> }): WebSocket;
};

export const wsSendJson = (socket: { send(data: string): unknown }, payload: unknown) =>
  tryIgnore(() => socket.send(JSON.stringify(payload)));

export const wsSafeClose = (
  target: { close(code?: number, reason?: string): void } | undefined,
  code?: number,
  reason?: string,
) => tryIgnore(() => target?.close(code, reason));

export function openUpstreamWebSocket(url: string, headers?: Record<string, string>): WebSocket {
  const Ctor = WebSocket as BunWsCtor;
  return headers && Object.keys(headers).length > 0 ? new Ctor(url, { headers }) : new Ctor(url);
}

export const decodeWsText = (data: unknown): Promise<string> =>
  typeof data === "string"
    ? Promise.resolve(data)
    : data instanceof Blob
      ? data.text()
      : Promise.resolve(Buffer.from(data as ArrayBuffer).toString("utf8"));

function parseJsonRecord(raw: unknown): Record<string, unknown> | undefined {
  const text =
    typeof raw === "string"
      ? raw
      : raw instanceof Uint8Array
        ? new TextDecoder().decode(raw)
        : raw instanceof ArrayBuffer
          ? new TextDecoder().decode(new Uint8Array(raw))
          : undefined;
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export type ManagedVoiceSession = {
  closed: boolean;
  createdAt: number;
  lastActivityAt: number;
  upstream?: { close(code?: number, reason?: string): void } | undefined;
  setTimer: (slot: string, ms: number, fn: () => void) => void;
  clearTimers: () => void;
};

export function createVoiceSessionRegistry<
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

export const normalizeVoiceLanguage = (raw: string | null | undefined): string | undefined => {
  const trimmed = raw?.trim();
  return trimmed && LANGUAGE_RE.test(trimmed) ? trimmed.split("-")[0] : undefined;
};

export const normalizeVoicePrompt = (raw: string | null | undefined): string | undefined =>
  raw?.trim().slice(0, 500) || undefined;

export function deriveVoiceRealtimeURL(
  config: VoiceTranscriptionConfig,
  params?: { readonly language?: string },
): string {
  const url = new URL(config.realtimeURL ?? config.url);
  if (!config.realtimeURL) {
    url.protocol =
      url.protocol === "https:" ? "wss:" : url.protocol === "http:" ? "ws:" : url.protocol;
    url.pathname = url.pathname.replace(/\/(?:v1\/)?audio\/transcriptions\/?$/, "/v1/realtime");
  }
  url.searchParams.set("intent", "transcription");
  url.searchParams.set("model", config.model);
  const language = normalizeVoiceLanguage(params?.language);
  if (language) url.searchParams.set("language", language);
  return url.toString();
}

type StreamSession = ManagedVoiceSession & {
  phase: "connecting" | "streaming" | "committing";
  hasUncommittedAudio: boolean;
  explicitCommitPending: boolean;
  inFlight: number;
  upstream?: UpstreamSocket | undefined;
};

function buildSessionUpdate(cfg: VoiceTranscriptionConfig, language?: string, prompt?: string) {
  const transcription: Record<string, string> = { model: cfg.model };
  if (language) transcription["language"] = language;
  else if (cfg.mode === "cluster") transcription["language"] = "";
  if (prompt) transcription["prompt"] = prompt;
  return JSON.stringify({
    type: "session.update",
    session: {
      input_audio_transcription: transcription,
      turn_detection: {
        type: "server_vad",
        threshold: 0.5,
        prefix_padding_ms: cfg.mode === "external" ? 300 : 0,
        silence_duration_ms: 550,
        create_response: false,
      },
      ...(cfg.mode === "external" ? { input_audio_format: "pcm16" } : {}),
    },
  });
}

export function createVoiceStreamHandler(options: {
  readonly config: VoiceTranscriptionConfig | undefined;
  readonly maxConcurrent?: number;
  readonly maxSeconds?: number;
  readonly idleTimeoutMS?: number;
  readonly commitTimeoutMS?: number;
  readonly createWebSocket?: (
    url: string,
    opts: { headers: Record<string, string> },
  ) => UpstreamSocket;
}): VoiceStreamHandler {
  const { config } = options;
  const maxConcurrent = options.maxConcurrent ?? 4;
  const maxSeconds = options.maxSeconds ?? 180;
  const idleTimeoutMS = options.idleTimeoutMS ?? 30_000;
  const commitTimeoutMS = options.commitTimeoutMS ?? 15_000;
  const createWs =
    options.createWebSocket ??
    ((url, opts) => openUpstreamWebSocket(url, opts.headers) as unknown as UpstreamSocket);
  const reg = createVoiceSessionRegistry<VoiceStreamSocketData, StreamSession>();

  const sendErr = (s: StreamSocket, code: string, message: string) =>
    wsSendJson(s, { type: "error", code, message });
  const finishDone = (s: StreamSocket, reason = "Done", closeUpstream = true) => {
    wsSendJson(s, { type: "done" });
    reg.close(s, { closeUpstream, code: 1000, reason });
  };
  const failUp = (s: StreamSocket, sess: StreamSession, reason: string, closeUpstream = false) => {
    const conn = sess.phase === "connecting";
    sendErr(
      s,
      conn ? "voice.service_unreachable" : "voice.stream_disconnected",
      conn ? "Could not reach the voice transcription service." : "Live voice stream disconnected.",
    );
    reg.close(s, { closeUpstream, code: 1011, reason });
  };
  const resetIdle = (s: StreamSocket, sess: StreamSession) => {
    if (sess.closed) return;
    sess.setTimer("idle", idleTimeoutMS, () => {
      if (sess.closed) return;
      sendErr(s, "voice.stream_disconnected", "Live voice stream disconnected.");
      reg.close(s, { code: 1000, reason: "Idle timeout" });
    });
  };

  function handleUpstreamError(s: StreamSocket, sess: StreamSession, msg: Record<string, unknown>) {
    const err =
      typeof msg["error"] === "object" && msg["error"] !== null
        ? (msg["error"] as Record<string, unknown>)
        : undefined;
    const message =
      typeof err?.["message"] === "string"
        ? err["message"]
        : typeof msg["message"] === "string"
          ? msg["message"]
          : "Voice transcription service could not process the audio clip.";
    const code = typeof err?.["code"] === "string" ? err["code"] : "";
    if (UNSUPPORTED_SESSION_FIELD.test(message)) return;
    if (EMPTY_BUFFER_ERR.test(`${code} ${message}`)) {
      sess.explicitCommitPending = false;
      sess.inFlight = Math.max(0, sess.inFlight - 1);
      if (sess.phase === "committing" && sess.inFlight === 0) finishDone(s);
      return;
    }
    sendErr(s, "voice.invalid_audio", message);
    if (sess.phase === "committing") reg.close(s, { code: 1011, reason: "Upstream error" });
  }

  function handleTranscriptEvent(
    s: StreamSocket,
    sess: StreamSession,
    type: string,
    msg: Record<string, unknown>,
  ) {
    const itemId = typeof msg["item_id"] === "string" ? msg["item_id"] : "";
    if (type.endsWith(".delta")) {
      const text = typeof msg["delta"] === "string" ? msg["delta"] : "";
      if (text) wsSendJson(s, { type: "delta", itemId, text });
      return;
    }
    const text = typeof msg["transcript"] === "string" ? msg["transcript"].trim() : "";
    sess.inFlight = Math.max(0, sess.inFlight - 1);
    if (text) wsSendJson(s, { type: "final", itemId, text });
    if (sess.phase === "committing" && sess.inFlight === 0) finishDone(s);
  }

  function handleUpstreamMessage(
    s: StreamSocket,
    sess: StreamSession,
    msg: Record<string, unknown>,
  ) {
    const type = String(msg["type"]);
    if (type === "input_audio_buffer.speech_started")
      return wsSendJson(s, { type: "speech_started" });
    if (type === "input_audio_buffer.speech_stopped")
      return wsSendJson(s, { type: "speech_stopped" });
    if (type === "error") return handleUpstreamError(s, sess, msg);
    if (type === "input_audio_buffer.committed") {
      if (sess.phase === "streaming") {
        sess.hasUncommittedAudio = false;
        sess.inFlight += 1;
      } else if (sess.phase === "committing") {
        if (sess.explicitCommitPending) sess.explicitCommitPending = false;
        else sess.inFlight += 1;
      }
      return;
    }
    if (
      type === "conversation.item.input_audio_transcription.delta" ||
      type === "conversation.item.input_audio_transcription.completed"
    ) {
      handleTranscriptEvent(s, sess, type, msg);
    }
  }

  function handleCommit(s: StreamSocket, sess: StreamSession) {
    const arm = () =>
      sess.setTimer("commit", commitTimeoutMS, () => {
        if (!sess.closed) finishDone(s, "Commit timeout");
      });
    if (sess.phase !== "streaming" || !sess.upstream) {
      if (sess.phase === "connecting") {
        sess.phase = "committing";
        finishDone(s);
      }
      return;
    }
    sess.phase = "committing";
    if (sess.hasUncommittedAudio) {
      sess.explicitCommitPending = true;
      sess.inFlight += 1;
      try {
        sess.upstream.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
      } catch {
        return finishDone(s);
      }
      return arm();
    }
    if (sess.inFlight > 0) arm();
    else finishDone(s);
  }

  function open(socket: StreamSocket) {
    if (!config) {
      sendErr(
        socket,
        "voice.not_configured",
        "Cluster voice transcription is not enabled on this installation. Configure voice in Helm or use browser dictation.",
      );
      return wsSafeClose(socket, 1011, "Voice not configured");
    }
    if (reg.size >= maxConcurrent) {
      sendErr(
        socket,
        "voice.stream_busy",
        "Too many active voice streams. Wait a moment and try again.",
      );
      return wsSafeClose(socket, 1013, "Voice stream busy");
    }

    const sess = reg.attach(socket, {
      phase: "connecting",
      hasUncommittedAudio: false,
      explicitCommitPending: false,
      inFlight: 0,
    });
    sess.setTimer("maxDuration", maxSeconds * 1000, () => {
      if (sess.closed) return;
      sendErr(socket, "voice.stream_timeout", "Voice stream reached the maximum duration.");
      reg.close(socket, { code: 1000, reason: "Max duration reached" });
    });
    resetIdle(socket, sess);

    const language = normalizeVoiceLanguage(socket.data.language);
    const prompt = normalizeVoicePrompt(socket.data.prompt);
    const headers: Record<string, string> = {};
    if (config.apiKey) headers["Authorization"] = `Bearer ${config.apiKey}`;
    if (config.mode === "external") headers["OpenAI-Beta"] = "realtime=v1";

    let up: UpstreamSocket;
    try {
      up = createWs(deriveVoiceRealtimeURL(config, language ? { language } : undefined), {
        headers,
      });
    } catch {
      return failUp(socket, sess, "Upstream error");
    }
    sess.upstream = up;
    up.addEventListener("open", () => {
      if (sess.closed) return wsSafeClose(up, 1000, "closed");
      try {
        up.send(buildSessionUpdate(config, language, prompt));
      } catch {
        return failUp(socket, sess, "Upstream send failed", true);
      }
      sess.phase = "streaming";
      resetIdle(socket, sess);
      wsSendJson(socket, { type: "ready" });
    });
    up.addEventListener("message", (event) => {
      if (sess.closed) return;
      const msg = parseJsonRecord(event.data);
      if (!msg || typeof msg["type"] !== "string") return;
      resetIdle(socket, sess);
      handleUpstreamMessage(socket, sess, msg);
    });
    up.addEventListener("error", () => {
      if (!sess.closed) failUp(socket, sess, "Upstream error");
    });
    up.addEventListener("close", () => {
      if (sess.closed) return;
      if (sess.phase === "committing") finishDone(socket, "Done", false);
      else failUp(socket, sess, "Upstream closed");
    });
  }

  function message(socket: StreamSocket, data: string | Uint8Array | ArrayBuffer | Buffer) {
    const sess = reg.get(socket);
    if (!sess || sess.closed) return;
    resetIdle(socket, sess);
    if (typeof data === "string") {
      const type = parseJsonRecord(data)?.["type"];
      if (type === "cancel") reg.close(socket, { code: 1000, reason: "Cancelled" });
      else if (type === "commit") handleCommit(socket, sess);
      return;
    }
    if (sess.phase === "committing") return;
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.byteLength === 0) return;
    if (bytes.byteLength > VOICE_STREAM_MAX_FRAME_BYTES) {
      sendErr(socket, "voice.clip_too_large", "Audio frame exceeds maximum size.");
      return reg.close(socket, { code: 1009, reason: "Frame too large" });
    }
    if (sess.phase !== "streaming" || !sess.upstream) return;
    try {
      sess.upstream.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
        }),
      );
      sess.hasUncommittedAudio = true;
    } catch {
      sendErr(socket, "voice.stream_disconnected", "Live voice stream disconnected.");
      reg.close(socket, { code: 1011, reason: "Upstream send failed" });
    }
  }

  return {
    enabled: Boolean(config),
    open,
    message,
    close: (socket) => reg.close(socket),
    revokeUser: (userID) => reg.revokeUser(userID),
    sweep: (isAuthorized) => reg.sweep(isAuthorized),
  };
}
