import { t, translateErrorCode } from "../i18n/client";
import { type PcmStreamCaptureHandle, startPcmStreamCapture } from "./voice-audio-worklet";
import {
  DEFAULT_MAX_SECONDS,
  disableStreamingForSession,
  prefersReducedMotion,
  STREAM_COMMIT_FALLBACK_MS,
  STREAM_HANDSHAKE_TIMEOUT_MS,
  type VoiceAudioLevels,
  type VoicePhase,
} from "./voice-capabilities";

export interface VoiceStreamSessionCallbacks {
  getPhase: () => VoicePhase;
  getMaxSeconds: () => number | undefined;
  isCancelled: () => boolean;
  onPhase: (phase: VoicePhase) => void;
  onElapsed: (seconds: number) => void;
  onLevels: (levels: VoiceAudioLevels) => void;
  onInterim: (text: string) => void;
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
  onFallbackToBatch: () => void;
  onStopAudio: () => void;
}

export interface VoiceStreamSession {
  commit: () => void;
  close: (sendCancel: boolean) => void;
}

function parseStreamMessage(data: unknown): Record<string, unknown> | undefined {
  if (typeof data !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(data);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch (cause) {
    void cause;
    // Ignore malformed WebSocket frames from the transcription server.
    return undefined;
  }
}

function buildStreamWebSocketURL(contextHint: string | undefined): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const wsURL = new URL(`${proto}//${window.location.host}/api/voice/stream`);
  if (contextHint) wsURL.searchParams.set("prompt", contextHint);
  return wsURL.toString();
}

class LiveVoiceStreamSession implements VoiceStreamSession {
  private socket: WebSocket | undefined;
  private pcmCapture: PcmStreamCaptureHandle | undefined;
  private handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  private commitTimer: ReturnType<typeof setTimeout> | undefined;
  private elapsedTimer: ReturnType<typeof setInterval> | undefined;
  private ready = false;
  private committing = false;
  private emittedAnyFinal = false;
  private readonly interimByItem = new Map<string, string>();
  private readonly reducedMotion = prefersReducedMotion();

  constructor(
    private readonly stream: MediaStream,
    private readonly callbacks: VoiceStreamSessionCallbacks,
  ) {}

  open(contextHint: string | undefined): boolean {
    let ws: WebSocket;
    try {
      ws = new WebSocket(buildStreamWebSocketURL(contextHint));
    } catch (cause) {
      void cause;
      this.triggerBatchFallback();
      return false;
    }

    ws.binaryType = "arraybuffer";
    this.socket = ws;
    this.handshakeTimer = setTimeout(() => {
      if (this.socket === ws && !this.ready) this.triggerBatchFallback();
    }, STREAM_HANDSHAKE_TIMEOUT_MS);

    ws.onmessage = (event) => this.handleSocketMessage(ws, event);
    ws.onerror = () => {
      if (this.socket === ws && !this.ready && !this.callbacks.isCancelled()) {
        this.triggerBatchFallback();
      }
    };
    ws.onclose = () => this.handleSocketClose(ws);
    return true;
  }

