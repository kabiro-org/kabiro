import { t, translateErrorCode } from "../../app/i18n/client";
import { type PcmStreamCaptureHandle, startPcmStreamCapture } from "./voice-audio-worklet";
import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_SECONDS,
  disableStreamingForSession,
  micAccessErrorMessage,
  prefersReducedMotion,
  resolveBrowserSpeechLanguage,
  resolveSpeechRecognition,
  type SpeechRecognitionLike,
  STREAM_COMMIT_FALLBACK_MS,
  STREAM_HANDSHAKE_TIMEOUT_MS,
  selectAudioMimeType,
  speechErrorMessage,
  type VoiceAudioLevels,
  type VoicePhase,
  type VoiceServerStatus,
} from "./voice-capabilities";

export interface VoiceRecorderCallbacks {
  getPhase: () => VoicePhase;
  getServerStatus: () => VoiceServerStatus | undefined;
  canUseServerSTT: () => boolean;
  getContextHint: () => string | undefined;
  onPhase: (phase: VoicePhase) => void;
  onElapsed: (seconds: number) => void;
  onLevels: (levels: VoiceAudioLevels) => void;
  onInterim: (text: string) => void;
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
  onClearNotice: () => void;
}

export interface VoiceRecorderController {
  startStreaming: () => Promise<void>;
  startServerBatch: () => Promise<void>;
  startBrowserSpeech: () => void;
  finish: () => void;
  cancel: () => void;
  cleanup: () => void;
}

const AUDIO_CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
};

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

interface StreamSessionHost {
  readonly callbacks: VoiceRecorderCallbacks;
  isCancelled: () => boolean;
  onPhase: (phase: VoicePhase) => void;
  onFallbackToBatch: () => void;
  onStopAudio: () => void;
}

class LiveVoiceStreamSession {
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
    private readonly host: StreamSessionHost,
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
      if (this.socket === ws && !this.ready && !this.host.isCancelled()) {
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
    this.host.onStopAudio();
    const ws = this.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      this.finishIdle(this.emittedAnyFinal);
      return;
    }
    this.host.onPhase("transcribing");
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
    this.host.callbacks.onInterim("");
  }

  private resetToIdle(errorMessage?: string): void {
    this.close(false);
    this.host.onStopAudio();
    this.clearInterim();
    this.host.onPhase("idle");
    if (errorMessage && !this.host.isCancelled()) {
      this.host.callbacks.onError(errorMessage);
    }
  }

  private finishIdle(hadFinal: boolean): void {
    this.resetToIdle(hadFinal ? undefined : t("voice.errNoSpeech"));
  }

  private triggerBatchFallback(): void {
    disableStreamingForSession();
    this.close(false);
    this.clearInterim();
    this.host.onFallbackToBatch();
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
    const wasCancelled = this.host.isCancelled();
    this.clearTimers();
    this.stopPcm();
    this.socket = undefined;
    this.ready = false;
    this.committing = false;

    if (wasCancelled) {
      this.host.onStopAudio();
      this.clearInterim();
      this.host.onPhase("idle");
      return;
    }
    if (!wasReady) {
      this.triggerBatchFallback();
      return;
    }
    this.host.onStopAudio();
    this.clearInterim();
    this.host.onPhase("idle");
    if (wasCommitting) {
      if (!hadFinal) this.host.callbacks.onError(t("voice.errNoSpeech"));
    } else {
      this.host.callbacks.onError(t("voice.errStreamDisconnected"));
    }
  }

  private handleReady(ws: WebSocket): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = undefined;
    }
    if (this.host.isCancelled()) {
      this.close(true);
      this.host.onStopAudio();
      this.host.onPhase("idle");
      return;
    }
    this.ready = true;
    void startPcmStreamCapture(this.stream, {
      onChunk: (pcm16) => {
        if (
          this.socket === ws &&
          ws.readyState === WebSocket.OPEN &&
          !this.committing &&
          !this.host.isCancelled()
        ) {
          ws.send(pcm16);
        }
      },
      onLevels: (nextLevels) => {
        if (!this.reducedMotion && this.host.callbacks.getPhase() === "recording") {
          this.host.callbacks.onLevels(nextLevels);
        }
      },
    })
      .then((handle) => {
        if (this.socket !== ws || this.host.isCancelled() || this.committing) {
          handle.stop();
          return;
        }
        this.pcmCapture = handle;
        const maxSeconds = this.host.callbacks.getServerStatus()?.maxSeconds ?? DEFAULT_MAX_SECONDS;
        const startedAt = Date.now();
        this.elapsedTimer = setInterval(() => {
          const secs = Math.floor((Date.now() - startedAt) / 1000);
          this.host.callbacks.onElapsed(secs);
          if (secs >= maxSeconds) this.commit();
        }, 250);
        this.host.onPhase("recording");
      })
      .catch(() => {
        if (this.socket === ws) this.triggerBatchFallback();
      });
  }

  private handleDelta(msg: Record<string, unknown>): void {
    if (this.host.isCancelled()) return;
    const itemId = typeof msg["itemId"] === "string" && msg["itemId"] ? msg["itemId"] : "default";
    const text = typeof msg["text"] === "string" ? msg["text"] : "";
    if (!text) return;
    this.interimByItem.set(itemId, `${this.interimByItem.get(itemId) ?? ""}${text}`);
    this.host.callbacks.onInterim([...this.interimByItem.values()].join(" ").trim());
  }

  private handleFinal(msg: Record<string, unknown>): void {
    if (this.host.isCancelled()) return;
    const itemId = typeof msg["itemId"] === "string" && msg["itemId"] ? msg["itemId"] : "default";
    const text = typeof msg["text"] === "string" ? msg["text"].trim() : "";
    this.interimByItem.delete(itemId);
    this.host.callbacks.onInterim([...this.interimByItem.values()].join(" ").trim());
    if (text) {
      this.emittedAnyFinal = true;
      this.host.callbacks.onTranscript(text);
    }
  }

  private handleErrorEvent(msg: Record<string, unknown>): void {
    const code = typeof msg["code"] === "string" ? msg["code"] : undefined;
    const message = typeof msg["message"] === "string" ? msg["message"] : undefined;
    if (!this.ready) {
      if (code === "voice.stream_busy") {
        this.resetToIdle(translateErrorCode(code, message));
        return;
      }
      this.triggerBatchFallback();
      return;
    }
    this.resetToIdle(translateErrorCode(code, message || t("voice.errStreamDisconnected")));
  }
}

