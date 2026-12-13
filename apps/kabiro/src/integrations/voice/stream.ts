import type { ServerWebSocket } from "bun";
import type { VoiceTranscriptionConfig } from "./routes";

const DEFAULT_MAX_CONCURRENT_STREAMS = 4;
const DEFAULT_MAX_STREAM_SECONDS = 180;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_COMMIT_TIMEOUT_MS = 15_000;
export const VOICE_STREAM_MAX_FRAME_BYTES = 64 * 1024;
const MAX_PROMPT_CHARS = 500;
const LANGUAGE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;
const EMPTY_BUFFER_ERROR_PATTERN = /buffer too small|empty|no audio|buffer is empty/i;
const UNSUPPORTED_SESSION_FIELD_PATTERN = /specifying `session\.[^`]+` is not supported/i;

export type VoiceStreamSocketData = {
  readonly kind: "voice-stream";
  readonly userID: string;
  readonly sessionID?: string;
  readonly language?: string;
  readonly prompt?: string;
};

interface VoiceStreamUpstreamSocket {
  readonly readyState: number;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code?: number; reason?: string }) => void,
  ): void;
}

export interface VoiceStreamHandlerOptions {
  readonly config: VoiceTranscriptionConfig | undefined;
  readonly maxConcurrent?: number;
  readonly maxSeconds?: number;
  readonly idleTimeoutMS?: number;
  readonly commitTimeoutMS?: number;
  readonly createWebSocket?: (
    url: string,
    options: { headers: Record<string, string> },
  ) => VoiceStreamUpstreamSocket;
}

export interface VoiceStreamHandler {
  readonly enabled: boolean;
  open(socket: ServerWebSocket<VoiceStreamSocketData>): void;
  message(
    socket: ServerWebSocket<VoiceStreamSocketData>,
    data: string | Uint8Array | ArrayBuffer | Buffer,
  ): void;
  close(socket: ServerWebSocket<VoiceStreamSocketData>): void;
  revokeUser(userID: string): void;
  sweep(isAuthorized: (data: VoiceStreamSocketData) => Promise<boolean>): Promise<void>;
}

type BunWebSocketConstructor = typeof WebSocket & {
  new (url: string, options?: { headers?: Record<string, string> }): WebSocket;
};

function defaultCreateWebSocket(
  url: string,
  options: { headers: Record<string, string> },
): VoiceStreamUpstreamSocket {
  const Ctor = WebSocket as BunWebSocketConstructor;
  return new Ctor(url, { headers: options.headers }) as unknown as VoiceStreamUpstreamSocket;
}

export function normalizeVoiceLanguage(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !LANGUAGE_PATTERN.test(trimmed)) return undefined;
  return trimmed.split("-")[0];
}

export function normalizeVoicePrompt(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_PROMPT_CHARS);
}

/**
 * Resolves the OpenAI-Realtime-compatible WebSocket transcription URL from
 * VoiceTranscriptionConfig (explicit realtimeURL or derived from HTTP url).
 */
export function deriveVoiceRealtimeURL(
  config: VoiceTranscriptionConfig,
  params?: { readonly language?: string },
): string {
  const url = config.realtimeURL ? new URL(config.realtimeURL) : new URL(config.url);
  if (!config.realtimeURL) {
    if (url.protocol === "http:") url.protocol = "ws:";
    else if (url.protocol === "https:") url.protocol = "wss:";
    url.pathname = url.pathname.replace(/\/(?:v1\/)?audio\/transcriptions\/?$/, "/v1/realtime");
  }
  url.searchParams.set("intent", "transcription");
  url.searchParams.set("model", config.model);
  const language = normalizeVoiceLanguage(params?.language);
  if (language) url.searchParams.set("language", language);
  return url.toString();
}

function decodeTextPayload(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  if (raw instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(raw));
  return undefined;
}

function parseJSONRecord(raw: unknown): Record<string, unknown> | undefined {
  const text = decodeTextPayload(raw);
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

type StreamPhase =
  | { readonly kind: "connecting" }
  | { readonly kind: "streaming"; hasUncommittedAudio: boolean }
  | { readonly kind: "committing"; explicitCommitPending: boolean }
  | { readonly kind: "closed" };

type TimerSlot = "maxDuration" | "idle" | "commit";

interface StreamSession {
  phase: StreamPhase;
  inFlightTranscriptions: number;
  upstream: VoiceStreamUpstreamSocket | undefined;
  setTimer: (slot: TimerSlot, fn: () => void, ms: number) => void;
  resetIdleTimer: () => void;
  cleanup: (closeUpstream?: boolean, closeBrowser?: { code: number; reason: string }) => void;
}

export function createVoiceStreamHandler(options: VoiceStreamHandlerOptions): VoiceStreamHandler {
  const config = options.config;
  const maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_STREAMS;
  const maxSeconds = options.maxSeconds ?? DEFAULT_MAX_STREAM_SECONDS;
  const idleTimeoutMS = options.idleTimeoutMS ?? DEFAULT_IDLE_TIMEOUT_MS;
  const commitTimeoutMS = options.commitTimeoutMS ?? DEFAULT_COMMIT_TIMEOUT_MS;
  const createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;

  let activeStreams = 0;
  const activeSockets = new Set<ServerWebSocket<VoiceStreamSocketData>>();
  const sessions = new WeakMap<ServerWebSocket<VoiceStreamSocketData>, StreamSession>();

  function safeSend(
    socket: ServerWebSocket<VoiceStreamSocketData>,
    payload: Record<string, unknown>,
  ) {
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      /* Socket may already be closing. */
    }
  }

  function safeClose(socket: ServerWebSocket<VoiceStreamSocketData>, code: number, reason: string) {
    try {
      socket.close(code, reason);
    } catch {
      /* Socket may already be closed. */
    }
  }

  function sendError(
    socket: ServerWebSocket<VoiceStreamSocketData>,
    code: string,
    message: string,
  ) {
    safeSend(socket, { type: "error", code, message });
  }

  function failUpstream(
    socket: ServerWebSocket<VoiceStreamSocketData>,
    session: StreamSession,
    reason: string,
    closeUpstream = false,
  ) {
    if (session.phase.kind === "connecting") {
      sendError(
        socket,
        "voice.service_unreachable",
        "Could not reach the voice transcription service.",
      );
    } else {
      sendError(socket, "voice.stream_disconnected", "Live voice stream disconnected.");
    }
    session.cleanup(closeUpstream, { code: 1011, reason });
  }

  function extractUpstreamError(msg: Record<string, unknown>): {
    message: string;
    code: string;
  } {
    const errorObj =
      typeof msg["error"] === "object" && msg["error"] !== null
        ? (msg["error"] as Record<string, unknown>)
        : undefined;
    const message =
      typeof errorObj?.["message"] === "string"
        ? errorObj["message"]
        : typeof msg["message"] === "string"
          ? msg["message"]
          : "Voice transcription service could not process the audio clip.";
    const code = typeof errorObj?.["code"] === "string" ? errorObj["code"] : "";
    return { message, code };
  }

  function finishIfCommitDrained(
    socket: ServerWebSocket<VoiceStreamSocketData>,
    session: StreamSession,
  ) {
    if (session.phase.kind === "committing" && session.inFlightTranscriptions === 0) {
      safeSend(socket, { type: "done" });
      session.cleanup(true, { code: 1000, reason: "Done" });
    }
  }

  function handleUpstreamError(
    socket: ServerWebSocket<VoiceStreamSocketData>,
    session: StreamSession,
    msg: Record<string, unknown>,
  ) {
    const { message: errorMessage, code: errorCode } = extractUpstreamError(msg);
    if (UNSUPPORTED_SESSION_FIELD_PATTERN.test(errorMessage)) return;
    if (EMPTY_BUFFER_ERROR_PATTERN.test(`${errorCode} ${errorMessage}`)) {
      if (session.phase.kind === "committing") session.phase.explicitCommitPending = false;
      session.inFlightTranscriptions = Math.max(0, session.inFlightTranscriptions - 1);
      finishIfCommitDrained(socket, session);
      return;
    }
    sendError(socket, "voice.invalid_audio", errorMessage);
    if (session.phase.kind === "committing") {
      session.cleanup(true, { code: 1011, reason: "Upstream error" });
    }
  }

  function handleUpstreamMessage(
    socket: ServerWebSocket<VoiceStreamSocketData>,
    session: StreamSession,
    msg: Record<string, unknown>,
  ) {
    switch (msg["type"]) {
      case "input_audio_buffer.speech_started":
        safeSend(socket, { type: "speech_started" });
        return;
      case "input_audio_buffer.speech_stopped":
        safeSend(socket, { type: "speech_stopped" });
        return;
      case "input_audio_buffer.committed":
        if (session.phase.kind === "streaming") {
          session.phase.hasUncommittedAudio = false;
          session.inFlightTranscriptions += 1;
        } else if (session.phase.kind === "committing") {
          if (session.phase.explicitCommitPending) session.phase.explicitCommitPending = false;
          else session.inFlightTranscriptions += 1;
        }
        return;
      case "conversation.item.input_audio_transcription.delta": {
        const itemId = typeof msg["item_id"] === "string" ? msg["item_id"] : "";
        const text = typeof msg["delta"] === "string" ? msg["delta"] : "";
        if (text) safeSend(socket, { type: "delta", itemId, text });
        return;
      }
      case "conversation.item.input_audio_transcription.completed": {
        const itemId = typeof msg["item_id"] === "string" ? msg["item_id"] : "";
        const transcript = typeof msg["transcript"] === "string" ? msg["transcript"].trim() : "";
        session.inFlightTranscriptions = Math.max(0, session.inFlightTranscriptions - 1);
        if (transcript) safeSend(socket, { type: "final", itemId, text: transcript });
        finishIfCommitDrained(socket, session);
        return;
      }
      case "error":
        handleUpstreamError(socket, session, msg);
        return;
      default:
        return;
    }
  }

  function armCommitTimer(socket: ServerWebSocket<VoiceStreamSocketData>, session: StreamSession) {
    session.setTimer(
      "commit",
      () => {
        if (session.phase.kind === "closed") return;
        safeSend(socket, { type: "done" });
        session.cleanup(true, { code: 1000, reason: "Commit timeout" });
      },
      commitTimeoutMS,
    );
  }

  function handleCommitRequest(
    socket: ServerWebSocket<VoiceStreamSocketData>,
    session: StreamSession,
  ) {
    if (session.phase.kind === "committing" || session.phase.kind === "closed") return;

    if (
      session.phase.kind === "streaming" &&
      session.phase.hasUncommittedAudio &&
      session.upstream
    ) {
      session.phase = { kind: "committing", explicitCommitPending: true };
      session.inFlightTranscriptions += 1;
      try {
        session.upstream.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
      } catch {
        safeSend(socket, { type: "done" });
        session.cleanup(true, { code: 1000, reason: "Done" });
        return;
      }
      armCommitTimer(socket, session);
      return;
    }

    if (
      session.phase.kind === "streaming" &&
      session.inFlightTranscriptions > 0 &&
      session.upstream
    ) {
      session.phase = { kind: "committing", explicitCommitPending: false };
      armCommitTimer(socket, session);
      return;
    }

    session.phase = { kind: "committing", explicitCommitPending: false };
    safeSend(socket, { type: "done" });
    session.cleanup(true, { code: 1000, reason: "Done" });
  }

  function handleAudioFrame(
    socket: ServerWebSocket<VoiceStreamSocketData>,
    session: StreamSession,
    data: Uint8Array | ArrayBuffer | Buffer,
  ) {
    if (session.phase.kind === "committing" || session.phase.kind === "closed") return;
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.byteLength === 0) return;
    if (bytes.byteLength > VOICE_STREAM_MAX_FRAME_BYTES) {
      sendError(socket, "voice.clip_too_large", "Audio frame exceeds maximum size.");
      session.cleanup(true, { code: 1009, reason: "Frame too large" });
      return;
    }
    if (session.phase.kind !== "streaming" || !session.upstream) return;
    const audio = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
    try {
      session.upstream.send(JSON.stringify({ type: "input_audio_buffer.append", audio }));
      session.phase.hasUncommittedAudio = true;
    } catch {
      sendError(socket, "voice.stream_disconnected", "Live voice stream disconnected.");
      session.cleanup(true, { code: 1011, reason: "Upstream send failed" });
    }
  }

  function open(socket: ServerWebSocket<VoiceStreamSocketData>) {
    if (!config) {
      sendError(
        socket,
        "voice.not_configured",
        "Cluster voice transcription is not enabled on this installation. Configure voice in Helm or use browser dictation.",
      );
      safeClose(socket, 1011, "Voice not configured");
      return;
    }

    if (activeStreams >= maxConcurrent) {
      sendError(
        socket,
        "voice.stream_busy",
        "Too many active voice streams. Wait a moment and try again.",
      );
      safeClose(socket, 1013, "Voice stream busy");
      return;
    }

    activeStreams += 1;

    const timers: Partial<Record<TimerSlot, ReturnType<typeof setTimeout>>> = {};
    const setTimer = (slot: TimerSlot, fn: () => void, ms: number) => {
      if (timers[slot] !== undefined) clearTimeout(timers[slot]);
      timers[slot] = setTimeout(fn, ms);
    };
    const clearTimers = () => {
      for (const slot of Object.keys(timers) as TimerSlot[]) {
        clearTimeout(timers[slot]);
        delete timers[slot];
      }
    };

    const session: StreamSession = {
      phase: { kind: "connecting" },
      inFlightTranscriptions: 0,
      upstream: undefined,
      setTimer,
      resetIdleTimer: () => {},
      cleanup: () => {},
    };

    const cleanup = (closeUpstream = true, closeBrowser?: { code: number; reason: string }) => {
      if (session.phase.kind === "closed") return;
      session.phase = { kind: "closed" };
      clearTimers();
      activeStreams = Math.max(0, activeStreams - 1);
      activeSockets.delete(socket);
      sessions.delete(socket);
      const upstream = session.upstream;
      session.upstream = undefined;
      if (closeUpstream && upstream) {
        try {
          upstream.close(1000, "closed");
        } catch {
          /* Upstream may already be closed. */
        }
      }
      if (closeBrowser) {
        safeClose(socket, closeBrowser.code, closeBrowser.reason);
      }
    };

    const resetIdleTimer = () => {
      if (session.phase.kind === "closed") return;
      setTimer(
        "idle",
        () => {
          if (session.phase.kind === "closed") return;
          sendError(socket, "voice.stream_disconnected", "Live voice stream disconnected.");
          cleanup(true, { code: 1000, reason: "Idle timeout" });
        },
        idleTimeoutMS,
      );
    };

    session.cleanup = cleanup;
    session.resetIdleTimer = resetIdleTimer;
    activeSockets.add(socket);
    sessions.set(socket, session);

    setTimer(
      "maxDuration",
      () => {
        if (session.phase.kind === "closed") return;
        sendError(socket, "voice.stream_timeout", "Voice stream reached the maximum duration.");
        cleanup(true, { code: 1000, reason: "Max duration reached" });
      },
      maxSeconds * 1000,
    );

    resetIdleTimer();

    const language = normalizeVoiceLanguage(socket.data.language);
    const prompt = normalizeVoicePrompt(socket.data.prompt);
    const upstreamURL = deriveVoiceRealtimeURL(config, language ? { language } : undefined);
    const headers: Record<string, string> = {};
    if (config.apiKey) headers["Authorization"] = `Bearer ${config.apiKey}`;
    if (config.mode === "external") headers["OpenAI-Beta"] = "realtime=v1";

    let upstream: VoiceStreamUpstreamSocket;
    try {
      upstream = createWebSocket(upstreamURL, { headers });
    } catch {
      failUpstream(socket, session, "Upstream error");
      return;
    }

    session.upstream = upstream;

    upstream.addEventListener("open", () => {
      if (session.phase.kind === "closed") {
        try {
          upstream.close(1000, "closed");
        } catch {
          // Upstream socket may already be closing after session teardown.
        }
        return;
      }
      const inputAudioTranscription: Record<string, string> = { model: config.model };
      if (language) {
        inputAudioTranscription["language"] = language;
      } else if (config.mode === "cluster") {
        // Speaches initializes Realtime sessions with language="en"; sending ""
        // clears it so faster-whisper auto-detects the spoken language.
        inputAudioTranscription["language"] = "";
      }
      if (prompt) inputAudioTranscription["prompt"] = prompt;

      const sessionConfig: Record<string, unknown> = {
        input_audio_transcription: inputAudioTranscription,
        turn_detection: {
          type: "server_vad",
          threshold: 0.5,
          prefix_padding_ms: config.mode === "external" ? 300 : 0,
          silence_duration_ms: 550,
          create_response: false,
        },
        ...(config.mode === "external" ? { input_audio_format: "pcm16" } : {}),
      };

      try {
        upstream.send(
          JSON.stringify({
            type: "session.update",
            session: sessionConfig,
          }),
        );
      } catch {
        failUpstream(socket, session, "Upstream send failed", true);
        return;
      }

      session.phase = { kind: "streaming", hasUncommittedAudio: false };
      resetIdleTimer();
      safeSend(socket, { type: "ready" });
    });

    upstream.addEventListener("message", (event) => {
      if (session.phase.kind === "closed") return;
      const msg = parseJSONRecord(event.data);
      if (!msg || typeof msg["type"] !== "string") return;
      resetIdleTimer();
      handleUpstreamMessage(socket, session, msg);
    });

    upstream.addEventListener("error", () => {
      if (session.phase.kind === "closed") return;
      failUpstream(socket, session, "Upstream error");
    });

    upstream.addEventListener("close", () => {
      if (session.phase.kind === "closed") return;
      if (session.phase.kind === "committing") {
        safeSend(socket, { type: "done" });
        cleanup(false, { code: 1000, reason: "Done" });
        return;
      }
      failUpstream(socket, session, "Upstream closed");
    });
  }

  function message(
    socket: ServerWebSocket<VoiceStreamSocketData>,
    data: string | Uint8Array | ArrayBuffer | Buffer,
  ) {
    const session = sessions.get(socket);
    if (!session || session.phase.kind === "closed") return;
    session.resetIdleTimer();

    if (typeof data === "string") {
      const msg = parseJSONRecord(data);
      if (!msg || typeof msg["type"] !== "string") return;
      if (msg["type"] === "cancel") {
        session.cleanup(true, { code: 1000, reason: "Cancelled" });
        return;
      }
      if (msg["type"] === "commit") handleCommitRequest(socket, session);
      return;
    }

    handleAudioFrame(socket, session, data);
  }

  function close(socket: ServerWebSocket<VoiceStreamSocketData>) {
    const session = sessions.get(socket);
    if (session) session.cleanup(true);
    else activeSockets.delete(socket);
  }

  function revokeSocket(socket: ServerWebSocket<VoiceStreamSocketData>) {
    const session = sessions.get(socket);
    if (session) {
      session.cleanup(true, { code: 1008, reason: "Session access revoked" });
    } else {
      activeSockets.delete(socket);
      safeClose(socket, 1008, "Session access revoked");
    }
  }

  function revokeUser(userID: string) {
    for (const socket of [...activeSockets]) {
      if (socket.data.userID === userID) revokeSocket(socket);
    }
  }

  async function sweep(
    isAuthorized: (data: VoiceStreamSocketData) => Promise<boolean>,
  ): Promise<void> {
    for (const socket of [...activeSockets]) {
      if (!activeSockets.has(socket)) continue;
      if (!(await isAuthorized(socket.data))) {
        if (!activeSockets.has(socket)) continue;
        revokeSocket(socket);
      }
    }
  }

  return {
    enabled: Boolean(config),
    open,
    message,
    close,
    revokeUser,
    sweep,
  };
}