  commit(): void {
    this.committing = true;
    this.stopPcm();
    if (this.elapsedTimer) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = undefined;
    }
    this.callbacks.onStopAudio();
    const ws = this.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.finishIdle(this.emittedAnyFinal);
      return;
    }
    this.callbacks.onPhase("transcribing");
    try {
      ws.send(JSON.stringify({ type: "commit" }));
    } catch (cause) {
      void cause;
      // If commit cannot be transmitted, finalize immediately with any transcript received.
      this.finishIdle(this.emittedAnyFinal);
      return;
    }
    this.commitTimer = setTimeout(() => {
      if (this.socket === ws) this.finishIdle(this.emittedAnyFinal);
    }, STREAM_COMMIT_FALLBACK_MS);
  }

  close(sendCancel: boolean): void {
    this.clearTimers();
    this.stopPcm();
    const ws = this.socket;
    this.socket = undefined;
    this.ready = false;
    this.committing = false;
    if (!ws) return;
    if (sendCancel && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "cancel" }));
      } catch (cause) {
        void cause;
        // WebSocket may close while sending the cancel frame.
      }
    }
    try {
      ws.close(1000, "closed");
    } catch (cause) {
      void cause;
      // Ignore redundant close attempts on already-closed sockets.
    }
  }

  private clearTimers(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
    if (this.commitTimer) {
      clearTimeout(this.commitTimer);
      this.commitTimer = undefined;
    }
    if (this.elapsedTimer) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = undefined;
    }
  }

  private stopPcm(): void {
    if (!this.pcmCapture) return;
    this.pcmCapture.stop();
    this.pcmCapture = undefined;
  }

  private clearInterim(): void {
    this.interimByItem.clear();
    this.callbacks.onInterim("");
  }

  private finishIdle(hadFinal: boolean): void {
    this.close(false);
    this.callbacks.onStopAudio();
    this.clearInterim();
    this.callbacks.onPhase("idle");
    if (!this.callbacks.isCancelled() && !hadFinal) {
      this.callbacks.onError(t("voice.errNoSpeech"));
    }
  }

  private triggerBatchFallback(): void {
    disableStreamingForSession();
    this.close(false);
    this.clearInterim();
    this.callbacks.onFallbackToBatch();
  }

  private handleSocketMessage(ws: WebSocket, event: MessageEvent): void {
    if (this.socket !== ws) return;
    const msg = parseStreamMessage(event.data);
    if (!msg) return;
    switch (msg["type"]) {
      case "ready":
        this.handleReady(ws);
        break;
      case "delta":
        this.handleDelta(msg);
        break;
      case "final":
        this.handleFinal(msg);
        break;
      case "done":
        this.finishIdle(this.emittedAnyFinal);
        break;
      case "error":
        this.handleErrorEvent(msg);
        break;
      default:
        break;
    }
  }

  private handleSocketClose(ws: WebSocket): void {
    if (this.socket !== ws) return;
    const wasReady = this.ready;
    const wasCommitting = this.committing;
    const hadFinal = this.emittedAnyFinal;
    const wasCancelled = this.callbacks.isCancelled();
    this.clearTimers();
    this.stopPcm();
    this.socket = undefined;
    this.ready = false;
    this.committing = false;

    if (wasCancelled) {
      this.callbacks.onStopAudio();
      this.clearInterim();
      this.callbacks.onPhase("idle");
      return;
    }
    if (!wasReady) {
      this.triggerBatchFallback();
      return;
    }
    this.callbacks.onStopAudio();
    this.clearInterim();
    this.callbacks.onPhase("idle");
    if (wasCommitting) {
      if (!hadFinal) this.callbacks.onError(t("voice.errNoSpeech"));
    } else {
      this.callbacks.onError(t("voice.errStreamDisconnected"));
    }
  }

  private handleReady(ws: WebSocket): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
    if (this.callbacks.isCancelled()) {
      this.close(true);
      this.callbacks.onStopAudio();
      this.callbacks.onPhase("idle");
      return;
    }
    this.ready = true;
    void startPcmStreamCapture(this.stream, {
      onChunk: (pcm16) => {
        if (
          this.socket === ws &&
          ws.readyState === WebSocket.OPEN &&
          !this.committing &&
          !this.callbacks.isCancelled()
        ) {
          ws.send(pcm16);
        }
      },
      onLevels: (nextLevels) => {
        if (!this.reducedMotion && this.callbacks.getPhase() === "recording") {
          this.callbacks.onLevels(nextLevels);
        }
      },
    })
      .then((handle) => {
        if (this.socket !== ws || this.callbacks.isCancelled() || this.committing) {
          handle.stop();
          return;
        }
        this.pcmCapture = handle;
        const maxSeconds = this.callbacks.getMaxSeconds() ?? DEFAULT_MAX_SECONDS;
        const startedAt = Date.now();
        this.elapsedTimer = setInterval(() => {
          const secs = Math.floor((Date.now() - startedAt) / 1000);
          this.callbacks.onElapsed(secs);
          if (secs >= maxSeconds) this.commit();
        }, 250);
        this.callbacks.onPhase("recording");
      })
      .catch(() => {
        if (this.socket === ws) this.triggerBatchFallback();
      });
  }

  private handleDelta(msg: Record<string, unknown>): void {
    if (this.callbacks.isCancelled()) return;
    const itemId = typeof msg["itemId"] === "string" && msg["itemId"] ? msg["itemId"] : "default";
    const text = typeof msg["text"] === "string" ? msg["text"] : "";
    if (!text) return;
    this.interimByItem.set(itemId, `${this.interimByItem.get(itemId) ?? ""}${text}`);
    this.callbacks.onInterim([...this.interimByItem.values()].join(" ").trim());
  }

  private handleFinal(msg: Record<string, unknown>): void {
    if (this.callbacks.isCancelled()) return;
    const itemId = typeof msg["itemId"] === "string" && msg["itemId"] ? msg["itemId"] : "default";
    const text = typeof msg["text"] === "string" ? msg["text"].trim() : "";
    this.interimByItem.delete(itemId);
    this.callbacks.onInterim([...this.interimByItem.values()].join(" ").trim());
    if (text) {
      this.emittedAnyFinal = true;
      this.callbacks.onTranscript(text);
    }
  }

  private handleErrorEvent(msg: Record<string, unknown>): void {
    const code = typeof msg["code"] === "string" ? msg["code"] : undefined;
    const message = typeof msg["message"] === "string" ? msg["message"] : undefined;
    if (!this.ready) {
      if (code === "voice.stream_busy") {
        this.close(false);
        this.callbacks.onStopAudio();
        this.clearInterim();
        this.callbacks.onPhase("idle");
        if (!this.callbacks.isCancelled())
          this.callbacks.onError(translateErrorCode(code, message));
        return;
      }
      this.triggerBatchFallback();
      return;
    }
    this.close(false);
    this.callbacks.onStopAudio();
    this.clearInterim();
    this.callbacks.onPhase("idle");
    if (!this.callbacks.isCancelled()) {
      this.callbacks.onError(translateErrorCode(code, message || t("voice.errStreamDisconnected")));
    }
  }
}

export function startVoiceStreamSession(
  stream: MediaStream,
  contextHint: string | undefined,
  callbacks: VoiceStreamSessionCallbacks,
): VoiceStreamSession | undefined {
  const session = new LiveVoiceStreamSession(stream, callbacks);
  return session.open(contextHint) ? session : undefined;
}