class VoiceRecorder implements VoiceRecorderController {
  private mediaRecorder: MediaRecorder | undefined;
  private mediaStream: MediaStream | undefined;
  private audioContext: AudioContext | undefined;
  private streamSession: LiveVoiceStreamSession | undefined;
  private rafID: number | undefined;
  private timerID: ReturnType<typeof setInterval> | undefined;
  private recognition: SpeechRecognitionLike | undefined;
  private chunks: Blob[] = [];
  private cancelled = false;
  private speechFinalBuffer = "";

  constructor(private readonly callbacks: VoiceRecorderCallbacks) {}

  private async requestMicrophone(): Promise<MediaStream | undefined> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia(AUDIO_CONSTRAINTS);
      if (this.cancelled) {
        for (const track of stream.getTracks()) track.stop();
        this.callbacks.onPhase("idle");
        return undefined;
      }
      return stream;
    } catch (cause) {
      this.stopTimersAndAudio();
      this.callbacks.onPhase("idle");
      this.callbacks.onError(micAccessErrorMessage(cause));
      return undefined;
    }
  }

  async startStreaming(): Promise<void> {
    this.cancelled = false;
    this.callbacks.onInterim("");
    this.callbacks.onClearNotice();
    this.callbacks.onElapsed(0);

    const stream = await this.requestMicrophone();
    if (!stream) return;

    this.mediaStream = stream;
    this.callbacks.onPhase("connecting");
    const session = new LiveVoiceStreamSession(stream, {
      callbacks: this.callbacks,
      isCancelled: () => this.cancelled,
      onPhase: (next) => {
        if (next === "idle") this.streamSession = undefined;
        this.callbacks.onPhase(next);
      },
      onFallbackToBatch: () => this.handleStreamFallback(),
      onStopAudio: () => this.stopTimersAndAudio(),
    });
    this.streamSession = session.open(this.callbacks.getContextHint()) ? session : undefined;
  }

  async startServerBatch(): Promise<void> {
    this.cancelled = false;
    this.chunks = [];
    this.callbacks.onClearNotice();
    this.callbacks.onElapsed(0);
    const stream = await this.requestMicrophone();
    if (stream) this.beginMediaRecorderWithStream(stream);
  }

  startBrowserSpeech(): void {
    const Ctor = resolveSpeechRecognition();
    if (!Ctor) return;
    this.cancelled = false;
    this.speechFinalBuffer = "";
    this.callbacks.onInterim("");
    this.callbacks.onClearNotice();
    this.callbacks.onElapsed(0);

    const instance = new Ctor();
    instance.continuous = true;
    instance.interimResults = true;
    instance.lang = resolveBrowserSpeechLanguage();
    instance.onresult = (event) => {
      if (this.cancelled) return;
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i];
        const piece = res?.[0]?.transcript ?? "";
        if (!piece) continue;
        if (res?.isFinal) {
          this.speechFinalBuffer = this.speechFinalBuffer
            ? `${this.speechFinalBuffer} ${piece.trim()}`
            : piece.trim();
        } else {
          interim += piece;
        }
      }
      this.callbacks.onInterim([this.speechFinalBuffer, interim.trim()].filter(Boolean).join(" "));
    };
    instance.onerror = (event) => {
      this.stopTimersAndAudio();
      this.recognition = undefined;
      this.callbacks.onInterim("");
      this.callbacks.onPhase("idle");
      if (!this.cancelled) this.callbacks.onError(speechErrorMessage(event?.error));
    };
    instance.onend = () => {
      this.stopTimersAndAudio();
      this.recognition = undefined;
      const committed = this.speechFinalBuffer.trim();
      this.speechFinalBuffer = "";
      this.callbacks.onInterim("");
      this.callbacks.onPhase("idle");
      if (!this.cancelled && committed) this.callbacks.onTranscript(committed);
    };

    const startedAt = Date.now();
    this.timerID = setInterval(() => {
      this.callbacks.onElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
    this.recognition = instance;
    this.callbacks.onPhase("recording");
    try {
      instance.start();
    } catch (cause) {
      void cause;
      this.stopTimersAndAudio();
      this.recognition = undefined;
      this.callbacks.onPhase("idle");
      this.callbacks.onError(t("voice.errCouldNotStart"));
    }
  }

  finish(): void {
    if (this.callbacks.getPhase() !== "recording") return;
    this.cancelled = false;
    if (this.streamSession) {
      this.streamSession.commit();
      return;
    }
    if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
      this.mediaRecorder.stop();
    } else if (this.recognition) {
      this.recognition.stop();
    }
  }

  cancel(): void {
    const phase = this.callbacks.getPhase();
    if (phase !== "recording" && phase !== "connecting") return;
    this.cancelled = true;
    this.speechFinalBuffer = "";
    this.callbacks.onInterim("");
    if (this.streamSession || phase === "connecting") {
      this.streamSession?.close(true);
      this.streamSession = undefined;
      this.stopTimersAndAudio();
      this.callbacks.onPhase("idle");
      return;
    }
    if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") {
      this.mediaRecorder.stop();
    } else if (this.recognition) {
      this.recognition.abort?.();
      this.recognition.stop();
      this.stopTimersAndAudio();
      this.recognition = undefined;
      this.callbacks.onPhase("idle");
    }
  }

  cleanup(): void {
    this.cancelled = true;
    this.callbacks.onInterim("");
    this.streamSession?.close(true);
    this.streamSession = undefined;
    this.stopTimersAndAudio();
    try {
      if (this.mediaRecorder && this.mediaRecorder.state !== "inactive") this.mediaRecorder.stop();
    } catch (cause) {
      void cause;
      // MediaRecorder may already be inactive during unmount cleanup.
    }
    this.mediaRecorder = undefined;
    try {
      this.recognition?.abort?.();
      this.recognition?.stop();
    } catch (cause) {
      void cause;
      // SpeechRecognition may already be stopped during unmount cleanup.
    }
    this.recognition = undefined;
  }

  private stopTimersAndAudio(): void {
    if (this.timerID) {
      clearInterval(this.timerID);
      this.timerID = undefined;
    }
    if (this.rafID !== undefined) {
      cancelAnimationFrame(this.rafID);
      this.rafID = undefined;
    }
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) track.stop();
      this.mediaStream = undefined;
    }
    if (this.audioContext) {
      void this.audioContext.close().catch((cause) => {
        void cause;
        // AudioContext may already be closed during teardown.
      });
      this.audioContext = undefined;
    }
  }

  private startAudioLevelMeter(stream: MediaStream): void {
    if (prefersReducedMotion() || typeof AudioContext === "undefined") return;
    try {
      const ctx = new AudioContext();
      this.audioContext = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 64;
      source.connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);
      const tick = () => {
        if (this.callbacks.getPhase() !== "recording") return;
        analyser.getByteFrequencyData(bins);
        const sample = (idx: number) => Math.max(0.2, Math.min(1, (bins[idx] ?? 0) / 180));
        this.callbacks.onLevels([sample(2), sample(5), sample(9), sample(13)]);
        this.rafID = requestAnimationFrame(tick);
      };
      this.rafID = requestAnimationFrame(tick);
    } catch (cause) {
      void cause;
      // Audio metering is decorative; recording still succeeds without it.
    }
  }

  private beginMediaRecorderWithStream(stream: MediaStream): void {
    this.chunks = [];
    this.mediaStream = stream;
    const mimeType = selectAudioMimeType();
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    this.mediaRecorder = recorder;

    recorder.ondataavailable = (event) => {
      if (event.data.size > 0) this.chunks.push(event.data);
    };
    recorder.onstop = () => {
      this.stopTimersAndAudio();
      const wasCancelled = this.cancelled;
      const recorded = this.chunks;
      this.chunks = [];
      this.mediaRecorder = undefined;
      if (wasCancelled || recorded.length === 0) {
        this.callbacks.onPhase("idle");
        return;
      }
      const blob = new Blob(recorded, { type: recorder.mimeType || mimeType || "audio/webm" });
      void this.uploadForTranscription(blob);
    };

    this.startAudioLevelMeter(stream);
    const maxSeconds = this.callbacks.getServerStatus()?.maxSeconds ?? DEFAULT_MAX_SECONDS;
    const startedAt = Date.now();
    this.timerID = setInterval(() => {
      const secs = Math.floor((Date.now() - startedAt) / 1000);
      this.callbacks.onElapsed(secs);
      if (secs >= maxSeconds) this.finish();
    }, 250);
    this.callbacks.onPhase("recording");
    recorder.start(250);
  }

  private handleStreamFallback(): void {
    this.streamSession = undefined;
    if (this.timerID) {
      clearInterval(this.timerID);
      this.timerID = undefined;
    }
    const retainedStream = this.mediaStream;
    if (retainedStream && this.callbacks.canUseServerSTT() && !this.cancelled) {
      try {
        this.beginMediaRecorderWithStream(retainedStream);
        return;
      } catch (cause) {
        void cause;
        // Fall through to clean error reporting if MediaRecorder also fails.
      }
    }
    this.stopTimersAndAudio();
    this.callbacks.onPhase("idle");
    if (!this.cancelled) this.callbacks.onError(t("voice.errServiceUnreachable"));
  }

  private async uploadForTranscription(blob: Blob): Promise<void> {
    const maxBytes = this.callbacks.getServerStatus()?.maxBytes ?? DEFAULT_MAX_BYTES;
    if (blob.size > maxBytes) {
      this.callbacks.onPhase("idle");
      this.callbacks.onError(t("voice.errClipTooLarge"));
      return;
    }
    this.callbacks.onPhase("transcribing");
    try {
      const form = new FormData();
      const extension = blob.type.includes("mp4")
        ? "m4a"
        : blob.type.includes("ogg")
          ? "ogg"
          : "webm";
      form.append("file", blob, `dictation.${extension}`);
      const contextHint = this.callbacks.getContextHint();
      if (contextHint) form.append("prompt", contextHint);
      const response = await fetch("/api/voice/transcribe", {
        method: "POST",
        credentials: "same-origin",
        body: form,
      });
      const payload = (await response.json().catch(() => null)) as {
        text?: string;
        error?: string;
        code?: string;
      } | null;
      if (!response.ok) {
        this.callbacks.onError(
          translateErrorCode(payload?.code, payload?.error || t("voice.errCouldNotTranscribe")),
        );
        return;
      }
      const text = payload?.text?.trim() ?? "";
      if (text) this.callbacks.onTranscript(text);
      else this.callbacks.onError(t("voice.errNoSpeech"));
    } catch (cause) {
      void cause;
      this.callbacks.onError(t("voice.errServiceUnreachable"));
    } finally {
      this.callbacks.onPhase("idle");
    }
  }
}

export function createVoiceRecorder(callbacks: VoiceRecorderCallbacks): VoiceRecorderController {
  return new VoiceRecorder(callbacks);
}
